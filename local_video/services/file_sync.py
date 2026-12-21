# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Reconcile file notifications against registered locations; never move or erase user files."""
from collections import Counter, defaultdict
import itertools
import json
import logging
import os
from pathlib import Path
import threading
import time

from .auto_import import AutoImport
from .directory_watch import DirectoryWatch
from ..archive import original_path
from ..images import is_alias
from ..local_collection import file_signature, path_key
from ..local_import_files import (fingerprint, selected_path, IMAGE_EXTENSIONS,
                                  VIDEO_EXTENSIONS, COMIC_EXTENSIONS)
from ..playback_io import yield_to_playback
from ..transfer import Paused

DEBOUNCE_SECONDS = .5
ROOT_CHECK_SECONDS = 2
RECONCILE_SECONDS = 30 * 60
IDLE_FALLBACK_SECONDS = 60
STABLE_SECONDS = 3
MAX_EVENTS = 4096
MAX_WATCHES = 64
STATUS_LIMIT = 200
EXTENSIONS = IMAGE_EXTENSIONS | VIDEO_EXTENSIONS | COMIC_EXTENSIONS
LOG = logging.getLogger(__name__)


def identity(path):
    try:
        if selected_path(path) == path and path.is_dir():
            return file_signature(path)[:2]
    except (OSError,ValueError,RuntimeError):
        pass
    return None


def walk(root,stop,*,strict=False):
    def on_error(error):
        if strict:
            raise error
    if root == Path(root.anchor) or not identity(root):
        return
    for folder,dirs,files in os.walk(root,onerror=on_error):
        if stop.is_set():
            return
        dirs[:] = [d for d in dirs if not d.startswith(('.', '$'))
                   and d.casefold() != 'system volume information' and not is_alias(Path(folder)/d)]
        for name in dirs+files:
            if stop.is_set():
                return
            yield Path(folder)/name


class FileSync:
    def __init__(self, service):
        self.service = service
        self.local, self.store = service._local,service._store
        self.collection = self.local.collection
        self.stop, self.wake = threading.Event(),threading.Event()
        self.worker = threading.Thread(target=self.run,name='library-sync',daemon=True)
        self.lock = threading.Lock()
        self.watchers, self.volumes = {},{}
        self.changes, self.full = set(),True
        self.pending, self.issues = {},{}
        self.external = set()
        self.retry = set()
        self._fallback_check = 0
        self.last_scan = 0
        self.store.files_revision = 0
        self.store.offline_libraries = set()
        self.store.unavailable_media = frozenset()
        with self.store.lock,self.store.db:
            self.store.db.executescript("""
                CREATE TABLE IF NOT EXISTS file_roots(
                    library TEXT PRIMARY KEY, path TEXT, identity TEXT);
                CREATE TABLE IF NOT EXISTS verified_downloads(
                    job INTEGER PRIMARY KEY, path TEXT, signature TEXT, digest TEXT);
            """)

        self.auto = AutoImport(self)

    def notify(self,path=None):
        with self.lock:
            if path is None or len(self.changes)>=MAX_EVENTS:
                self.full = True
            else:
                self.changes.add(Path(path))
        self.wake.set()
        return True

    def close(self):
        self.stop.set()
        self.wake.set()
        if self.worker.is_alive():
            self.worker.join(timeout=ROOT_CHECK_SECONDS)
        return not self.worker.is_alive()

    def status(self,p=None):
        p = p or {}
        lib = p.get('library_id')
        state = p.get('state')
        roots = self._libraries()
        with self.lock:
            rows = list(self.issues.values())
            rows.extend(dict(state='new',label=str(path.relative_to(roots[key])),library=key)
                        for path,(key,_,when) in self.pending.items()
                        if key in roots and roots[key] in path.parents
                        if time.monotonic()-when >= STABLE_SECONDS)
        if lib:
            rows = [row for row in rows if row.get('library')==lib]
        counts = Counter(row['state'] for row in rows)
        if state:
            rows = [row for row in rows if row['state']==state]
        rows.sort(key=lambda r:(r.get('library') or '',r['state'],r['label'],r.get('location',0)))
        limit = min(STATUS_LIMIT,max(1,p.get('limit',STATUS_LIMIT)))
        offset = min(max(0,p.get('offset',0)), max(0,len(rows)-1)//limit*limit)
        trash = self.collection.one("""SELECT COUNT(*) n FROM video_trash WHERE phase!='expired'
            AND (?='' OR library=?)""",(lib or '',lib or ''))['n']
        result = dict(items=rows[offset:offset+limit],total=len(rows),offset=offset,counts=counts,
                      revision=self.store.files_revision,trash=trash)
        if lib:
            result['auto'] = self.auto.status(lib)
        if p.get('select') and lib:
            result['selection'] = [row['location'] for row in rows if row.get('selectable')]
        return result

    def local_issue(self,row,state):
        entry = row['entry']
        links = self.collection.rows("SELECT library FROM local_memberships WHERE entry=?",(entry,))
        library = row['owner'] or (links[0]['library'] if len(links)==1 else None)
        path,root = Path(row['path']),Path(row['root'])
        telegram = self.collection.one('SELECT 1 FROM telegram_saved WHERE entry=?',(entry,))
        source = 'Telegram' if telegram else '库内' if row['managed'] else '外部引用'
        reason = ''
        if state!='missing':
            reason = '请单独核实' if state=='changed' else '等待核对'
        elif telegram:
            reason = '归档附件不能批量修改'
        elif len(links)!=1 or links[0]['library']!=library or len(self.collection.location_rows(entry))!=1:
            reason = '存在其他位置或库关联'
        elif self.collection.one('SELECT 1 FROM duplicate_links WHERE source_path=? OR target_path=?',
                                 (str(path),str(path))):
            reason = '去重关联受保护'
        return dict(state=state,label=str(path.relative_to(root)) if root in path.parents else path.name,
                    library=library,entry=entry,location=row['id'],source=source,reason=reason,
                    selectable=not reason,removable=bool(not reason and row['scanned'] and row['owner']))

    def forget(self,p):
        self.service._tasks.require_maintenance()
        library = self.service._libraries.get(p['library_id'])
        entry,location = p['id'],p['location_id']
        with self.lock:
            issue = self.issues.get(('local',location))
        if not issue or not issue.get('removable') or issue['entry']!=entry or issue['library']!=library['id']:
            raise ValueError('文件状态已变化，请重新检查')
        batches = self.service._file_batches
        root = batches.root(library['id'])
        with self.store.lock:
            row = batches.missing(library['id'],location)
            if row['entry']!=entry:
                raise ValueError('请重新核对文件位置')
            batches.cleanup_details(library['id'],row,root)
            self.collection.exclude(library['id'],entry)
        return self.notify()

    def _libraries(self):
        with self.service._libraries.lock:
            return {lib['id']:Path(lib['path']) for lib in self.service._libraries.items}

    def _subscribe(self,roots):
        requested = {p:True for p in roots.values() if p != Path(p.anchor)}
        for folder in self.auto.watched():
            if any(root==Path(root.anchor) and root in folder.parents for root in roots.values()):
                requested[folder] = True
        for folder in self.external:
            if len(requested)>=MAX_WATCHES:
                break
            if folder not in requested and folder != Path(folder.anchor) and not any(r in folder.parents for r in roots.values()):
                requested.setdefault(folder,False)
        for path,watcher in list(self.watchers.items()):
            if path not in requested or not watcher.is_alive() or watcher.recursive!=requested[path]:
                watcher.close()
                self.watchers.pop(path)
        if os.name == 'nt':
            for path,recursive in requested.items():
                if path not in self.watchers and identity(path):
                    self.watchers[path] = DirectoryWatch(path,recursive,self.notify)
                    self.watchers[path].start()

    def run(self):
        next_roots = 0
        try:
            while not self.stop.is_set():
                self.wake.wait(max(0,next_roots-time.monotonic()))
                self.wake.clear()
                if self.stop.wait(DEBOUNCE_SECONDS):
                    break
                try:
                    now = time.monotonic()
                    if now>=next_roots:
                        next_roots = now+ROOT_CHECK_SECONDS
                        roots = self._libraries()
                        volumes = {lib:(root,identity(root)) for lib,root in roots.items()}
                        self._subscribe(roots)
                        fallback = any(not w.is_alive() for w in self.watchers.values()) or len(self.external)>MAX_WATCHES
                        if (volumes!=self.volumes or now-self.last_scan>=RECONCILE_SECONDS
                                or fallback and now>=self._fallback_check):
                            self._fallback_check = now+IDLE_FALLBACK_SECONDS
                            self.volumes = volumes
                            self.full = True
                    with self.lock:
                        full, changes = self.full,self.changes
                        self.full,self.changes = False,set()
                    if full or changes or self.retry:
                        self.check(None if full else changes | self.retry)
                    self.auto.tick(changes,full)
                except Paused:
                    break
                except Exception:
                    LOG.exception('Library reconciliation failed')
                    self.full = True
                    self.stop.wait(ROOT_CHECK_SECONDS)
        finally:
            for watcher in self.watchers.values():
                watcher.close()

    def _online(self,roots,issues):
        online = {}
        for lib,root in roots.items():
            token = identity(root)
            if token:
                stored = self.collection.one('SELECT * FROM file_roots WHERE library=?',(lib,))
                if stored and stored['path']==str(root) and stored['identity']!=json.dumps(token):
                    issues[lib] = dict(state='root_changed',label=root.name,library=lib)
                    continue
                if not stored or stored['path']!=str(root):
                    with self.store.lock,self.store.db:
                        self.store.db.execute('INSERT OR REPLACE INTO file_roots VALUES(?,?,?)',
                                              (lib,str(root),json.dumps(token)))
                online[lib] = root
            else:
                issues[lib] = dict(state='offline',label=root.name or root.drive,library=lib)
        return online

    def _targets(self,paths,roots,full):
        found = defaultdict(list)
        for path in paths:
            if self.stop.is_set():
                raise Paused()
            if not any(r in path.parents for r in roots.values()):
                continue
            try:
                if not path.exists() or is_alias(path):
                    continue
                items = walk(path,self.stop) if not full and path.is_dir() else ()
                for p in itertools.chain((path,),items) if not full else (path,):
                    if not is_alias(p):
                        found[file_signature(p)[:2]].append(p)
            except (ValueError,OSError):
                continue
        return found

    def _relink(self,row,target,signature):
        old = Path(row['path'])
        with self.service._lock:
            self.service._tasks.require_maintenance()
            if self.stop.is_set() or (target != old and old.exists()):
                return False
            if row['owner'] and Path(self.service._libraries.get(row['owner'])['path'])!=Path(row['root']):
                return False
            if selected_path(target)!=target or file_signature(target)!=signature:
                return False
            with self.store.lock,self.store.db:
                live = self.collection.one('SELECT * FROM local_locations WHERE id=?',(row['id'],))
                if not live or self.collection.trash_protected(row['id']) or any(live[k]!=row[k] for k in live):
                    return False
                if self.collection.one('SELECT 1 FROM local_locations WHERE path_key=? AND id<>?',
                                       (path_key(target),row['id'])):
                    return False
                if self.collection.one("SELECT 1 FROM jobs WHERE local_path=? OR relocation_source=?",
                                       (str(target),str(target))):
                    return False
                self.collection.put_location(row['entry'],target,Path(row['root']),row['owner'],
                                             row['id'],bool(row['scanned']))
                self.store.db.execute("""UPDATE model_locations SET local_path=? WHERE id IN
                    (SELECT model_location FROM telegram_saved WHERE local_location=?)""",
                                      (str(target),row['id']))
                return True

    def _local_state(self,row,targets,changed):
        path, root = Path(row['path']),Path(row['root'])
        if row['path_key']!=path_key(path):
            return 'changed'
        try:
            previous = tuple(json.loads(row['sig']))
            present = path.exists()
            if present and not row['directory'] and self.collection.state(row)=='available' and not changed:
                return None
            if not present and self.collection.readable_location(row):
                return None
            candidates = [p for p in targets.get(previous[:2],()) if root in p.parents and p!=path]
            if not present and (len(candidates)!=1 or (not row['managed'] and
                    not any(root in path.parents and root in candidates[0].parents for root in self._libraries().values()))):
                return 'missing'
            target = path if present else candidates[0]
            if (target != root and root not in target.parents or is_alias(target) or selected_path(target)!=target
                    or target.is_dir()!=bool(row['directory'])
                    or not row['directory'] and target.suffix.casefold()!=path.suffix.casefold()):
                return 'changed'
            sig = file_signature(target)
            pages = json.loads(row['pages']) if row['directory'] else []
            if row['directory'] and present and sig==previous and not changed:
                if all((path/p['id']).stat().st_size==p['size'] for p in pages):
                    return None
            if not row['directory'] and sig[2]!=row['bytes']:
                return 'changed'
            yield_to_playback(target)
            if fingerprint(target,row['kind'],pages,self.stop)!=row['digest']:
                return 'changed'
            if present and sig==previous:
                return None
            try:
                if self._relink(row,target,sig):
                    return None
            except ValueError:
                self.retry.update((target,path))
                return 'checking'
            return 'changed'
        except (ValueError,OSError,RuntimeError):
            return 'changed' if path.exists() else 'missing'

    def _moved_download(self,row,old,targets):
        if old.exists() or not row['sha256'] or row['relocation_source']:
            return None
        saved = self.collection.one('SELECT * FROM verified_downloads WHERE job=?',(row['id'],))
        if not saved or saved['path']!=str(old) or saved['digest']!=row['sha256']:
            return None
        candidates = targets.get(tuple(json.loads(saved['signature']))[:2],[])
        if len(candidates)!=1:
            return None
        target = candidates[0]
        if (Path(row['output']) not in target.parents or target.suffix.lower()!=old.suffix.lower()
                or selected_path(target)!=target or not target.is_file()
                or self.store.duplicate_links.link('x',row['id'],old)):
            return None
        sig = file_signature(target)
        yield_to_playback(target)
        if fingerprint(target,row['media_type'],[],self.stop)!=row['sha256']:
            return None
        with self.service._lock:
            try:
                self.service._tasks.require_maintenance()
            except ValueError:
                self.retry.update((old,target))
                return None
            if self.stop.is_set() or old.exists() or selected_path(target)!=target or file_signature(target)!=sig:
                return None
            with self.store.lock,self.store.db:
                if (self.collection.one('SELECT 1 FROM local_locations WHERE path_key=?',(path_key(target),))
                        or self.collection.one('SELECT 1 FROM jobs WHERE local_path=? OR relocation_source=?',
                                               (str(target),str(target)))):
                    return None
                updated = self.store.db.execute("""UPDATE jobs SET local_path=? WHERE id=? AND state='completed'
                    AND output=? AND sha256=? AND COALESCE(local_path,'')=? AND COALESCE(relocation_source,'')=''""",
                    (str(target),row['id'],row['output'],row['sha256'],row['local_path'] or ''))
                if updated.rowcount:
                    self.store.db.execute('INSERT OR REPLACE INTO verified_downloads VALUES(?,?,?,?)',
                                          (row['id'],str(target),json.dumps(sig),row['sha256']))
                    return target
        return None

    def _download(self,row,path):
        try:
            if not path.exists():
                return None if self.store.duplicate_links.resolve('x',row['id'],path).is_file() else 'missing'
            if selected_path(path)!=path:
                return 'changed'
            sig = file_signature(path)
            if row['bytes'] and sig[2]!=row['bytes']:
                return 'changed'
            if not row['sha256']:
                return None
            previous = self.collection.one('SELECT * FROM verified_downloads WHERE job=?',(row['id'],))
            if previous and (previous['path'],previous['signature'],previous['digest'])==(
                    str(path),json.dumps(sig),row['sha256']):
                return None
            yield_to_playback(path)
            if fingerprint(path,row['media_type'],[],self.stop)!=row['sha256'] or file_signature(path)!=sig:
                return 'changed'
            with self.store.lock,self.store.db:
                self.store.db.execute('INSERT OR REPLACE INTO verified_downloads VALUES(?,?,?,?)',
                                      (row['id'],str(path),json.dumps(sig),row['sha256']))
            return None
        except (ValueError,OSError,RuntimeError):
            return 'missing' if not path.exists() else 'changed'

    def check(self, changes=None):
        full = changes is None
        self.retry.clear()
        if full:
            self.last_scan = time.monotonic()
        roots = self._libraries()
        issues = {} if full else self.issues.copy()
        online = self._online(roots,issues)
        rows = self.collection.rows("""SELECT l.*,e.digest,e.kind,e.bytes,e.pages FROM local_locations l
            JOIN local_entries e ON e.id=l.entry WHERE EXISTS(
              SELECT 1 FROM local_memberships m WHERE m.entry=l.entry)""")
        self.external = {Path(row['path']).parent for row in rows if not row['managed']}
        ids = {r['id'] for r in rows}
        issues = {k:v for k,v in issues.items() if not isinstance(k,tuple) or k[0]!='local' or k[1] in ids}
        known = {Path(r['path']) for r in rows}
        touched = set(changes or ())
        parents = {parent for p in touched for parent in p.parents}
        def affected(path):
            return full or path in touched or path in parents or any(p in touched for p in path.parents)
        protected = {r['location_id'] for r in self.collection.rows(
            'SELECT location_id FROM video_trash WHERE location_id IS NOT NULL')}
        for loc in protected:
            issues.pop(('local',loc),None)
        affected_rows = [r for r in rows if r['id'] not in protected and (affected(Path(r['path'])) or
                         (r['managed'] and ('local',r['id']) in issues))]
        jobs = self.collection.rows("""SELECT id,output,local_path,media_type,author,tweet_id,media_id,
                quality,extension,bytes,sha256,relocation_source FROM jobs WHERE state='completed'""")
        if full:
            # Enumerate only roots which actually lost a registered location.
            lost = {Path(r['root']) for r in affected_rows if (r['owner'] in online
                    or any(root in Path(r['root']).parents or root==Path(r['root']) for root in online.values()))
                    and not Path(r['path']).exists()}
            lost.update(Path(r['output']) for r in self.collection.rows("""SELECT j.output,d.path FROM jobs j
                JOIN verified_downloads d ON d.job=j.id WHERE j.state='completed'""")
                        if Path(r['output']) in online.values() and not Path(r['path']).exists())
            paths = (p for root in lost for p in walk(root,self.stop))
        else:
            paths = touched.copy()
        targets = self._targets(paths,online,full)
        moved = set()
        for row in affected_rows:
            if self.stop.is_set():
                raise Paused()
            path = Path(row['path'])
            key = ('local',row['id'])
            issues.pop(key,None)
            if row['owner'] and row['owner'] not in online:
                continue
            state = self._local_state(row,targets,path in parents or path in touched)
            if state:
                issues[key] = self.local_issue(row,state)
            if not state and not path.exists():
                for dest in targets.get(tuple(json.loads(row['sig']))[:2],()):
                    moved.add(path)
                    known.add(dest)
                    touched.add(dest)
            if state or key in self.issues:
                touched.add(path)
        unavailable = set(self.store.unavailable_media) if not full else set()
        bad = set()
        for row in rows:
            key = ('local',row['entry'])
            if ('local',row['id']) in issues or row['owner'] and row['owner'] not in online:
                bad.add(key)
            else:
                unavailable.discard(key)
        good = {('local',r['entry']) for r in rows if ('local',r['id']) not in issues
                and (not r['owner'] or r['owner'] in online)}
        unavailable.update(bad-good)
        lookup = {p:k for k,p in roots.items()}
        for job in jobs:
            if self.stop.is_set():
                raise Paused()
            if full and self.wake.is_set() and self.changes:
                # Serve live changes before continuing a large cold-start audit.
                self.last_scan = 0
                return
            lib = lookup.get(Path(job['output']))
            if not lib:
                continue
            key = ('x',job['id'])
            if lib not in online:
                unavailable.add(key)
                continue
            try:
                path = Path(job['local_path']) if job['local_path'] else original_path(job)
            except (OSError,ValueError):
                unavailable.add(key)
                continue
            known.add(path)
            if not affected(path) and key not in issues:
                continue
            issues.pop(key,None)
            try:
                dest = self._moved_download(job,path,targets)
            except (OSError,ValueError):
                dest = None
            if dest:
                known.add(dest)
                moved.add(path)
                touched.update((path,dest))
                path = dest
            state = self._download(job,path)
            if state:
                unavailable.add(key)
                issues[key] = dict(state=state,label=path.name,library=lib,source='X',reason='请通过下载归档核对')
            else:
                unavailable.discard(key)
        pending = self.pending.copy()
        for p in (set(pending)|touched)-known:
            lib = next((lib for lib,root in online.items() if root in p.parents),None)
            try:
                if (not lib or p.suffix[1:].lower() not in EXTENSIONS or not p.is_file()
                        or selected_path(p)!=p or 'X2LT本地' in p.parts):
                    pending.pop(p,None)
                    continue
                sig = file_signature(p)
                if p not in pending or pending[p][1]!=sig:
                    pending[p] = (lib,sig,time.monotonic())
                if time.monotonic()-pending[p][2] < STABLE_SECONDS:
                    self.retry.add(p)
            except (ValueError,OSError):
                pending.pop(p,None)
        for row in self.collection.rows("SELECT src FROM video_trash WHERE src<>''"):
            known.add(Path(row['src']))
        for p in known:
            pending.pop(p,None)
        changed = (issues!=self.issues or unavailable!=self.store.unavailable_media or pending!=self.pending
                   or not full and bool(touched & known or parents & known))
        with self.lock:
            self.issues,self.pending = issues,pending
        if changed or full or moved:
            with self.store.lock,self.store.db:
                self.store.unavailable_media = frozenset(unavailable)
                self.store.offline_libraries = roots.keys()-online.keys()
                self.store.db.execute('DELETE FROM unavailable_media')
                self.store.db.executemany('INSERT INTO unavailable_media VALUES(?,?)',unavailable)
                self.store.files_revision += 1
            self.service._sort_index.invalidate(touched | (parents & known))
            with self.local.lock:
                self.local.scan_inventories.clear()
            server = self.service._lan_share.server
            if server:
                server.feed_prepared_at = 0
                server.warm_feed()
            if changed:
                self.service._libraries.invalidate_capacity()
            self.service._runtime.emit({'type':'changed','scope':'files'})
