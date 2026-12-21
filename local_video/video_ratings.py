# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Shared video scores and a verified, recoverable garbage library."""
from contextlib import nullcontext
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import secrets
import shutil
import stat
from threading import RLock
import time

from .archive import comparable_path
from .local_collection import file_signature
from .removal import checked_path, recycle_file, recycle_verified
from .runner import destination_for

TRASH_LIFETIME = 30 * 24 * 60 * 60
UNRATED_WEIGHT = 4
HASH_CHUNK = 1024 * 1024
RECYCLE_BATCH = 8


def weighted_order(items, score_of, rng):
    """Weighted sampling without replacement; use the shared unscored weight."""
    ranked = []
    for index, item in enumerate(items):
        score = score_of(item)
        weight = UNRATED_WEIGHT if score is None else score
        if weight > 0:
            ranked.append((-math.log(max(rng.random(), 1e-15)) / weight, index, item))
    ranked.sort()
    return [item for _, _, item in ranked]


def _file(path, root):
    path, root = Path(path), Path(root)
    if not path.is_absolute() or not path.is_relative_to(root) or path == root:
        raise ValueError('文件不在允许的目录内')
    if comparable_path(checked_path(path).resolve(strict=True)) != path or not path.is_file():
        raise ValueError('媒体文件已变化或不可用')
    return path


def _digest(path, signature):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        opened = os.fstat(stream.fileno())
        if (opened.st_dev, opened.st_ino, opened.st_size, opened.st_mtime_ns) != tuple(signature):
            raise ValueError('打开的媒体文件与登记的文件不一致')
        while block := stream.read(HASH_CHUNK):
            value.update(block)
    if file_signature(path) != tuple(signature):
        raise ValueError('媒体文件在处理时已变化')
    return value.hexdigest()


def _move(source, source_root, target, target_root, signature, digest):
    source = _file(source, source_root)
    target = checked_path(target)
    if target.parent != target_root or target.exists() or target.is_symlink():
        raise ValueError('目标位置不能覆盖现有文件')
    if file_signature(source) != tuple(signature):
        raise ValueError('媒体文件已变化')
    try:
        if os.name == 'nt':
            source.rename(target)  # Windows refuses to overwrite an existing file.
            return
        os.link(source, target)
        try:
            source.unlink()
        except OSError:
            target.unlink()
            raise
        return
    except OSError as exc:
        if exc.errno != errno.EXDEV and getattr(exc,'winerror',None) != 17:
            raise
    created = None
    try:
        with source.open('rb') as reader, target.open('xb') as writer:
            opened = os.fstat(writer.fileno())
            created = (opened.st_dev,opened.st_ino)
            shutil.copyfileobj(reader,writer,HASH_CHUNK)
            writer.flush()
            os.fsync(writer.fileno())
        if (_digest(_file(target,target_root),file_signature(target)) != digest
                or file_signature(_file(source,source_root)) != tuple(signature)):
            raise ValueError('跨盘复制校验未通过，已保留原文件')
        source.unlink()
    except Exception:
        if created is not None and source.is_file():
            try:
                if file_signature(_file(target,target_root))[:2] == created:
                    target.unlink()
            except (OSError, ValueError):
                pass
        raise


class VideoRatings:
    def __init__(self, store, libraries, *, mutation_guard=nullcontext, reserved_root=None, notify=lambda: None):
        self.store, self.libraries, self.guard, self.reserved_root = store, libraries, mutation_guard, reserved_root
        self.authorization_guard = nullcontext
        self.score_revision = 0
        self.db, self.lock, self.gate, self.notify = store.db, store.lock, RLock(), notify
        with self.lock, self.db:
            self.db.executescript("""CREATE TABLE IF NOT EXISTS video_ratings(
                    key TEXT PRIMARY KEY, score INTEGER NOT NULL CHECK(score BETWEEN 0 AND 5));
                CREATE TABLE IF NOT EXISTS video_trash_root(
                    singleton INTEGER PRIMARY KEY CHECK(singleton=1), path TEXT NOT NULL,
                    device TEXT NOT NULL, inode TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS video_trash_appearance(
                    singleton INTEGER PRIMARY KEY CHECK(singleton=1), emoji TEXT, cover TEXT);
                CREATE TABLE IF NOT EXISTS video_trash(
                    id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, library TEXT NOT NULL, source TEXT NOT NULL,
                    entry_id INTEGER, media_id INTEGER, location_id INTEGER,
                    title TEXT NOT NULL, phase TEXT NOT NULL,
                    src TEXT NOT NULL, src_root TEXT NOT NULL, dest TEXT NOT NULL, signature TEXT NOT NULL,
                    digest TEXT NOT NULL, old_score INTEGER, jobs TEXT NOT NULL,
                    trashed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
                CREATE INDEX IF NOT EXISTS video_trash_location ON video_trash(location_id);
                CREATE INDEX IF NOT EXISTS video_trash_library ON video_trash(library,source,entry_id,media_id,phase);
                CREATE INDEX IF NOT EXISTS video_trash_telegram_media ON video_trash(library,media_id,phase)
                    WHERE source='telegram';""")

    @staticmethod
    def _key(*parts):
        return json.dumps(parts,separators=(',',':'))

    def _identity(self, library, job, entry, location, content_id=None):
        root = Path(self.libraries.get(library)['path'])
        if entry is not None:
            item = self.db.execute("""SELECT e.*,m.library FROM local_entries e JOIN local_memberships m ON m.entry=e.id
                                     WHERE e.id=? AND m.library=? AND e.kind='video'""",(entry,library)).fetchone()
            if not item:
                raise ValueError('这段视频不属于当前媒体库')
            params = [library,entry]
            condition = ''
            if location is not None:
                condition = ' AND t.local_location=?'
                params.append(location)
            if content_id is not None:
                condition += ' AND mm.content_id=?'
                params.append(content_id)
            telegram = self.db.execute("""SELECT mm.id media, l.* FROM telegram_saved t
                JOIN model_variants v ON v.id=t.variant JOIN model_media mm ON mm.id=v.media_id
                JOIN model_locations ml ON ml.id=t.model_location JOIN local_locations l ON l.id=t.local_location
                WHERE t.library=? AND t.entry=? AND ml.state='completed'"""+condition+"""
                ORDER BY EXISTS(SELECT 1 FROM video_trash x WHERE x.library=t.library
                    AND x.source='telegram' AND x.media_id=mm.id AND x.phase IN ('active','expired','restoring','expiring')),
                    t.message_order,t.variant LIMIT 1""",params).fetchone()
            if content_id is not None and not telegram:
                raise ValueError('找不到该 Telegram 视频附件')
            source = 'telegram' if telegram else 'local'
            media_id = telegram['media'] if telegram else None
            location_row = telegram
            if not location_row:
                location_row = self.db.execute("""SELECT * FROM local_locations WHERE entry=?
                    AND (? IS NULL OR id=?) AND directory=0 ORDER BY owner=? DESC,managed DESC,id LIMIT 1""",
                    (entry,location,location,library)).fetchone()
            return dict(key=self._key(source,library,media_id if telegram else entry), source=source,
                        entry_id=entry,media_id=media_id,location_id=location_row['id'] if location_row else None,
                        root=root,title=item['display_title'] or item['title'], jobs=[],
                        path=Path(location_row['path']) if location_row else None,
                        registered_sig=location_row['sig'] if location_row else None,
                        owned=bool(location_row and location_row['managed'] and location_row['owner']==library))
        row = self.db.execute("SELECT * FROM jobs WHERE id=? AND output=? AND media_type='video' AND state IN ('completed','media_ignored')",
                              (job,str(root))).fetchone()
        if not row:
            raise ValueError('这段视频不属于当前媒体库')
        jobs = self.db.execute("""SELECT id,state FROM jobs WHERE output=? AND tweet_id=? AND media_id=?
            AND media_type='video' AND state IN ('completed','pending','paused','failed')""",
            (str(root),row['tweet_id'],row['media_id'])).fetchall()
        title = next((line.strip() for line in row['tweet_text'].splitlines() if line.strip()),row['author'])
        return dict(key=self._key('x',library,row['tweet_id'],row['media_id']), source='x', entry_id=None,
                    media_id=None,location_id=None,root=root,title=title or 'X 视频',
                    jobs=[list(record) for record in jobs],path=destination_for(dict(row)),
                    job_id=row['id'],size=row['bytes'],checksum=row['sha256'],owned=not row['relocation_source'])

    def describe(self, library, job, entry, location, *, content_id=None):
        with self.lock:
            identity = self._identity(library,job,entry,location,content_id)
            key = identity['key']
            score = self.db.execute('SELECT score FROM video_ratings WHERE key=?',(key,)).fetchone()
        return dict(key=key,rating=score['score'] if score else None,location_id=identity['location_id'])

    def _roots(self):
        with self.libraries.lock:
            return [Path(row['path']) for row in self.libraries.items]

    @staticmethod
    def _overlaps(first, second):
        return first.is_relative_to(second) or second.is_relative_to(first)

    def _separate(self, path):
        roots = self._roots()
        if self.reserved_root is not None:
            roots.append(Path(self.reserved_root).resolve())
        if any(self._overlaps(path,root) for root in roots):
            raise ValueError('垃圾库须使用独立目录，不能与普通媒体库或软件数据目录重叠')

    def check_library_root(self, path):
        with self.lock:
            row = self.db.execute('SELECT path FROM video_trash_root').fetchone()
        if row and self._overlaps(Path(path).resolve(),Path(row['path'])):
            raise ValueError('普通媒体库必须与垃圾库目录分开')

    def _root(self):
        with self.lock:
            row = self.db.execute('SELECT * FROM video_trash_root').fetchone()
        if not row:
            raise ValueError('请先设置垃圾库目录')
        root = Path(row['path'])
        self._separate(root)
        info = checked_path(root).stat()
        if (not stat.S_ISDIR(info.st_mode) or comparable_path(root.resolve(strict=True)) != root
                or (str(info.st_dev),str(info.st_ino)) != (row['device'],row['inode'])):
            raise ValueError('垃圾库目录已变化或不可用')
        return root

    def configure(self, path):
        path = Path(path)
        if not path.is_absolute() or path == Path(path.anchor):
            raise ValueError('请选择专用文件夹，不能选择整个磁盘')
        checked_path(path)
        root = comparable_path(path.resolve(strict=True))
        if not root.is_dir():
            raise ValueError('请选择可用的垃圾库文件夹')
        with self.guard(),self.gate:
            self._separate(root)
            with self.lock,self.db:
                current = self.db.execute('SELECT * FROM video_trash_root').fetchone()
                if current and current['path'] != str(root) and self.db.execute(
                        "SELECT 1 FROM video_trash WHERE phase!='expired' AND dest!=''").fetchone():
                    raise ValueError('请先处理现有垃圾库文件，再更换位置')
                info = root.stat()
                if current and current['path'] == str(root) and (current['device'],current['inode']) != (
                        str(info.st_dev),str(info.st_ino)):
                    raise ValueError('垃圾库目录已替换，请使用原目录')
                if not current or current['path'] != str(root):
                    if next(root.iterdir(),None) is not None:
                        raise ValueError('请选择空文件夹作为垃圾库')
                self.db.execute('INSERT OR REPLACE INTO video_trash_root VALUES (1,?,?,?)',
                                (str(root),str(info.st_dev),str(info.st_ino)))
            return self.status()

    def set_appearance(self, *, emoji=None, cover=None, change_cover=False):
        with self.lock, self.db:
            self.db.execute("INSERT OR IGNORE INTO video_trash_appearance(singleton) VALUES (1)")
            if emoji is not None:
                self.db.execute("UPDATE video_trash_appearance SET emoji=? WHERE singleton=1", (emoji,))
            if change_cover:
                self.db.execute("UPDATE video_trash_appearance SET cover=? WHERE singleton=1", (json.dumps(cover) if cover else None,))
        return self.status()

    def appearance(self):
        with self.lock:
            row = self.db.execute("SELECT emoji,cover FROM video_trash_appearance WHERE singleton=1").fetchone()
            return (dict(emoji=row['emoji'], cover=json.loads(row['cover']) if row['cover'] else None)
                    if row else dict(emoji=None,cover=None))

    def status(self):
        with self.lock:
            root = self.db.execute('SELECT path FROM video_trash_root').fetchone()
            rows = self.db.execute("""SELECT id,title,library AS library_id,trashed_at,expires_at,src,dest,entry_id,
                source,dest=''
                AS shared FROM video_trash WHERE phase='active' ORDER BY trashed_at DESC,id DESC""").fetchall()
            skipped = set()
            if any(r['source']=='local' for r in rows):
                skipped = {tuple(r) for r in self.db.execute('SELECT library,entry FROM local_scan_exclusions')}
        items = []
        for row in rows:
            item = {k:row[k] for k in ('id','title','library_id','trashed_at','expires_at')}
            item['shared'] = bool(row['shared'])
            item['excluded'] = row['source']=='local' and (row['library_id'],row['entry_id']) in skipped
            if row['dest']:
                if not Path(row['dest']).is_file():
                    item['warning'] = '垃圾库离线或文件不可用，请核对磁盘后刷新'
                elif Path(row['src']).exists():
                    item['warning'] = '恢复位置已被占用，请先移开冲突文件'
                elif row['expires_at'] <= time.time():
                    item['warning'] = '已到期，等待系统回收站处理或重试'
            items.append(item)
        return dict(configured=root is not None,path=root['path'] if root else '',items=items, **self.appearance())

    def thumbnail_source(self, identifier):
        """Resolve an active trash record only; never accept a path from the caller."""
        with self.lock:
            row = self.db.execute("SELECT * FROM video_trash WHERE id=? AND phase='active'",
                                  (identifier,)).fetchone()
        if not row:
            return None
        if row['dest']:
            root = self._root()
            path = Path(row['dest'])
            if path.parent != root or path.stem != identifier:
                return None
        elif row['src']:
            path = Path(row['src'])
            root = Path(self.libraries.get(row['library'])['path'])
            if str(root) != row['src_root']:
                return None
        else:
            return None
        path = _file(path, root)
        return path, file_signature(path)

    def _write_score(self,key,score):
        self.db.execute('INSERT OR REPLACE INTO video_ratings VALUES (?,?)',(key,score))
        self.score_revision += 1

    def set_score(self, library, job, entry, location, score, *, content_id=None, authorize=None):
        if type(score) is not int or not 0 <= score <= 5:
            raise ValueError('请选择 0 到 5 分')
        if score:
            with self.authorization_guard(),self.gate,self.lock,self.db:
                if authorize is not None and not authorize():
                    raise PermissionError('当前账号不能评分')
                identity = self._identity(library,job,entry,location,content_id)
                key = identity['key']
                if self.db.execute('SELECT 1 FROM video_trash WHERE key=?',(key,)).fetchone():
                    raise ValueError('请从垃圾库恢复后再改分')
                self._write_score(key,score)
            return dict(key=key,rating=score)
        with self.guard(), self.gate:
            if authorize is not None and not authorize():
                raise PermissionError('当前账号不能移入垃圾库')
            root = self._root()
            with self.lock:
                identity = self._identity(library,job,entry,location,content_id)
                key = identity['key']
                saved = self.db.execute('SELECT id,phase FROM video_trash WHERE key=?',(key,)).fetchone()
                if saved:
                    if authorize is not None:
                        raise ValueError('视频已被其他操作移入垃圾库')
                    if saved['phase'] in ('moving','restoring'):
                        raise ValueError('垃圾库操作尚未完成，请稍后重试')
                    return dict(key=key,rating=0,trash_id=saved['id'])
                old = self.db.execute('SELECT score FROM video_ratings WHERE key=?',(key,)).fetchone()
            identifier = secrets.token_hex(16)
            path = identity['path']
            dest = None
            stamp, digest = (), ''
            if path and identity['owned'] and path.exists() and self._exclusive(identity, path, library):
                path = _file(path, identity['root'])
                stamp = file_signature(path)
                if identity['source'] == 'x':
                    if identity['size'] and identity['size'] != stamp[2]:
                        raise ValueError('视频大小与下载记录不一致，已保留文件')
                elif json.dumps(stamp) != identity['registered_sig']:
                    raise ValueError('视频与登记的文件不一致，已保留文件')
                digest = _digest(path,stamp)
                if identity.get('checksum') and digest != identity['checksum']:
                    raise ValueError('视频校验与下载记录不一致，已保留文件')
                dest = root / (identifier + path.suffix.lower())
            # A large file can take long enough to hash for the LAN session to expire.
            if authorize is not None and not authorize():
                raise PermissionError('当前账号不能移入垃圾库')
            now = int(time.time())
            with self.lock,self.db:
                self.db.execute("""INSERT INTO video_trash VALUES
                    (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (identifier,key,library,identity['source'],identity['entry_id'],identity['media_id'],
                     identity['location_id'],identity['title'][:200],'moving',str(path or ''),str(identity['root']),
                     str(dest or ''),json.dumps(stamp),digest,old['score'] if old else None,
                     json.dumps(identity['jobs']),now,now+TRASH_LIFETIME))
            try:
                if dest:
                    _move(path,identity['root'],dest,root,stamp,digest)
                with self.lock,self.db:
                    self._activate(identifier,key,identity['jobs'])
            except (OSError, ValueError):
                if not dest or path.is_file():
                    with self.lock,self.db:
                        self.db.execute("DELETE FROM video_trash WHERE id=? AND phase='moving'",(identifier,))
                raise ValueError('无法移入垃圾库，请检查文件是否被占用或目录是否可写') from None
            self.libraries.invalidate_capacity(library)
            self.notify()
            return dict(key=key,rating=0,trash_id=identifier)

    def _exclusive(self, identity, path, library):
        from .services.duplicates import _inventory
        with self.libraries.lock:
            libraries = list(self.libraries.items)
        path = comparable_path(path)
        matches = [item for item in _inventory(self.store,libraries,check_paths={path}) if item.path==path]
        if len(matches) != 1:
            return False
        item = matches[0]
        origin_id = identity['job_id'] if identity['source'] == 'x' else identity['location_id']
        if (item.reason or item.external or item.protected or item.library_id != library
                or item.platform != identity['source'] or item.origin_id != origin_id
                or path.stat().st_nlink != 1):
            return False
        # SQLite text equality misses case variants and Windows extended path prefixes.
        with self.lock:
            links = self.db.execute('SELECT source_path,target_path FROM duplicate_links')
            return not any(comparable_path(name) == path for link in links for name in link)

    def _activate(self,identifier,key,jobs):
        self.db.execute("UPDATE video_trash SET phase='active' WHERE id=?",(identifier,))
        self.db.executemany("UPDATE jobs SET state='media_ignored',force_download=0 WHERE id=?",
                            ((record[0],) for record in jobs))
        self._write_score(key,0)

    def restore(self,identifier, *, authorize=None, relink=False):
        with self.guard(), self.gate:
            if authorize is not None and not authorize():
                raise PermissionError('恢复权限已变化')
            with self.lock:
                row = self.db.execute("SELECT * FROM video_trash WHERE id=? AND phase='active'",(identifier,)).fetchone()
            if not row:
                raise ValueError('找不到可恢复的文件')
            if relink:
                if authorize or row['source']!='local' or not row['entry_id']:
                    raise ValueError('此记录无法重新关联')
                self.libraries.get(row['library'])
            if row['dest']:
                trash = self._root()
                origin_root = Path(self.libraries.get(row['library'])['path'])
                source, target = Path(row['dest']),Path(row['src'])
                if target.parent == origin_root:
                    checked_path(origin_root)
                else:
                    checked_path(target.parent).resolve(strict=True)
                if str(origin_root)!=row['src_root'] or not target.is_relative_to(origin_root) or target.exists():
                    raise ValueError('原位置已变化或被占用，未覆盖任何文件')
                stamp = file_signature(_file(source,trash))
                if _digest(source,stamp) != row['digest']:
                    raise ValueError('垃圾库文件已变化，无法恢复')
                if authorize is not None and not authorize():
                    raise PermissionError('恢复权限已变化')
                with self.lock,self.db:
                    self.db.execute("UPDATE video_trash SET phase='restoring' WHERE id=?",(identifier,))
                try:
                    _move(source,trash,target,target.parent,stamp,row['digest'])
                except (OSError,ValueError):
                    if source.is_file():
                        with self.lock,self.db:
                            self.db.execute("UPDATE video_trash SET phase='active' WHERE id=?",(identifier,))
                    raise
            self._finish_restore(row,relink=relink)
            return self.status()

    def _finish_restore(self,row,*,relink=False):
        with self.lock,self.db:
            if relink:
                key = row['library'],row['entry_id']
                if self.db.execute('DELETE FROM local_scan_exclusions WHERE library=? AND entry=?',key).rowcount:
                    self.db.execute('INSERT OR IGNORE INTO local_memberships VALUES(?,?)',key)
            if row['dest'] and row['location_id']:
                self.db.execute('UPDATE local_locations SET sig=? WHERE id=? AND path=?',
                                (json.dumps(file_signature(Path(row['src']))),row['location_id'],row['src']))
            self.db.executemany("UPDATE jobs SET state=? WHERE id=? AND state='media_ignored'",
                                ((state,job) for job,state in json.loads(row['jobs'])))
            self.db.execute('DELETE FROM video_trash WHERE id=?',(row['id'],))
            if row['old_score'] is None:
                self.db.execute('DELETE FROM video_ratings WHERE key=?',(row['key'],))
                self.score_revision += 1
            else:
                self._write_score(row['key'],row['old_score'])
        self.libraries.invalidate_capacity(row['library'])
        self.notify()

    def cleanup(self, now=None):
        now = int(time.time()) if now is None else now
        with self.gate:
            with self.lock:
                rows = self.db.execute("""SELECT * FROM video_trash WHERE phase IN ('moving','restoring','expiring') OR
                    (phase='active' AND expires_at<=?) ORDER BY phase,trashed_at LIMIT ?""",(now,RECYCLE_BATCH)).fetchall()
            if not rows:
                return
            try:
                root = self._root()
            except (ValueError,OSError):
                return
            for row in rows:
                try:
                    if row['phase']=='moving':
                        if row['dest']:
                            original = Path(row['src'])
                            if original.exists() and not Path(row['dest']).exists():
                                # Interrupted after journaling but before moving. Only roll
                                # back a pending operation while the original is intact.
                                original = _file(original, Path(row['src_root']))
                                if json.dumps(file_signature(original)) == row['signature']:
                                    with self.lock,self.db:
                                        self.db.execute("DELETE FROM video_trash WHERE id=? AND phase='moving'",(row['id'],))
                                continue
                            dest = _file(Path(row['dest']),root)
                            if original.exists() or _digest(dest,file_signature(dest))!=row['digest']:
                                continue
                        with self.lock,self.db:
                            self._activate(row['id'],row['key'],json.loads(row['jobs']))
                        self.notify()
                        continue
                    if row['phase']=='restoring':
                        dest, original = Path(row['dest']), Path(row['src'])
                        if dest.is_file():
                            # A competing file or an interrupted copy may occupy the
                            # original path. Keep both and let the user retry safely.
                            with self.lock,self.db:
                                self.db.execute("UPDATE video_trash SET phase='active' WHERE id=?",(row['id'],))
                        elif not dest.exists() and original.is_file():
                            original = _file(original,Path(row['src_root']))
                            if _digest(original,file_signature(original)) == row['digest']:
                                self._finish_restore(row)
                        continue
                    if row['dest']:
                        dest = Path(row['dest'])
                        if row['phase']=='active' or dest.exists():
                            dest = _file(dest,root)
                            with self.lock,self.db:
                                self.db.execute("UPDATE video_trash SET phase='expiring' WHERE id=?",(row['id'],))
                            try:
                                recycle_verified(dest,dest.stat().st_size,row['digest'],recycle_file)
                            except (OSError,ValueError):
                                if dest.is_file():
                                    with self.lock,self.db:
                                        self.db.execute("UPDATE video_trash SET phase='active' WHERE id=?",(row['id'],))
                                continue
                    with self.lock,self.db:
                        self.db.execute("UPDATE video_trash SET phase='expired' WHERE id=?",(row['id'],))
                    self.notify()
                except (OSError,ValueError):
                    continue
