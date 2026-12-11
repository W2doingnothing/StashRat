# SPDX-License-Identifier: GPL-2.0-only
"""Full-file duplicate inventory and guarded recycling over catalogued libraries."""
from base64 import b64encode
from collections import Counter, OrderedDict, defaultdict
from copy import deepcopy
from dataclasses import dataclass
import hashlib
import os
from io import BytesIO
import secrets
import sqlite3
from pathlib import Path
import stat
from threading import Condition, Thread
from time import monotonic

from ..archive import comparable_path
from ..images import read_image
from ..local_collection import LocalCollection
from ..local_import_files import COMIC_EXTENSIONS, IMAGE_EXTENSIONS, comic_pages, read_page
from ..removal import checked_path, recycle_file, recycle_verified
from ..windows_thumbnail import windows_thumbnail
from .playback import VIDEO_TYPES
from ..runner import destination_for


_ACTIVE = frozenset(('running', 'paused', 'canceling'))
_PARTIAL_SUFFIXES = frozenset(('.part', '.partial', '.joining', '.crdownload', '.tmp'))
_THUMBNAIL_SIZE = (480, 480)
_LARGE_IMAGE_SIZE = (1280, 1280)
_BATCH_TTL = 5 * 60
_BATCH_MAX_GROUPS = 500
_BATCH_MAX_COPIES_PER_GROUP = 50


class _Cancelled(Exception):
    pass


class _Changed(Exception):
    pass


@dataclass(frozen=True)
class Candidate:
    library_id: str
    platform: str
    path: Path | None = None
    external: bool = False
    reason: str = ''
    protected: bool = False
    source_label: str = ''
    origin_id: int | None = None


def _fingerprint(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_nlink)


def _inspect(path):
    info = path.stat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError('not a regular file')
    return _fingerprint(info)


def _read_hash(path, expected, checkpoint):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        opened = _fingerprint(os.fstat(stream.fileno()))
        # Windows path stat and handle fstat may expose distinct creation/change
        # times. Compare like with like, and cross-check identity, size and mtime.
        if (opened[2:4] != expected[2:4]
                or (opened[1] and expected[1] and opened[:2] != expected[:2])):
            raise _Changed()
        while True:
            checkpoint()
            block = stream.read(1024 * 1024)
            if not block:
                break
            digest.update(block)
        if _fingerprint(os.fstat(stream.fileno())) != opened or _inspect(path) != expected:
            raise _Changed()
    return digest.hexdigest()


def _inventory(store, libraries):
    """Snapshot registered queue/collection rows, then yield paths without a held DB lock."""
    with store.lock:
        plans = []
        shared_entries = {row[0] for row in store.db.execute(
            'SELECT entry FROM local_memberships GROUP BY entry HAVING count(*) > 1')}
        for library in libraries:
            key, root = library['id'], library['path']
            migration = store.db.execute("""SELECT 1 FROM library_moves
                WHERE phase NOT IN ('done','abandoned') AND (? IN (id,source_id,destination_id) OR ? IN (source,destination))""",
                (key, root)).fetchone()
            if migration:
                plans.append((library, None, None, None, None))
                continue
            x = [dict(r) for r in store.db.execute("""SELECT id,author,tweet_id,media_id,media_type,extension,
                quality,output,local_path,state FROM jobs WHERE output=? AND state NOT IN ('canceled')""", (root,))]
            telegram = store.db.execute("""SELECT ll.*, ts.library, ml.state AS model_state,
                    COALESCE(NULLIF(tm.forward_title,''),NULLIF(c.author,''),'') AS source_label
                FROM telegram_saved ts JOIN model_locations ml ON ml.id=ts.model_location
                JOIN model_variants v ON v.id=ml.variant_id JOIN model_media media ON media.id=v.media_id
                JOIN model_contents c ON c.id=media.content_id LEFT JOIN telegram_messages tm ON tm.content=c.id
                LEFT JOIN local_locations ll ON ll.id=ts.local_location WHERE ts.library=?""", (key,)).fetchall()
            incomplete_telegram = store.db.execute("""SELECT count(*) FROM telegram_downloads
                WHERE library_id=? AND state NOT IN ('completed','canceled')""", (key,)).fetchone()[0]
            local = store.db.execute("""SELECT m.entry AS entry_id,e.kind,l.*
                FROM local_memberships m JOIN local_entries e ON e.id=m.entry
                LEFT JOIN local_locations l ON l.entry=m.entry
                WHERE m.library=? AND (l.owner=? OR l.owner IS NULL OR NOT EXISTS(
                    SELECT 1 FROM local_locations own WHERE own.entry=m.entry AND (own.owner=? OR own.owner IS NULL)))
                AND NOT EXISTS(SELECT 1 FROM telegram_saved t WHERE t.library=m.library AND t.local_location=l.id)""",
                (key, key, key)).fetchall()
            plans.append((library, x, telegram, incomplete_telegram, local))
    for library, x, telegram, incomplete_telegram, local in plans:
        key = library['id']
        if x is None:
            yield Candidate(key, '', reason='migrating')
            continue
        root = comparable_path(Path(library['path']).resolve())
        for row in x:
            if row['state'] != 'completed':
                yield Candidate(key, 'x', reason='incomplete')
                continue
            try:
                path = comparable_path(destination_for(row))
                registered = Path(row['local_path']) if row['local_path'] else path
                yield Candidate(key, 'x', path, not path.is_relative_to(root),
                                protected=not _no_alias(registered), source_label=row['author'] or '', origin_id=row['id'])
            except (OSError, ValueError, RuntimeError):
                yield Candidate(key, 'x', reason='unavailable')
        for _ in range(incomplete_telegram):
            yield Candidate(key, 'telegram', reason='incomplete')
        for row in telegram:
            yield _location(key, 'telegram', dict(row), root, shared_entries)
        for row in local:
            yield _location(key, 'local', dict(row), root, shared_entries)


def _location(key, platform, row, root, shared_entries):
    if row.get('model_state', 'completed') != 'completed':
        return Candidate(key, platform, reason='incomplete')
    if row['directory']:
        return Candidate(key, platform, reason='folder_comic' if row.get('kind') == 'comic' else 'unavailable')
    if not row['path'] or LocalCollection.state(row) != 'available':
        return Candidate(key, platform, reason='unavailable')
    path = comparable_path(Path(row['path']))
    return Candidate(key, platform, path, not row['managed'] or not path.is_relative_to(root),
                     protected=row['entry'] in shared_entries or not _no_alias(path),
                     source_label=row.get('source_label') or '', origin_id=row['id'])


def _no_alias(path):
    try:
        checked_path(path)
        return comparable_path(path.resolve(strict=True)) == path
    except (OSError, ValueError, RuntimeError):
        return False


def _media_kind(path):
    suffix = path.suffix.lower()
    if suffix in VIDEO_TYPES:
        return 'video'
    if suffix[1:] in COMIC_EXTENSIONS:
        return 'comic'
    if suffix[1:] in IMAGE_EXTENSIONS or suffix in ('.gif', '.avif', '.bmp'):
        return 'image'
    return 'unknown'


def _reclaimable(size, copies):
    return size * min(sum(copy['recyclable'] for copy in copies), max(0, len(copies) - 1))



class DuplicateScan:
    def __init__(self, store, libraries, native):
        self._store, self._libraries, self._native = store, libraries, native
        self._gate = Condition()
        self._worker = None
        self._opened_paths = {}
        self._batch = None
        self._hash_cache = OrderedDict()
        self._snapshot = self._empty('idle')

    @staticmethod
    def _empty(state, library_ids=()):
        return dict(state=state, library_ids=list(library_ids), phase=None, checked=0, total=0,
                    hashed=0, hash_total=0, skipped={}, groups=[], reclaimable_bytes=0)

    def status(self, _request=None):
        with self._gate:
            return deepcopy(self._snapshot)

    def start(self, request):
        ids = request['library_ids']
        if not ids or not all(ids) or len(ids) != len(set(ids)):
            raise ValueError('请选择要扫描的媒体库')
        libraries = [self._libraries.get(identifier) for identifier in ids]
        with self._gate:
            if self._snapshot['state'] in _ACTIVE:
                raise ValueError('已有重复文件扫描正在进行')
            self._opened_paths.clear()
            self._batch = None
            self._snapshot = self._empty('running', ids)
            self._snapshot['phase'] = 'inventory'
            self._worker = Thread(target=self._run, args=(libraries,), name='duplicate-scan', daemon=True)
            self._worker.start()
            return self.status()

    def _control(self, expected, state):
        with self._gate:
            if self._snapshot['state'] in expected:
                self._snapshot['state'] = state
                self._gate.notify_all()
            return self.status()

    def pause(self, _request=None):
        return self._control(('running',), 'paused')

    def resume(self, _request=None):
        return self._control(('paused',), 'running')

    def cancel(self, _request=None):
        with self._gate:
            self._batch = None
            return self._control(('running', 'paused'), 'canceling')

    def close(self):
        self.cancel()
        worker = self._worker
        if worker:
            worker.join(timeout=2)
        return not worker or not worker.is_alive()

    def _checkpoint(self):
        with self._gate:
            while self._snapshot['state'] == 'paused':
                self._gate.wait()
            if self._snapshot['state'] == 'canceling':
                raise _Cancelled()

    def _update(self, **values):
        with self._gate:
            self._snapshot.update(values)

    def _run(self, libraries):
        try:
            groups, paths = self._find(libraries)
            with self._gate:
                self._checkpoint()
                self._opened_paths = paths
                self._update(state='completed', groups=groups,
                             reclaimable_bytes=sum(group['reclaimable_bytes'] for group in groups))
        except _Cancelled:
            self._update(state='canceled')
        except Exception:
            self._update(state='failed', error='重复文件扫描失败，请重试。')

    def _find(self, libraries):
        skipped = Counter()
        found = {}
        candidates = []
        for candidate in _inventory(self._store, libraries):
            self._checkpoint()
            candidates.append(candidate)
        self._update(total=len(candidates))
        for count, candidate in enumerate(candidates, 1):
            self._checkpoint()
            if candidate.reason:
                skipped[candidate.reason] += 1
            else:
                try:
                    if candidate.path.suffix.lower() in _PARTIAL_SUFFIXES:
                        skipped['incomplete'] += 1
                    else:
                        path = comparable_path(candidate.path.resolve(strict=True))
                        signature = _inspect(path)
                        identity = signature[:2] if signature[1] else os.path.normcase(str(path))
                        copy = found.setdefault(identity, {'aliases': {}, 'signature': signature})
                        copy['aliases'].setdefault(path, []).append(candidate)
                except (FileNotFoundError, ValueError):
                    skipped['unavailable'] += 1
                except (OSError, RuntimeError):
                    skipped['unreadable'] += 1
            self._update(checked=count, skipped=dict(skipped))
        sizes = defaultdict(list)
        for copy in found.values():
            sizes[copy['signature'][2]].append(copy)
        self._update(phase='hashing', hash_total=sum(
            len(items) for items in sizes.values() if len(items) > 1 or self._shared(items[0])))
        digests = defaultdict(list)
        hashed = 0
        for size, copies in sizes.items():
            if len(copies) < 2 and not self._shared(copies[0]):
                continue
            for copy in copies:
                self._checkpoint()
                expected = copy['signature']
                for path in copy['aliases']:
                    try:
                        digest = self._digest(path, expected)
                        digests[size, digest].append(copy)
                        break
                    except (_Changed, FileNotFoundError, ValueError):
                        reason = 'changed'
                    except OSError:
                        reason = 'unreadable'
                else:
                    skipped[reason] += 1
                hashed += 1
                self._update(hashed=hashed, skipped=dict(skipped))
        return self._report(digests, skipped)

    @staticmethod
    def _shared(copy):
        return sum(map(len, copy['aliases'].values())) > 1

    def _digest(self, path, signature):
        if _inspect(path) != signature or comparable_path(path.resolve(strict=True)) != path:
            raise _Changed()
        identity = signature if signature[1] else (os.path.normcase(str(path)), *signature)
        previous = self._hash_cache.get(identity)
        if previous is not None:
            self._hash_cache.move_to_end(identity)
            return previous
        result = _read_hash(path, signature, self._checkpoint)
        self._hash_cache[identity] = result
        if len(self._hash_cache) > 4096:
            self._hash_cache.popitem(last=False)
        return result

    def _report(self, digests, skipped):
        groups, paths = [], {}
        for (size, digest), copies in sorted(digests.items()):
            self._checkpoint()
            if len(copies) < 2 and not self._shared(copies[0]):
                continue
            current, verified = [], {}
            for copy in copies:
                signature = copy['signature']
                aliases = {}
                for path, candidates in copy['aliases'].items():
                    try:
                        if _inspect(path) == signature and comparable_path(path.resolve(strict=True)) == path:
                            aliases[path] = candidates
                    except (OSError, ValueError, RuntimeError):
                        pass
                if not aliases:
                    skipped['changed'] += 1
                    continue
                references = [item for candidates in aliases.values() for item in candidates]
                external = any(item.external for item in references)
                # An inode with additional links (including unselected libraries) isn't
                # guaranteed to free space by removing a listed catalog file.
                primary = next(iter(aliases))
                recyclable = (not external and signature[-1] == 1 and len(references) == 1
                              and not references[0].protected and _no_alias(primary))
                path = str(primary)
                verified.update((str(alias), signature) for alias in aliases)
                current.append(dict(id=secrets.token_hex(16), kind=_media_kind(primary),
                                    recyclable=recyclable, path=path, alias_paths=[str(alias) for alias in aliases if str(alias) != path],
                                    external=external, alias_count=len(references) - 1,
                                    library_ids=sorted({item.library_id for item in references}),
                                    platforms=sorted({item.platform for item in references}),
                                    source_labels=sorted({item.source_label[:200] for item in references if item.source_label})))
            if len(current) >= 2 or (current and current[0]['alias_count']):
                paths.update(verified)
                groups.append(dict(id=secrets.token_hex(16), sha256=digest, size_bytes=size,
                                   physical_copies=len(current), copies=current,
                                   reclaimable_bytes=_reclaimable(size, current)))
        self._update(skipped=dict(skipped))
        groups.sort(key=lambda group: (-group['reclaimable_bytes'], -group['size_bytes'], group['sha256']))
        return groups, paths

    def _group(self, identifier):
        if self._snapshot['state'] == 'completed':
            for group in self._snapshot['groups']:
                if group['id'] == identifier:
                    return group
        raise ValueError('此扫描结果已失效，请重新扫描')

    def _copy_path(self, copy):
        path = Path(copy['path'])
        signature = self._opened_paths.get(copy['path'])
        if signature:
            try:
                if comparable_path(path.resolve(strict=True)) == path and _inspect(path) == signature:
                    return path, signature
            except (OSError, ValueError, RuntimeError):
                pass
        raise ValueError('此文件已变化，请重新扫描')

    def _selected_copy(self, request):
        with self._gate:
            group = self._group(request['group_id'])
            for copy in group['copies']:
                if copy['id'] == request['copy_id']:
                    path, signature = self._copy_path(copy)
                    return copy['kind'], path, signature
        raise ValueError('找不到此扫描结果中的文件')

    def preview(self, request):
        kind, path, _ = self._selected_copy(request)
        size = _LARGE_IMAGE_SIZE if request.get('large') else _THUMBNAIL_SIZE
        try:
            if kind == 'image':
                image = read_image(path, size=size)
            elif kind == 'video':
                image = windows_thumbnail(path, size)
            elif kind == 'comic':
                pages = comic_pages(path)
                image = read_page(path, pages[0]['id'], size) if pages else None
            else:
                return None
        except (OSError, ValueError, RuntimeError):
            return None
        if image is None:
            return None
        with image:
            self._selected_copy(request)
            with BytesIO() as output, image.convert('RGB') as rgb:
                rgb.save(output, 'JPEG', quality=85)
                return 'data:image/jpeg;base64,' + b64encode(output.getvalue()).decode('ascii')

    def video_path(self, request):
        kind, path, signature = self._selected_copy(request)
        if kind != 'video':
            raise ValueError('请选择视频')
        return path, signature

    def _has_incoming_links(self, paths):
        if not paths:
            return False
        marks = ','.join('?' for _ in paths)
        with self._store.lock:
            return self._store.db.execute(
                f'SELECT 1 FROM duplicate_links WHERE target_path IN ({marks}) LIMIT 1',
                tuple(map(str, paths)),
            ).fetchone() is not None

    def _batch_choices(self, group, priority, roots):
        copies = group['copies']
        if not 2 <= len(copies) <= _BATCH_MAX_COPIES_PER_GROUP + 1:
            return None
        if (any(copy['external'] or len(copy['library_ids']) != 1 for copy in copies)
                or len({copy['kind'] for copy in copies}) != 1 or copies[0]['kind'] == 'unknown'):
            return None
        ids = sorted({owner for copy in copies for owner in copy['library_ids']})
        if any(owner not in roots for owner in ids):
            return None
        cross = len(ids) > 1
        if cross and priority not in ids:
            return None
        try:
            for copy in copies:
                path, _ = self._copy_path(copy)
                if not path.is_relative_to(roots[copy['library_ids'][0]]) or not _no_alias(path):
                    return None
        except ValueError:
            return None
        protected = [copy for copy in copies if not copy['recyclable']]
        if len(protected) > 1:
            return None
        keepers = protected or copies
        keepers = sorted((copy for copy in keepers if not cross or copy['library_ids'] == [priority]),
                         key=lambda copy: (copy['path'].casefold(), copy['path']))
        for keeper in keepers:
            chosen = [copy for copy in copies if copy is not keeper]
            paths = [copy['path'] for copy in chosen]
            # A prior keeper may still serve cards in additional libraries.
            # Such chains require the explicit single-group review, never batch.
            if self._has_incoming_links(paths):
                continue
            keep_id = keeper['library_ids'][0]
            candidate_ids = tuple(copy['id'] for copy in chosen)
            row = dict(id=group['id'], paths=paths, keeper_path=keeper['path'], library_ids=ids,
                       cross_library_ids=[owner for owner in ids if owner != keep_id],
                       reclaimable_bytes=group['size_bytes'] * len(chosen), preselected=not cross,
                       copies=deepcopy(copies), keeper_id=keeper['id'], candidate_ids=list(candidate_ids))
            return row, (keeper['id'], candidate_ids, {owner:roots[owner] for owner in ids})
        return None

    def batch_plan(self, request):
        with self._gate:
            self._batch = None
            if self._snapshot['state'] != 'completed':
                raise ValueError('请先完成本次重复文件扫描')
            priority = request.get('priority_library_id')
            with self._libraries.lock:
                roots = {row['id']:Path(row['path']) for row in self._libraries.items}
            if priority is not None and (priority not in roots or priority not in self._snapshot['library_ids']):
                raise ValueError('保留优先库必须在本次扫描范围内')
            groups, trusted = [], {}
            for group in self._snapshot['groups']:
                if len(groups) >= _BATCH_MAX_GROUPS:
                    break
                if (choice := self._batch_choices(group, priority, roots)) is not None:
                    row, operation = choice
                    groups.append(row)
                    trusted[row['id']] = operation
            identifier = secrets.token_hex(24)
            self._batch = (identifier, monotonic() + _BATCH_TTL, trusted)
            return dict(plan_id=identifier, groups=groups, skipped=len(self._snapshot['groups']) - len(groups))

    @staticmethod
    def _batch_selection(identifiers, trusted, requested):
        selected = {}
        for row in requested:
            if type(row) is not dict or row.keys() != {'group_id', 'copy_ids'}:
                raise ValueError('批量副本选择格式无效')
            identifier, copies = row['group_id'], row['copy_ids']
            if (type(identifier) is not str or identifier not in identifiers or identifier in selected
                    or type(copies) is not list or not 1 <= len(copies) <= _BATCH_MAX_COPIES_PER_GROUP
                    or any(type(copy) is not str for copy in copies)):
                raise ValueError('只能选择批量方案中的副本')
            allowed = trusted[identifier][1]
            requested_ids = set(copies)
            if len(requested_ids) != len(copies) or not requested_ids <= set(allowed):
                raise ValueError('只能选择可回收副本，每组必须保留一份')
            selected[identifier] = tuple(copy for copy in allowed if copy in requested_ids)
        if selected.keys() != identifiers:
            raise ValueError('所选副本与批量方案不匹配')
        return selected

    def batch_apply(self, request):
        with self._gate:
            batch = self._batch
            if batch is None or batch[0] != request['plan_id'] or batch[1] <= monotonic():
                raise ValueError('批量处理计划已失效，请重新生成')
            ids = request['group_ids']
            if not ids or len(ids) != len(set(ids)) or any(identifier not in batch[2] for identifier in ids):
                raise ValueError('只能处理计划中选中的重复组')
            # Validate every group before consuming the plan or moving any file.
            chosen_by_group = (self._batch_selection(set(ids), batch[2], request['copy_selections'])
                               if 'copy_selections' in request else None)
            self._batch = None
            recycled = failed = skipped = 0
            for identifier in ids:
                keeper, candidates, roots = batch[2][identifier]
                chosen = candidates if chosen_by_group is None else chosen_by_group[identifier]
                try:
                    result = self._recycle(dict(group_id=identifier, copy_ids=chosen),
                                           keeper_id=keeper, expected_roots=roots)
                except (OSError, RuntimeError, ValueError, sqlite3.Error):
                    skipped += 1
                    continue
                recycled += result['recycled']
                failed += result['failed']
            return dict(report=deepcopy(self._snapshot), recycled=recycled, failed=failed, skipped=skipped)

    def recycle(self, request):
        with self._gate:
            self._batch = None
            result = self._recycle(request)
            return dict(report=deepcopy(self._snapshot), **result)

    def _recycle(self, request, *, keeper_id=None, expected_roots=None):
        with self._gate:
            group = self._group(request['group_id'])
            selected = set(request['copy_ids'])
            copies = {copy['id']:copy for copy in group['copies']}
            if not selected or len(selected) != len(request['copy_ids']) or not selected <= copies.keys():
                raise ValueError('请选择此组中要移入回收站的文件')
            if len(selected) == len(copies):
                raise ValueError('每组必须留下一份文件')
            chosen = [copy for key, copy in copies.items() if key in selected]
            if any(not copy['recyclable'] for copy in chosen):
                raise ValueError('共用文件或外部引用不能在这里删除')

            # Recheck current catalog ownership in every library, including references
            # not present in the original scan. Never accept a caller-supplied path.
            with self._libraries.lock:
                libraries = list(self._libraries.items)
            targets = {self._copy_path(copy)[0]:copy for copy in chosen}
            paths = {Path(copy['path']) for copy in copies.values()}
            roots = {library['id']:Path(library['path']) for library in libraries}
            if expected_roots is not None and (any(roots.get(owner) != root for owner, root in expected_roots.items())
                                               or self._has_incoming_links(targets)):
                raise ValueError('保留位置或已有的文件引用已变化，请重新生成计划')
            owners = defaultdict(list)
            for candidate in _inventory(self._store, libraries):
                if candidate.path in paths:
                    owners[candidate.path].append(candidate)
            for path, copy in targets.items():
                refs = owners[path]
                if (len(refs) != 1 or refs[0].external or refs[0].protected
                        or refs[0].origin_id is None or [refs[0].library_id] != copy['library_ids']
                        or not path.is_relative_to(roots[refs[0].library_id]) or not _no_alias(path)):
                    raise ValueError('文件引用已变化，请重新扫描')

            survivor = None
            for key, copy in copies.items():
                if ((keeper_id is not None and key != keeper_id) or key in selected or copy['external']
                        or any(item['kind'] != copy['kind'] for item in chosen)):
                    continue
                try:
                    path, signature = self._copy_path(copy)
                    root = next((roots[ref.library_id] for ref in owners[path]
                                 if not ref.external and path.is_relative_to(roots[ref.library_id])
                                 and (keeper_id is None or copy['library_ids'] == [ref.library_id])), None)
                    if root is not None and _no_alias(path) and _read_hash(path, signature, lambda: None) == group['sha256']:
                        survivor, survivor_root = copy, root
                        break
                except (_Changed, OSError, ValueError, RuntimeError):
                    continue
            if survivor is None:
                raise ValueError('没有可安全保留并关联的同类库内副本，请重新扫描或调整选择')

            removed = []
            for copy in chosen:
                try:
                    path, signature = self._copy_path(copy)

                    def guarded_recycle(target):
                        retained, retained_sig = self._copy_path(survivor)
                        self._copy_path(copy)
                        owner, = owners[path]
                        origin_type = 'x' if owner.platform == 'x' else 'local'
                        with self._store.duplicate_links.before_recycling(
                            origin_type, owner.origin_id, path, roots[owner.library_id], signature,
                            retained, survivor_root, retained_sig,
                        ):
                            self._copy_path(survivor)
                            self._copy_path(copy)
                            recycle_file(target)
                            if target.exists():
                                raise OSError('文件未移入回收站')

                    recycle_verified(path, group['size_bytes'], group['sha256'], guarded_recycle)
                except (OSError, ValueError, RuntimeError, sqlite3.Error):
                    if keeper_id is not None:
                        break
                    continue
                removed.append(copy['id'])
                self._opened_paths.pop(copy['path'], None)
                for library in copy['library_ids']:
                    self._libraries.invalidate_capacity(library)
            group['copies'] = [copy for copy in group['copies'] if copy['id'] not in removed]
            group['physical_copies'] = len(group['copies'])
            group['reclaimable_bytes'] = _reclaimable(group['size_bytes'], group['copies'])
            groups = self._snapshot['groups']
            if group['physical_copies'] == 1 and not group['copies'][0]['alias_count']:
                groups.remove(group)
            self._snapshot['reclaimable_bytes'] = sum(row['reclaimable_bytes'] for row in groups)
            return dict(recycled=len(removed), failed=len(chosen)-len(removed))

    def open_folder(self, request):
        path = Path(request['path'])
        with self._gate:
            signature = self._opened_paths.get(request['path'])
        if signature:
            try:
                if comparable_path(path.resolve(strict=True)) == path and _inspect(path) == signature:
                    return self._native.open_file(path.parent)
            except (OSError, ValueError, RuntimeError):
                pass
        raise ValueError('此扫描结果已失效，请重新扫描')
