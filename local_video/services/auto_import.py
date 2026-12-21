# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Opt-in, reference-only intake on the existing reconciliation worker."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import time
from uuid import uuid4

from ..images import is_alias, read_image
from ..local_collection import file_signature, path_key
from ..local_import_files import fingerprint, scan, selected_path, IMAGE_EXTENSIONS, VIDEO_EXTENSIONS
from ..playback_io import yield_to_playback
from ..sort_index import duration_seconds
from ..transfer import Paused

STABLE_SECONDS = 10
RETRY_SECONDS = 60
BATCH = 8
SKIP = {'system volume information','__macosx','x2lt本地'}
SUPPORTED = IMAGE_EXTENSIONS | VIDEO_EXTENSIONS


@contextmanager
def read_guard(path):
    """Deny concurrent writes and replacement while probing and committing on Windows."""
    if os.name!='nt':
        yield
        return
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL('kernel32',use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = (wintypes.LPCWSTR,wintypes.DWORD,wintypes.DWORD,wintypes.LPVOID,
                       wintypes.DWORD,wintypes.DWORD,wintypes.HANDLE)
    create.restype = wintypes.HANDLE
    handle = create(str(path),0x80000000,1,None,3,0,None)  # GENERIC_READ, SHARE_READ, OPEN_EXISTING
    if handle==wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        yield
    finally:
        kernel.CloseHandle(wintypes.HANDLE(handle))


class AutoImport:
    def __init__(self,sync):
        self.sync,self.app,self.c = sync,sync.service,sync.collection
        self.queue,self.reports = {},{}
        with self.c.lock:
            self.c.db.executescript("""
                CREATE TABLE IF NOT EXISTS file_auto_config(
                    library TEXT PRIMARY KEY, token TEXT, root TEXT, folder TEXT, stamp TEXT,
                    ready INTEGER, paused INTEGER, share INTEGER);
                CREATE TABLE IF NOT EXISTS file_auto_seen(
                    library TEXT, path_key TEXT, sig TEXT, PRIMARY KEY(library,path_key));
            """)

    def watched(self):
        return [Path(row['folder']) for row in self.c.rows(
            'SELECT folder,root FROM file_auto_config WHERE paused=0')
            if Path(row['root'])==Path(Path(row['root']).anchor)]

    def config(self,lib):
        return self.c.one('SELECT * FROM file_auto_config WHERE library=?',(lib,))

    def shared(self,lib):
        share = self.app._lan_share
        _,saved = share._profile()
        return bool(share.server and lib in share.server.selected or saved and lib in saved.libraries)

    def status(self,lib):
        cfg = self.config(lib)
        result = dict(enabled=bool(cfg),shared=self.shared(lib))
        if cfg:
            folder = Path(cfg['folder']).relative_to(cfg['root'])
            result.update(folder=str(folder) if folder.parts else '整个媒体库',paused=bool(cfg['paused']),
                          ready=bool(cfg['ready']),share=bool(cfg['share']))
            result.update(self.reports.get(cfg['token'],{}))
        return result

    def configure(self,p):
        lib = self.app._libraries.get(p['library_id'])['id']
        action = p['action']
        cfg = self.config(lib)
        if action=='enable' and not cfg:
            root = self.app._file_batches.root(lib)
            folder = self.app._native.choose_folder() if p.get('subfolder') else root
            if not folder:
                return False
            folder = selected_path(folder)
            if (not folder.is_dir() or folder==Path(folder.anchor) or
                    folder!=root and root not in folder.parents or self.hidden(folder,root)):
                raise ValueError('请选择当前库内的普通目录，盘符根目录必须指定子目录')
            self.app._file_batches.approved(folder,lib)
            if self.app._libraries.get(lib).get('scan_mode','media')!='media':
                raise ValueError('漫画库请使用手动扫描预览')
            with self.c.lock,self.c.db:
                self.c.db.execute('INSERT INTO file_auto_config VALUES(?,?,?,?,?,0,0,0)',
                    (lib,uuid4().hex,str(root),str(folder),self.stamp(root,folder)))
        elif cfg and action in ('disable','pause','resume','sharing'):
            with self.c.lock,self.c.db:
                if action=='disable':
                    self.c.db.execute('DELETE FROM file_auto_seen WHERE library=?',(lib,))
                    self.c.db.execute('DELETE FROM file_auto_config WHERE library=?',(lib,))
                elif action=='sharing':
                    self.c.db.execute('UPDATE file_auto_config SET share=? WHERE library=?',(p['share'],lib))
                else:
                    self.c.db.execute('UPDATE file_auto_config SET paused=? WHERE library=?',(action=='pause',lib))
        else:
            raise ValueError('设置已变化，请刷新后重试')
        return self.sync.notify()

    @staticmethod
    def stamp(root,folder):
        return json.dumps([file_signature(root)[:2],file_signature(folder)[:2]])

    @staticmethod
    def hidden(path,root):
        return any(part.startswith(('.','$')) or part.casefold() in SKIP for part in path.relative_to(root).parts)

    def validate(self,cfg):
        lib = cfg['library']
        root = self.app._file_batches.root(lib)
        folder = Path(cfg['folder'])
        if (root!=Path(cfg['root']) or selected_path(folder)!=folder or not folder.is_dir()
                or self.stamp(root,folder)!=cfg['stamp']
                or self.app._libraries.get(lib).get('scan_mode','media')!='media'):
            raise ValueError('监控范围已变化')
        self.app._file_batches.approved(folder,lib)
        return root,folder

    def tick(self,changes,full,now=None):
        now = time.monotonic() if now is None else now
        configs = self.c.rows('SELECT * FROM file_auto_config')
        tokens = {cfg['token'] for cfg in configs}
        for token in self.queue.keys()-tokens:
            self.queue.pop(token)
            self.reports.pop(token,None)
        for cfg in configs:
            token = cfg['token']
            queue = self.queue.setdefault(token,{})
            report = dict(self.reports.get(token,{}),warning='')
            try:
                if cfg['paused']:
                    queue.clear()
                else:
                    self.process(cfg,queue,report,changes,full,now)
            except Paused:
                raise
            except (OSError,ValueError,RuntimeError):
                queue.clear()
                report['warning'] = '目录不可用或身份变化，已暂停，请核对监控范围'
            report['pending'] = len(queue)
            self.reports[token] = report

    def discover(self,root,folder,changes,full):
        from .file_sync import walk
        if full or any(p in folder.parents or p==folder for p in changes):
            yield from walk(folder,self.sync.stop,strict=True)
            return
        for path in changes:
            if folder not in path.parents or self.hidden(path,root):
                continue
            if path.is_dir():
                yield from walk(path,self.sync.stop,strict=True)
            else:
                yield path

    def process(self,cfg,queue,report,changes,full,now):
        lib = cfg['library']
        root,folder = self.validate(cfg)
        baseline = not cfg['ready']
        existing = []
        if full:
            # Avoid a SQL round trip per existing path during startup reconciliation.
            seen_keys = {r['path_key'] for r in self.c.rows(
                'SELECT path_key FROM file_auto_seen WHERE library=?',(lib,))}
        for path in self.discover(root,folder,changes,full or baseline):
            if self.sync.stop.is_set():
                raise Paused()
            if path.suffix[1:].lower() not in SUPPORTED or self.hidden(path,root) or is_alias(path):
                continue
            if not path.is_file() or selected_path(path)!=path:
                continue
            sig = file_signature(path)
            key = path_key(path)
            if baseline:
                existing.append((lib,key,json.dumps(sig)))
                continue
            seen = key in seen_keys if full else self.c.one(
                'SELECT 1 FROM file_auto_seen WHERE library=? AND path_key=?',(lib,key))
            if seen or self.c.one('SELECT 1 FROM local_locations WHERE path_key=?',(key,)):
                queue.pop(path,None)
                continue
            if path not in queue or queue[path][0]!=sig:
                queue[path] = (sig,now+STABLE_SECONDS)
                with self.sync.lock:
                    self.sync.pending.setdefault(path,(lib,sig,time.monotonic()))
        if baseline:
            if self.sync.stop.is_set():
                raise Paused()
            with self.app._lock:
                if cfg!=self.config(lib):
                    return
                self.validate(cfg)
                with self.c.lock,self.c.db:
                    self.c.db.executemany('INSERT OR REPLACE INTO file_auto_seen VALUES(?,?,?)',existing)
                    self.c.db.execute('UPDATE file_auto_config SET ready=1 WHERE library=?',(lib,))
            return
        if not queue:
            return
        if not cfg['share'] and self.shared(lib):
            report['warning'] = '此库有共享配置，新增文件待手动确认'
            return
        if self.busy():
            report['warning'] = '其他任务结束后继续'
            return
        completed = 0
        protected = None
        for path,(sig,due) in list(queue.items()):
            if self.sync.stop.is_set():
                raise Paused()
            if completed>=BATCH:
                break
            try:
                current = file_signature(path)
                if current!=sig:
                    queue[path] = (current,now+STABLE_SECONDS)
                    continue
                if now<due:
                    continue
                completed += 1
                if protected is None:
                    protected = self.app._local.protected_downloads(root)
                result = self.register(cfg,path,sig,protected)
                if not result:
                    return
                queue.pop(path)
            except FileNotFoundError:
                queue.pop(path)
                continue
            except Paused:
                raise
            except (ValueError,OSError,RuntimeError):
                queue[path] = (sig,now+RETRY_SECONDS)
                result = 'failed'
            report[result] = report.get(result,0)+1

    def busy(self):
        try:
            self.app._tasks.require_maintenance()
        except ValueError:
            return True
        return self.app._file_batches.state.get('stage') in ('scanning','ready','applying','undoing')

    def classify(self,lib,root,path,item,digest,protected):
        paths,hashes = protected
        if (path in paths or digest in hashes or self.app._file_batches.claimed(path)
                or self.c.one('SELECT 1 FROM video_trash WHERE digest=?',(digest,))
                or self.c.one('SELECT 1 FROM jobs WHERE sha256=?',(digest,))
                or self.c.one('SELECT 1 FROM model_locations WHERE local_path=? OR sha256=?',(str(path),digest))):
            return 'review'
        old = self.c.by_digest(item['kind'],digest)
        if old:
            if self.c.excluded(lib,old['id']) or not self.c.one(
                    'SELECT 1 FROM local_memberships WHERE library=? AND entry=?',(lib,old['id'])):
                return 'review'
            return 'duplicate' if any(self.c.readable_location(row)
                for row in self.c.location_rows(old['id'])) else 'review'
        for folder in path.parents:
            if folder==root:
                break
            if self.c.one('SELECT 1 FROM local_locations WHERE path_key=? AND directory=1',(path_key(folder),)):
                return 'review'

    def register(self,cfg,path,sig,protected):
        lib = cfg['library']
        if selected_path(path)!=path:
            raise ValueError('文件已变化')
        yield_to_playback(path)
        with read_guard(path):
            item = next(scan([path],'media',cancel=self.sync.stop),None)
            if not item or file_signature(path)!=sig:
                raise ValueError('文件未稳定')
            def cancelled():
                yield_to_playback(path)
                return self.sync.stop.is_set()
            digest = fingerprint(path,item['kind'],[],cancelled)
            root = Path(cfg['root'])
            # Avoid decoding known protected copies. Recheck all exclusions before saving.
            reason = self.classify(lib,root,path,item,digest,protected)
            if not reason:
                if item['kind']=='image':
                    expected = 'jpg' if item['extension']=='jpeg' else item['extension']
                    read_image(path,expected=expected,size=(1,1)).close()
                elif not duration_seconds(path):
                    raise ValueError('无法确认视频结构')
            with self.app._lock:
                if (self.sync.stop.is_set() or self.config(lib)!=cfg or self.busy()
                        or not cfg['share'] and self.shared(lib)):
                    return
                self.validate(cfg)
                if selected_path(path)!=path or file_signature(path)!=sig:
                    raise ValueError('文件已变化')
                with self.c.lock:
                    reason = reason or self.classify(lib,root,path,item,digest,protected)
                    if not reason:
                        self.c.add(item,digest,path,root,lib,True,True)
                    with self.c.db:
                        self.c.db.execute('INSERT OR REPLACE INTO file_auto_seen VALUES(?,?,?)',
                                          (lib,path_key(path),json.dumps(sig)))
            if not reason:
                self.sync.notify(path)
                self.app._local.notify()
            return reason or 'imported'
