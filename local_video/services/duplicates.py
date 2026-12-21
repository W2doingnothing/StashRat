# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Full-file duplicate inventory and guarded recycling over catalogued libraries."""
from base64 import b64encode
from collections import Counter, OrderedDict, defaultdict
from copy import deepcopy
from dataclasses import dataclass, replace
import hashlib
import json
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
from ..local_collection import LocalCollection, path_key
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
_SKIP_PAGE_SIZE = 50
_BATCH_MAX_GROUPS = 50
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
    detail: dict | None = None
    action: tuple | None = None
    cause: str = ''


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


def _missing_cause(path, root, invalid='registration_changed'):
    try:
        Path(root.anchor).stat()
    except OSError:
        return 'drive_offline'
    try:
        if not root.is_dir():
            return 'library_missing'
    except OSError:
        return 'not_accessible'
    if path is None:
        return 'no_path'
    try:
        path.stat()
    except FileNotFoundError:
        return 'file_missing'
    except OSError:
        return 'not_accessible'
    return invalid


def _x_detail(row):
    return dict(title=f"推文 {row['tweet_id']} · 媒体 {row['media_id']}", author=row['author'],
                body=row['tweet_text'], source_url=row['source'], task_state=row['state'])


def _telegram_detail(row):
    try:
        p = json.loads(row['payload'])
        if not isinstance(p,dict):
            p = {}
    except (TypeError,ValueError):
        p = {}
    return dict(title=p.get('name') or p.get('title') or f"消息 {row['message_id']} · 媒体 {row['media_id']}",
                author=p.get('forward_title') or p.get('peer_title'),
                body=p.get('text') or p.get('body'), source_url=p.get('source_url') or p.get('url'),
                task_ref=f"消息 {row['message_id']} · 媒体 {row['media_id']}", task_state=row['state'])


def _inventory(store, libraries, *, include_hidden=True, check_paths=None):
    """Snapshot registered queue/collection rows, then yield paths without a held DB lock."""
    with store.lock:
        plans = []
        linked_x = {row[0] for row in store.db.execute("SELECT origin_id FROM duplicate_links WHERE origin_type='x'")}
        shared_entries = {row[0] for row in store.db.execute(
            'SELECT entry FROM local_memberships GROUP BY entry HAVING count(*) > 1')}
        for library in libraries:
            key, root = library['id'], library['path']
            migration = store.db.execute("""SELECT 1 FROM library_moves
                WHERE phase NOT IN ('done','abandoned') AND (? IN (id,source_id,destination_id) OR ? IN (source,destination))""",
                (key, root)).fetchone()
            if migration or library.get('auto_flatten_pending'):
                plans.append((library, None, None, None, None))
                continue
            states = "state!='canceled'" if include_hidden else "state NOT IN ('canceled','removed','removing','media_ignored')"
            x = [dict(r) for r in store.db.execute(f'''SELECT id,author,tweet_id,media_id,media_type,extension,
                quality,output,local_path,state,source,tweet_text FROM jobs WHERE output=? AND {states}''',(root,))]
            archived_scope = '' if include_hidden else " AND ml.state='completed'"
            telegram = store.db.execute(f"""SELECT ll.*, ts.library, ts.variant AS archived_variant, ts.url AS source_url,
                    ml.state AS model_state,c.text AS content_body, m2.native_id AS native_media,
                    s2.scope AS peer_scope,
                    COALESCE(NULLIF(tm.forward_title,''),NULLIF(c.author,''),'') AS source_label
                FROM telegram_saved ts JOIN model_locations ml ON ml.id=ts.model_location
                JOIN model_variants v ON v.id=ml.variant_id JOIN model_media media ON media.id=v.media_id
                JOIN model_contents c ON c.id=media.content_id LEFT JOIN telegram_messages tm ON tm.content=c.id
                JOIN model_media m2 ON m2.id=v.media_id JOIN model_sources s2 ON s2.id=c.source_id
                LEFT JOIN local_locations ll ON ll.id=ts.local_location WHERE ts.library=?{archived_scope}""", (key,)).fetchall()
            incomplete_telegram = store.db.execute('''SELECT id,peer_id,message_id,media_id,payload,root,filename,state
                FROM telegram_downloads WHERE library_id=? AND hidden=0 AND state NOT IN ('completed','canceled','media_ignored')''',
                (key,)).fetchall()
            local = store.db.execute("""SELECT m.entry AS entry_id,e.kind,e.title AS entry_title,e.body AS content_body,l.*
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
            registered = _path_or_none(row['local_path'])
            action = ('x',row['id'],row['state'])
            if row['state'] != 'completed':
                yield Candidate(key, 'x', registered, reason='incomplete', detail=_x_detail(row), action=action)
                continue
            try:
                path = comparable_path(destination_for(row))
                if check_paths is not None and path not in check_paths:
                    continue
                if row['id'] in linked_x and not path.is_file():
                    if _resolved_duplicate(store,'x',row['id'],registered or path):
                        continue
                yield Candidate(key, 'x', path, not path.is_relative_to(root),
                                protected=not _no_alias(registered or path), source_label=row['author'] or '',
                                origin_id=row['id'], detail=_x_detail(row), action=action)
            except (OSError, ValueError, RuntimeError):
                yield Candidate(key, 'x', registered, reason='unavailable', detail=_x_detail(row), action=action,
                                cause=_missing_cause(registered,root))
        for raw in incomplete_telegram:
            item = dict(raw)
            target = (Path(item['root']) / 'Telegram' / item['filename']) if item['root'] else None
            yield Candidate(key, 'telegram', _path_or_none(target), reason='incomplete', detail=_telegram_detail(item),
                            action=('telegram_task',item['id'],item['state']))
        # Ownership checks still read every library and membership. Avoid
        # opening unrelated local/Telegram files when checking a known path.
        for platform, rows in (('telegram', telegram), ('local', local)):
            for row in rows:
                if check_paths is not None and (not row['path'] or comparable_path(row['path']) not in check_paths):
                    continue
                if candidate := _location(store, key, platform, dict(row), root, shared_entries):
                    yield candidate


def _path_or_none(value):
    path = comparable_path(value) if value else None
    return path if path and path.is_absolute() else None


def _resolved_duplicate(store, origin_type, origin_id, original):
    if original is None or origin_id is None:
        return False
    link = store.duplicate_links.link(origin_type, origin_id, original)
    return bool(link and store.duplicate_links.verified(link['target_path'],link['target_root'],link['target_sig']))


def _location(store, key, platform, row, root, shared_entries):
    registered = _path_or_none(row['path'])
    detail = dict(title=row.get('entry_title') or (registered.name if registered else ''),
                  author=row.get('source_label'), body=row.get('content_body'), source_url=row.get('source_url'),
                  task_ref=row.get('native_media'))
    action = ('telegram_saved',row['archived_variant'],row.get('model_state')) if platform=='telegram' else ('local',row['id'],None)
    if row.get('model_state', 'completed') != 'completed':
        return Candidate(key, platform, registered, reason='incomplete', protected=True, detail=detail)
    if row['directory']:
        return Candidate(key, platform, registered, reason='folder_comic' if row.get('kind') == 'comic' else 'unavailable',
                         detail=detail, cause='directory')
    if registered is None or LocalCollection.state(row) != 'available':
        if _resolved_duplicate(store,'local',row['id'],registered):
            return None
        cause = _missing_cause(registered,Path(row['root']) if row.get('root') else root)
        if registered and row['id'] and store.duplicate_links.link('local',row['id'],registered):
            cause = 'redirect_unavailable'
        return Candidate(key, platform, registered, reason='unavailable', detail=detail, action=action, cause=cause)
    path = comparable_path(registered)
    return Candidate(key, platform, path, not row['managed'] or not path.is_relative_to(root),
                     protected=row['entry'] in shared_entries or not _no_alias(path),
                     source_label=row.get('source_label') or '', origin_id=row['id'], detail=detail, action=action)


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
        self._skipped_details = []
        self._batch = None
        self._hash_cache = OrderedDict()
        self._snapshot = self._empty('idle')

    @staticmethod
    def _empty(state, library_ids=()):
        return dict(state=state, library_ids=list(library_ids), phase=None, checked=0, total=0,
                    hashed=0, hash_total=0, skipped={}, groups=[], reclaimable_bytes=0)

    def scanning(self, library=None):
        with self._gate:
            return self._snapshot['state'] in _ACTIVE and (
                library is None or library in self._snapshot['library_ids'])

    def status(self, _request=None):
        with self._gate:
            return deepcopy(self._snapshot)

    @staticmethod
    def _skip_id(candidate, reason):
        return hashlib.sha256(repr((candidate.library_id,candidate.platform,candidate.action,
                                   str(candidate.path),reason,candidate.cause)).encode()).hexdigest()

    @staticmethod
    def _can_ignore(candidate, reason):
        return bool(candidate.action and (reason == 'unavailable' and candidate.cause == 'file_missing'
                    or reason == 'incomplete' and candidate.action[0] in ('x','telegram_task')
                    and candidate.action[-1] != 'downloading'))

    def skip_details(self, request):
        with self._gate:
            if self._snapshot['state'] != 'completed':
                raise ValueError('请先完成本次重复文件扫描')
            offset = max(0, request.get('offset', 0))
            items = []
            for candidate, reason in self._skipped_details[offset:offset+_SKIP_PAGE_SIZE]:
                row = dict(id=self._skip_id(candidate,reason), reason=reason, library_id=candidate.library_id,
                           platform=candidate.platform, cause=candidate.cause, can_ignore=self._can_ignore(candidate,reason))
                if request.get('include_paths'):
                    for key, value in (candidate.detail or {}).items():
                        if isinstance(value,str) and value:
                            row[key] = value[:2000]
                    if candidate.path is not None:
                        row['path'] = str(candidate.path)
                items.append(row)
            return dict(items=items, total=len(self._skipped_details))

    def skip_ignore(self, request):
        with self._gate:
            found = next(((candidate,reason) for candidate,reason in self._skipped_details
                          if self._skip_id(candidate,reason) == request['id']),None)
            if self._snapshot['state'] != 'completed' or not request.get('confirmed') or not found or not self._can_ignore(*found):
                raise ValueError('只能确认忽略本次扫描中的指定缺失条目或未完成任务')
            candidate,reason = found
            library = self._libraries.get(candidate.library_id)
            db, lock = self._store.db, self._store.lock
            with lock, db:
                fresh = next((item for item in _inventory(self._store,[library],include_hidden=False)
                              if item.action == candidate.action and item.path == candidate.path),None)
                if not fresh:
                    raise ValueError('任务或文件已变化，请重新扫描')
                cause = fresh.cause
                if not fresh.reason and reason=='unavailable':
                    root = Path(library['path'])
                    cause = _missing_cause(fresh.path,root)
                    if fresh.path and _resolved_duplicate(self._store,'x',fresh.origin_id,fresh.path):
                        cause = 'redirect_available'
                if reason == 'unavailable' and cause != 'file_missing' or reason == 'incomplete' and fresh.reason != 'incomplete':
                    raise ValueError('任务或文件已变化，请重新扫描')
                self._ignore_index(library,fresh)
            self._skipped_details = [row for row in self._skipped_details if row != found]
            self._snapshot['skipped'] = dict(Counter(reason for _,reason in self._skipped_details))
            return self.status()

    def _ignore_index(self, library, candidate):
        db = self._store.db
        scope = library['id']
        kind, ident, _ = candidate.action
        if kind == 'x':
            job = db.execute('SELECT * FROM jobs WHERE id=? AND output=?',(ident,library['path'])).fetchone()
            key = tuple(job[name] for name in ('tweet_id','media_id','media_type','output'))
            same = db.execute("""SELECT * FROM jobs WHERE tweet_id=? AND media_id=? AND media_type=? AND output=?""",key).fetchall()
            for version in same:
                if version['state'] in ('downloading', 'removing') or version['relocation_source']:
                    raise ValueError('媒体正在下载、移除或转移，请稍后重试')
                if version['state'] in ('removed','media_ignored'):
                    continue
                original = destination_for(dict(version))
                if _missing_cause(original,Path(library['path'])) != 'file_missing' or self._store.duplicate_links.link('x',version['id'],original):
                    raise ValueError('还有可用文件或去重引用，未移除收藏')
            db.execute("""UPDATE jobs SET state='media_ignored',force_download=0,error='',url='',source='',
                local_path='',tweet_text='',preview_url='',author='',sha256='',bytes=0
                WHERE tweet_id=? AND media_id=? AND media_type=? AND output=?
                AND state NOT IN ('removed','media_ignored')""", key)
            if not db.execute('''SELECT 1 FROM jobs WHERE tweet_id=?
                    AND state NOT IN ('removed','removing','media_ignored','canceled')''',(key[0],)).fetchone():
                db.execute("DELETE FROM catalog_message_tags WHERE platform='x' AND message_id=?",(key[0],))
                db.execute('''UPDATE model_contents SET text='',author=NULL WHERE native_id=?
                    AND source_id IN (SELECT id FROM model_sources WHERE platform='x')''',(key[0],))
            return
        if kind == 'telegram_task':
            if candidate.path is not None and _missing_cause(candidate.path, Path(library['path'])) != 'file_missing':
                raise ValueError('文件已存在或媒体库不可用，未忽略任务')
            row = db.execute('SELECT peer_id,message_id,media_id FROM telegram_downloads WHERE id=? AND library_id=?',
                             (ident,scope)).fetchone()
            native = f'{row[1]}:{row[2]}'
            if db.execute('''SELECT 1 FROM telegram_saved t JOIN model_variants v ON v.id=t.variant
                    JOIN model_media m ON m.id=v.media_id JOIN model_contents c ON c.id=m.content_id
                    JOIN model_sources s ON s.id=c.source_id
                    WHERE t.library=? AND s.platform='telegram' AND s.scope=? AND m.native_id=?''',
                    (scope,row[0],native)).fetchone():
                raise ValueError('此媒体已有收藏记录，请在扫描结果里核对原收藏')
            self._ignore_telegram(scope,row[0],native)
            return
        if kind == 'telegram_saved':
            row = db.execute("""SELECT t.entry,t.local_location,t.model_location,s.scope,m.native_id,c.id
                FROM telegram_saved t JOIN model_variants v ON v.id=t.variant
                JOIN model_media m ON m.id=v.media_id JOIN model_contents c ON c.id=m.content_id
                JOIN model_sources s ON s.id=c.source_id
                WHERE t.library=? AND t.variant=? AND s.platform='telegram'""",(scope,ident)).fetchone()
            entry, location, model_location, peer, native, content = row
            self._ignore_telegram(scope,peer,native)
            db.execute("UPDATE model_locations SET state='removed',local_path='' WHERE id=?",(model_location,))
            db.execute('DELETE FROM telegram_saved WHERE library=? AND variant=?',(scope,ident))
            if not db.execute('''SELECT 1 FROM telegram_saved t JOIN model_variants v ON v.id=t.variant
                    JOIN model_media m ON m.id=v.media_id WHERE m.content_id=?''',(content,)).fetchone():
                db.execute("UPDATE model_contents SET text='',author=NULL WHERE id=?",(content,))
                db.execute('DELETE FROM telegram_messages WHERE content=?',(content,))
            if db.execute('SELECT 1 FROM telegram_saved WHERE library=? AND entry=?',(scope,entry)).fetchone():
                return
        else:
            location = ident
            row = db.execute('SELECT entry FROM local_locations WHERE id=?',(location,)).fetchone()
            entry = row[0]
            if db.execute('SELECT 1 FROM telegram_saved WHERE library=? AND entry=?',(scope,entry)).fetchone():
                raise ValueError('这条收藏还关联其他来源，请从原来源核对')
        # Do not hide a separate local copy that still exists in this library.
        for other in db.execute('SELECT * FROM local_locations WHERE entry=? AND id<>?',(entry,location)):
            row = dict(other)
            if row['owner'] in (None, scope) and (LocalCollection.state(row) == 'available'
                    or _resolved_duplicate(self._store, 'local', row['id'], Path(row['path']))):
                raise ValueError('这条收藏还有可用文件或去重引用，未移除收藏')
        db.execute('INSERT OR IGNORE INTO local_scan_exclusions VALUES(?,?)',(scope,entry))
        db.execute('DELETE FROM local_memberships WHERE library=? AND entry=?',(scope,entry))
        if not db.execute('SELECT 1 FROM local_memberships WHERE entry=?',(entry,)).fetchone():
            db.execute("UPDATE local_entries SET display_title='',body='',text_edited=0 WHERE id=?",(entry,))
            db.execute('DELETE FROM local_tags WHERE entry=?',(entry,))

    def _ignore_telegram(self, library, peer, native):
        db = self._store.db
        if db.execute("""SELECT 1 FROM telegram_downloads WHERE library_id=? AND peer_id=?
                AND message_id || ':' || media_id=? AND state='downloading'""",(library,str(peer),native)).fetchone():
            raise ValueError('媒体正在下载，请稍后重试')
        db.execute('INSERT OR IGNORE INTO telegram_scan_ignored_media VALUES(?,?,?)',(library,str(peer),native))
        db.execute("""UPDATE telegram_downloads SET state='media_ignored',hidden=1,auto_paused=0,resume_on_start=0,
                   retry_at=0,error='' WHERE library_id=? AND peer_id=? AND message_id || ':' || media_id=?
                   AND state!='downloading'""",(library,str(peer),native))

    def start(self, request):
        ids = request['library_ids']
        if not ids or not all(ids) or len(ids) != len(set(ids)):
            raise ValueError('请选择要扫描的媒体库')
        libraries = [self._libraries.get(identifier) for identifier in ids]
        with self._gate:
            if self._snapshot['state'] in _ACTIVE:
                raise ValueError('已有重复文件扫描正在进行')
            self._opened_paths.clear()
            self._skipped_details = []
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
            groups, paths, details = self._find(libraries)
            with self._gate:
                self._checkpoint()
                self._opened_paths = paths
                self._skipped_details = details
                self._update(state='completed', groups=groups,
                             reclaimable_bytes=sum(group['reclaimable_bytes'] for group in groups))
        except _Cancelled:
            self._update(state='canceled')
        except Exception:
            self._update(state='failed', error='重复文件扫描失败，请重试。')

    def _find(self, libraries):
        skipped = Counter()
        details = []

        def record(candidate, reason):
            skipped[reason] += 1
            details.append((candidate, reason))

        found = {}
        candidates = []
        for candidate in _inventory(self._store, libraries, include_hidden=False):
            self._checkpoint()
            candidates.append(candidate)
        self._update(total=len(candidates))
        for count, candidate in enumerate(candidates, 1):
            self._checkpoint()
            if candidate.reason:
                record(candidate,candidate.reason)
            else:
                try:
                    if candidate.path.suffix.lower() in _PARTIAL_SUFFIXES:
                        record(candidate,'incomplete')
                    else:
                        path = comparable_path(candidate.path.resolve(strict=True))
                        signature = _inspect(path)
                        identity = signature[:2] if signature[1] else os.path.normcase(str(path))
                        copy = found.setdefault(identity, {'aliases': {}, 'signature': signature})
                        copy['aliases'].setdefault(path, []).append(candidate)
                except (FileNotFoundError, ValueError):
                    root = next(Path(row['path']) for row in libraries if row['id'] == candidate.library_id)
                    cause = _missing_cause(candidate.path,root)
                    if candidate.platform == 'x' and self._store.duplicate_links.link('x',candidate.origin_id,candidate.path):
                        cause = 'redirect_unavailable'
                    record(replace(candidate,cause=cause),'unavailable')
                except (OSError, RuntimeError):
                    record(candidate,'unreadable')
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
                    record(next(iter(copy['aliases'].values()))[0],reason)
                hashed += 1
                self._update(hashed=hashed, skipped=dict(skipped))
        groups, paths = self._report(digests, skipped, record)
        return groups, paths, details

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

    def _report(self, digests, skipped, record):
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
                    record(next(iter(copy['aliases'].values()))[0],'changed')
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

    def _shared_location(self, path, signature, roots, scope):
        # One managed location ID may serve several library memberships and
        # Telegram cards. Repointing that ID preserves every card and its metadata.
        if signature[-1] != 1 or not _no_alias(path):
            return None
        store = self._store
        with store.lock:
            raw = store.db.execute('SELECT * FROM local_locations WHERE path_key=?',(path_key(path),)).fetchone()
            if not raw:
                return None
            row = dict(raw)
            owner = row['owner']
            if (not row['managed'] or row['directory'] or owner not in roots
                    or Path(row['path']) != path or Path(row['root']) != roots[owner]
                    or not path.is_relative_to(roots[owner]) or LocalCollection.state(row) != 'available'):
                return None
            memberships = tuple(sorted(entry[0] for entry in store.db.execute(
                'SELECT library FROM local_memberships WHERE entry=?',(row['entry'],))))
            telegram = tuple(sorted(tuple(item) for item in store.db.execute(
                '''SELECT t.library,t.variant,t.entry,t.model_location,coalesce(m.state,'')
                   FROM telegram_saved t LEFT JOIN model_locations m ON m.id=t.model_location
                   WHERE t.local_location=?''',(row['id'],))))
            if any(item[2] != row['entry'] or item[4] != 'completed' for item in telegram):
                return None
            libraries = tuple(sorted(set(memberships).union(item[0] for item in telegram)))
            if len(libraries) < 2 or owner not in libraries or not set(libraries) <= scope or not set(libraries) <= roots.keys():
                return None
            if any(store.db.execute('''SELECT 1 FROM library_moves WHERE phase NOT IN ('done','abandoned')
                       AND (? IN (id,source_id,destination_id) OR ? IN (source,destination))''',
                                   (key,str(roots[key]))).fetchone() for key in libraries):
                return None
        return row['id'], owner, libraries, memberships, telegram

    def _batch_choices(self, group, roots):
        copies = group['copies']
        if not 2 <= len(copies) <= _BATCH_MAX_COPIES_PER_GROUP + 1:
            return None
        if len({copy['kind'] for copy in copies}) != 1 or copies[0]['kind'] == 'unknown':
            return None
        scope = set(self._snapshot['library_ids'])
        ids, shared, physical = set(), {}, {}
        paths, signatures = {}, {}
        try:
            for copy in copies:
                identifier = copy['id']
                path, signature = self._copy_path(copy)
                if not _no_alias(path):
                    return None
                if not copy['recyclable']:
                    spec = self._shared_location(path,signature,roots,scope)
                    if spec is not None:
                        shared[identifier] = spec
                if identifier in shared:
                    _, owner, libraries, *_ = shared[identifier]
                    if not set(copy['library_ids']).issubset(libraries):
                        return None
                else:
                    if copy['external'] or len(copy['library_ids']) != 1:
                        return None
                    owner, = copy['library_ids']
                    libraries = (owner,)
                    if owner not in roots or not path.is_relative_to(roots[owner]):
                        return None
                physical[identifier] = owner
                ids.update(libraries)
                paths[identifier], signatures[path] = str(path), signature
        except ValueError:
            return None
        incoming = self._store.duplicate_links.incoming_matches(signatures)
        required = [copy['id'] for copy in copies
                    if (not copy['recyclable'] and copy['id'] not in shared)
                    or incoming.get(paths[copy['id']]) is False]
        linked = [identifier for identifier, path in paths.items() if incoming.get(path)]
        if len(required) == len(copies):
            return None
        public = [dict(copy, physical_library_id=physical[copy['id']],
                       reference_library_ids=list(shared[copy['id']][2]) if copy['id'] in shared else copy['library_ids'])
                  for copy in copies]
        row = dict(id=group['id'], size_bytes=group['size_bytes'], library_ids=sorted(ids),
                   copies=public, must_keep_ids=required, linked_copy_ids=linked, shared_copy_ids=list(shared))
        return row, (tuple(copy['id'] for copy in copies), frozenset(required),
                     {owner:roots[owner] for owner in ids}, shared)

    def batch_plan(self, request):
        with self._gate:
            self._batch = None
            if self._snapshot['state'] != 'completed':
                raise ValueError('请先完成本次重复文件扫描')
            with self._libraries.lock:
                roots = {row['id']:Path(row['path']) for row in self._libraries.items}
            groups, trusted = [], {}
            skipped, next_offset = 0, None
            snapshot = self._snapshot['groups']
            offset = min(len(snapshot),max(0,request.get('offset',0)))
            for index in range(offset,len(snapshot)):
                choice = self._batch_choices(snapshot[index],roots)
                if choice is None:
                    skipped += 1
                    continue
                if len(groups) == _BATCH_MAX_GROUPS:
                    next_offset = index
                    break
                row, operation = choice
                groups.append(row)
                trusted[row['id']] = operation
            identifier = secrets.token_hex(24)
            self._batch = (identifier, monotonic() + _BATCH_TTL, trusted)
            return dict(plan_id=identifier, groups=groups, skipped=skipped, next_offset=next_offset)

    @staticmethod
    def _batch_selection(trusted, requested):
        selected = {}
        for row in requested:
            if type(row) is not dict or row.keys() != {'group_id', 'copy_ids'}:
                raise ValueError('批量保留选择格式无效')
            identifier, copies = row['group_id'], row['copy_ids']
            if (type(identifier) is not str or identifier not in trusted or identifier in selected
                    or type(copies) is not list or len(copies) > _BATCH_MAX_COPIES_PER_GROUP + 1
                    or any(type(copy) is not str for copy in copies)):
                raise ValueError('只能选择批量方案中的副本')
            allowed, required, roots, shared = trusted[identifier]
            retained = frozenset(copies)
            if len(retained) != len(copies) or not retained.issubset(allowed):
                raise ValueError('只能保留此组中的文件')
            if retained and not required <= retained:
                raise ValueError('受保护的文件不能移入回收站')
            chosen = [copy for copy in allowed if copy not in retained] if retained else []
            if any(copy in shared for copy in chosen) and len(retained) != 1:
                raise ValueError('合并跨库共用文件时，请只选择一份保留')
            selected[identifier] = (retained, chosen, roots, shared)
        return selected

    def batch_apply(self, request):
        with self._gate:
            batch = self._batch
            if batch is None or batch[0] != request['plan_id'] or batch[1] <= monotonic():
                raise ValueError('批量处理计划已失效，请重新生成')
            # Validate every explicit keeper set before consuming the plan or moving files.
            operations = self._batch_selection(batch[2], request['keep_selections'])
            self._batch = None
            recycled = failed = skipped = 0
            for identifier, (retained, chosen, roots, shared) in operations.items():
                if not chosen:
                    skipped += 1
                    continue
                try:
                    result = self._recycle(dict(group_id=identifier, copy_ids=chosen),
                                           retained_ids=retained, expected_roots=roots, shared=shared)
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

    def _recycle(self, request, *, retained_ids=None, expected_roots=None, shared=None):
        with self._gate:
            group = self._group(request['group_id'])
            selected = set(request['copy_ids'])
            copies = {copy['id']:copy for copy in group['copies']}
            if not selected or len(selected) != len(request['copy_ids']) or not selected <= copies.keys():
                raise ValueError('请选择此组中要移入回收站的文件')
            if len(selected) == len(copies):
                raise ValueError('每组必须留下一份文件')
            chosen = [copy for key, copy in copies.items() if key in selected]
            shared = shared or {}
            if any(not copy['recyclable'] and copy['id'] not in shared for copy in chosen):
                raise ValueError('共用文件或外部引用不能在这里删除')

            # Recheck current catalog ownership in every library, including references
            # not present in the original scan. Never accept a caller-supplied path.
            with self._libraries.lock:
                libraries = list(self._libraries.items)
            targets = {self._copy_path(copy)[0]:copy for copy in chosen}
            paths = {Path(copy['path']) for copy in copies.values()}
            roots = {library['id']:Path(library['path']) for library in libraries}
            if ((expected_roots is not None and any(roots.get(owner) != root for owner, root in expected_roots.items()))
                    or not all(self._store.duplicate_links.incoming_matches(
                        {path:self._opened_paths[str(path)] for path in targets}).values())):
                raise ValueError('保留位置或已有的文件引用已变化，请重新生成计划')

            def current_owners():
                result = defaultdict(list)
                for candidate in _inventory(self._store, libraries, check_paths=paths):
                    if candidate.path in paths:
                        result[candidate.path].append(candidate)
                return result

            revision = self._store.db.total_changes
            owners = current_owners()
            scope = set(self._snapshot['library_ids'])

            def verify_shared(copy, path, signature):
                spec = shared[copy['id']]
                location_id, owner, libraries, *_ = spec
                refs = owners[path]
                if (self._shared_location(path,signature,roots,scope) != spec
                        or not any(ref.library_id == owner and not ref.external for ref in refs)
                        or any(ref.platform not in ('local','telegram') or ref.origin_id != location_id
                               or ref.library_id not in libraries for ref in refs)):
                    raise ValueError('跨库共用的文件或收藏关系已变化，请重新扫描')
                return location_id, owner

            origins = {}
            for path, copy in targets.items():
                if copy['id'] in shared:
                    location_id, owner = verify_shared(copy,path,self._opened_paths[str(path)])
                    origins[path] = ('local', location_id, owner)
                    continue
                refs = owners[path]
                if (len(refs) != 1 or refs[0].external or refs[0].protected
                        or refs[0].origin_id is None or [refs[0].library_id] != copy['library_ids']
                        or not path.is_relative_to(roots[refs[0].library_id]) or not _no_alias(path)):
                    raise ValueError('文件引用已变化，请重新扫描')
                ref = refs[0]
                origins[path] = ('x' if ref.platform == 'x' else 'local', ref.origin_id, ref.library_id)

            survivors = []
            for key, copy in copies.items():
                if ((retained_ids is not None and key not in retained_ids) or key in selected or (copy['external'] and key not in shared)
                        or any(item['kind'] != copy['kind'] for item in chosen)):
                    continue
                try:
                    path, signature = self._copy_path(copy)
                    if key in shared:
                        _, owner = verify_shared(copy,path,signature)
                        root = roots[owner]
                    else:
                        root = next((roots[ref.library_id] for ref in owners[path]
                                     if not ref.reason and ref.origin_id is not None and not ref.external
                                     and ref.library_id in copy['library_ids'] and path.is_relative_to(roots[ref.library_id])
                                     and (retained_ids is None or copy['library_ids'] == [ref.library_id])), None)
                    if root is not None and _no_alias(path) and _read_hash(path, signature, lambda: None) == group['sha256']:
                        survivors.append((copy, root))
                        if retained_ids is None:
                            break
                except (_Changed, OSError, ValueError, RuntimeError):
                    continue
            if not survivors or (retained_ids is not None and len(survivors) != len(retained_ids)):
                raise ValueError('没有可安全保留并关联的同类库内副本，请重新扫描或调整选择')

            by_library = {}
            for survivor, root in survivors:
                for owner in survivor['library_ids']:
                    by_library.setdefault(owner, (survivor, root))

            removed = []
            for copy in chosen:
                try:
                    path, signature = self._copy_path(copy)
                    origin_type, origin_id, owner = origins[path]
                    survivor, survivor_root = by_library.get(owner, survivors[0])

                    def guarded_recycle(target):
                        nonlocal revision
                        retained, retained_sig = self._copy_path(survivor)
                        self._copy_path(copy)
                        with self._libraries.lock:
                            if {row['id']:Path(row['path']) for row in self._libraries.items} != roots:
                                raise ValueError('媒体库已变化，请重新扫描')
                        with self._store.lock:
                            # Hashing large files leaves time for downloads, moves or new memberships.
                            # Re-read registrations only when the catalog changed during verification.
                            if revision != self._store.db.total_changes:
                                fresh = current_owners()
                                if any(fresh[p] != owners[p] for p in paths if str(p) in self._opened_paths):
                                    raise ValueError('文件引用已变化，请重新扫描')
                            if copy['id'] in shared:
                                verify_shared(copy,path,signature)
                            if survivor['id'] in shared:
                                verify_shared(survivor,retained,retained_sig)
                            with self._store.duplicate_links.before_recycling(
                                origin_type, origin_id, path, roots[owner], signature,
                                retained, survivor_root, retained_sig, require_matching_incoming=True,
                            ):
                                self._copy_path(survivor)
                                self._copy_path(copy)
                                recycle_file(target)
                                if target.exists():
                                    raise OSError('文件未移入回收站')
                            revision = self._store.db.total_changes

                    recycle_verified(path, group['size_bytes'], group['sha256'], guarded_recycle)
                except (OSError, ValueError, RuntimeError, sqlite3.Error):
                    if retained_ids is not None:
                        break
                    continue
                removed.append(copy['id'])
                self._opened_paths.pop(copy['path'], None)
                for library in (shared[copy['id']][2] if copy['id'] in shared else copy['library_ids']):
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
