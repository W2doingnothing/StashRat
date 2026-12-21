# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Desktop-only preview, bounded filesystem access and reversible metadata edits."""
from collections import defaultdict
import json
from pathlib import Path
import sqlite3
import threading
from uuid import uuid4

from .file_sync import identity, walk
from ..images import is_alias
from ..local_collection import file_signature, path_key
from ..local_import_files import fingerprint, scan, selected_path
from ..playback_io import yield_to_playback
from ..transfer import Paused

JOIN_SECONDS = 2
BUSY = ('scanning','applying','undoing')


def require(condition, message='状态已变化，请重新核对'):
    if not condition:
        raise ValueError(message)


def absent(path):
    try:
        path.lstat()
    except FileNotFoundError:
        # A missing leaf is safe only if the closest existing parent is accessible.
        for parent in path.parents:
            try:
                parent.stat()
            except FileNotFoundError:
                continue
            return selected_path(parent)==parent and parent.is_dir()
    return False


class FileBatches:
    def __init__(self,service):
        self.app = service
        self.sync,self.c = service._file_sync,service._local.collection
        self.db,self.lock = self.c.db,self.c.lock
        self.worker = None
        self.cancel = threading.Event()
        self.state = {}
        self.plan = {}
        with self.lock,self.db:
            self.db.execute("""CREATE TABLE IF NOT EXISTS file_undo(
                seq INTEGER PRIMARY KEY,token TEXT,kind TEXT,library TEXT,record TEXT)""")
            self.db.execute("CREATE INDEX IF NOT EXISTS undo_token ON file_undo(token)")
            self.previous()

    def previous(self):
        latest = self.c.one('SELECT token,kind,library FROM file_undo ORDER BY seq DESC LIMIT 1')
        self.state = dict(latest,stage='history',undo=True,items=[]) if latest else {}

    def close(self):
        self.cancel.set()
        if self.worker:
            self.worker.join(JOIN_SECONDS)
            return not self.worker.is_alive()
        return True

    def command(self,p):
        action = p['action']
        if action=='cancel' and self.state.get('stage') in BUSY:
            self.cancel.set()
            return True
        require(not self.worker or not self.worker.is_alive(),'请等待本批任务结束')
        if action=='dismiss':
            self.plan.clear()
            self.previous()
            return True
        self.app._tasks.require_maintenance()
        if action=='preview':
            kind = p.get('kind')
            require(kind in ('locate','clean') and p.get('locations') and p.get('library_id'),'请选择待定位记录')
            library = self.app._libraries.get(p['library_id'])['id']
            root = self.root(library)
            if kind=='locate':
                folder = self.app._native.choose_folder()
                if not folder:
                    return False
                folder = selected_path(folder)
                require(folder.is_dir() and folder!=Path(folder.anchor),'请选择具体目录')
                self.approved(folder,library)
                self.folder = folder
                self.folder_id = identity(folder)
            self.root_id = identity(root)
            self.plan = {}
            self.state = dict(stage='scanning',kind=kind,library=library,token=uuid4().hex,
                              total=len(p['locations']),done=0,items=[])
            task = lambda:self.preview(library,p)
        else:
            require(p.get('token') and self.state.get('token')==p['token'],'预览已失效')
            library = self.state['library']
            if action=='apply':
                require(self.state['stage']=='ready' and p.get('choices'),'请先选择要处理的记录')
                require(self.state['kind']!='clean' or p.get('confirmed'),'请先确认清理范围')
                work = []
                for key,index in p['choices'].items():
                    require(key in self.plan and type(index) is int)
                    row,choices = self.plan[key]
                    require(0<=index<len(choices))
                    choice = choices[index]
                    require(not choice.get('external') or p.get('external'),'请确认外部引用')
                    work.append((row,choice))
                self.state = dict(self.state,stage='applying',total=len(work),done=0,items=[])
                task = lambda:self.apply(library,work)
            elif action=='undo' and self.state.get('undo'):
                logs = self.c.rows('SELECT * FROM file_undo WHERE token=? ORDER BY seq DESC',(p['token'],))
                require(logs)
                self.state = dict(self.state,stage='undoing',total=len(logs),done=0,items=[])
                task = lambda:self.undo(library,logs)
            else:
                raise ValueError('批量操作已结束')
        self.cancel.clear()
        self.worker = threading.Thread(target=self.run,args=(task,),name='file-maintenance',daemon=True)
        self.worker.start()
        return True

    def run(self,task):
        writing = self.state['stage']!='scanning'
        try:
            result = task()
            if self.cancel.is_set():
                raise Paused()
            self.state = dict(self.state,items=result,stage='finished' if writing else 'ready')
        except Paused:
            self.state = dict(self.state,stage='cancelled')
        except Exception as exc:
            self.state = dict(self.state,stage='failed',error=str(exc) if isinstance(exc,ValueError)
                              else '目录不可访问或任务中断，请重新检查')
        finally:
            if writing:
                self.plan.clear()
                self.state['undo'] = bool(self.c.one('SELECT 1 FROM file_undo WHERE token=?',(self.state['token'],)))
                self.sync.notify()
                self.app._local.notify()

    def root(self,library):
        root = Path(self.app._libraries.get(library)['path'])
        saved = self.c.one('SELECT * FROM file_roots WHERE library=?',(library,))
        stamp = identity(root)
        require(stamp and saved and saved['path']==str(root) and saved['identity']==json.dumps(stamp),
                '媒体库离线或目录身份变化')
        return root

    def approved(self,target,library):
        self.app._video_ratings.check_library_root(target)
        require(self.app._data not in (target,*target.parents) and target not in self.app._data.parents,
                '请避开应用数据目录')
        for key,root in self.sync._libraries().items():
            if key!=library:
                require(root not in (target,*target.parents) and target not in root.parents,'不能跨库变更归属')

    def location(self,loc):
        return self.c.one('SELECT * FROM local_locations WHERE id=?',(loc,))

    def missing(self,lib,loc):
        row = self.location(loc)
        require(row and not self.c.trash_protected(loc),'位置不存在或受垃圾库保护')
        require(row['owner'] in (None,lib) and self.c.one(
            'SELECT 1 FROM local_memberships WHERE library=? AND entry=?',(lib,row['entry'])))
        issue = self.sync.local_issue(row,'missing')
        require(issue['selectable'],issue['reason'])
        old = Path(row['path'])
        require(row['path_key']==path_key(old) and absent(old),'原文件已恢复或无法确认缺失')
        require(not self.c.readable_location(row),'仍有可用副本')
        return row

    def candidates(self,recursive):
        yield self.folder
        if recursive:
            yield from walk(self.folder,self.cancel)
        else:
            yield from self.folder.iterdir()

    def preview(self,lib,p):
        results,eligible = [],{}
        for loc in dict.fromkeys(p['locations']):
            if self.cancel.is_set():
                raise Paused()
            with self.sync.lock:
                issue = self.sync.issues.get(('local',loc),{})
            info = dict(id=loc,label=issue.get('label','记录已变化'),choices=[])
            results.append(info)
            try:
                require(issue.get('library')==lib and issue.get('state')=='missing')
                row = self.missing(lib,loc)
                require(issue['entry']==row['entry'])
                eligible[loc] = (row,self.c.entry(row['entry']),info)
            except (ValueError,OSError) as exc:
                info['reason'] = str(exc) if isinstance(exc,ValueError) else '路径无法访问'
        if p['kind']=='clean':
            self.preview_clean(lib,eligible)
        else:
            self.match(lib,eligible,p.get('recursive',True))
        return results

    def match(self,lib,eligible,recursive):
        root = self.root(lib)
        sizes,folders = defaultdict(set),set()
        matches = defaultdict(list)
        for row,e,_ in eligible.values():
            if row['directory']:
                folders.add(e['digest'])
            else:
                sizes[(e['bytes'],Path(row['path']).suffix.lower())].add(e['digest'])
        names = set()
        if not eligible:
            return
        for path in self.candidates(recursive):
            if self.cancel.is_set():
                raise Paused()
            try:
                if is_alias(path):
                    continue
                stamp = file_signature(path)
                directory = path.is_dir()
                wanted = folders if directory else sizes.get((stamp[2],path.suffix.lower()))
                names.add(path.name.casefold())
                if not wanted or not (directory or path.is_file()) or selected_path(path)!=path:
                    continue
                self.approved(path,lib)
                digest = self.digest(path,directory)
                if digest in wanted and stamp==file_signature(path) and not self.claimed(path):
                    matches[digest].append((path,stamp))
            except Paused:
                raise
            except (ValueError,OSError,RuntimeError):
                continue
        for loc,(row,e,info) in eligible.items():
            old = Path(row['path'])
            preferred = self.folder/old.relative_to(root) if root in old.parents else self.folder/old.name
            candidates = sorted(matches[e['digest']],key=lambda pair:(
                pair[0]!=preferred,pair[0].name!=old.name,path_key(pair[0])))
            choices = []
            for path,stamp in candidates:
                label = str(path.relative_to(self.folder)) if path!=self.folder else path.name
                external = not row['managed'] or root not in path.parents
                info['choices'].append(dict(label=label,external=external))
                choices.append(dict(path=path,sig=stamp,external=external,digest=e['digest']))
            if not choices:
                info['reason'] = '同名但内容不符或位置受保护' if old.name.casefold() in names else '未找到匹配内容'
            else:
                self.plan[str(loc)] = row,choices

    def claimed(self,path):
        return (self.c.one('SELECT 1 FROM local_locations WHERE path_key=?',(path_key(path),))
                or self.c.one('SELECT 1 FROM jobs WHERE local_path=? OR relocation_source=?',(str(path),str(path)))
                or self.c.one('SELECT 1 FROM duplicate_links WHERE target_path=? OR source_path=?',(str(path),str(path)))
                or self.c.one('SELECT 1 FROM video_trash WHERE src=? OR dest=?',(str(path),str(path))))

    def digest(self,path,directory):
        yield_to_playback(path)
        pages = []
        if directory:
            item = next(iter(scan([path],'comic',True,cancel=self.cancel)),None)
            require(item and Path(item['path'])==path,'漫画目录不匹配')
            pages = item['pages']
        return fingerprint(path,'comic' if directory else 'media',pages,self.cancel)

    def group_snapshot(self,lib,entry):
        group = self.c.one("""SELECT g.* FROM local_groups g JOIN local_group_items i
            ON g.id=i.group_id WHERE i.library=? AND i.entry=?""",(lib,entry))
        if group:
            return dict(group=group,members=self.app._groups.members(group['id']))

    def cleanup_details(self,lib,row,root):
        entry = row['entry']
        require(row['managed'] and row['owner']==lib and row['scanned'] and Path(row['root'])==root
                and root in Path(row['path']).parents,'只清理当前库扫描入库的记录')
        require(not self.c.excluded(lib,entry))
        require(not self.c.one("SELECT 1 FROM jobs WHERE local_path=? OR relocation_source=?",
                               (row['path'],row['path'])),'下载归档受保护')
        score = self.c.one('SELECT score FROM video_ratings WHERE key=?',
                           (self.app._video_ratings._key('local',lib,entry),))
        require(not score or score['score']!=0,'0 分视频受保护')
        return dict(group=self.group_snapshot(lib,entry),score=score,digest=self.c.entry(entry)['digest'])

    def copies(self,lib,rows):
        # One pass per preview or confirmation, including files not yet reported by the watcher.
        root = self.root(lib)
        require(root!=Path(root.anchor),'盘符根目录请先单独核对')
        sizes = defaultdict(set)
        for row in rows:
            e = self.c.entry(row['entry'])
            require(not row['directory'],'目录漫画需单独核对')
            sizes[e['bytes']].add(e['digest'])
        found = set()
        for path in walk(root,self.cancel,strict=True):
            if self.cancel.is_set():
                raise Paused()
            if is_alias(path):
                continue
            stamp = file_signature(path)
            if not path.is_file():
                continue
            if stamp[2] in sizes and selected_path(path)==path:
                digest = self.digest(path,False)
                require(stamp==file_signature(path),'核对期间文件发生变化')
                if digest in sizes[stamp[2]]:
                    found.add(digest)
        return found

    def preview_clean(self,lib,eligible):
        root = self.root(lib)
        plans = {}
        for loc,(row,_,info) in eligible.items():
            try:
                require(not row['directory'],'目录漫画需单独核对')
                plans[loc] = self.cleanup_details(lib,row,root)
            except ValueError as exc:
                info['reason'] = str(exc)
        copies = self.copies(lib,[eligible[k][0] for k in plans]) if plans else set()
        for loc,choice in plans.items():
            row,_,info = eligible[loc]
            if choice['digest'] in copies:
                info['reason'] = '库内仍有匹配内容，请先重新定位'
                continue
            group = choice['group']
            if group:
                info['group'] = dict(id=group['group']['id'],title=group['group']['title'],size=len(group['members']))
            info['choices'] = [dict(label='移除本库关联')]
            self.plan[str(loc)] = row,[choice]

    def clean(self,lib,row,choice,changed):
        entry = row['entry']
        with self.app._lock:
            self.app._tasks.require_maintenance()
            root = self.root(lib)
            require(identity(root)==self.root_id)
            with self.lock,self.db:
                require(self.missing(lib,row['id'])==row)
                current = self.cleanup_details(lib,row,root)
                group = choice['group']
                gid = group['group']['id'] if group else None
                expected = changed.get(gid,group)
                require(current==dict(choice,group=expected),'评分或集合已变化')
                remaining = None
                if expected:
                    members = [e for e in expected['members'] if e!=entry]
                    self.app._groups.retain(expected['group'],members)
                    remaining = self.group_snapshot(lib,members[0])
                self.db.execute('INSERT INTO local_scan_exclusions VALUES(?,?)',(lib,entry))
                self.db.execute('DELETE FROM local_memberships WHERE library=? AND entry=?',(lib,entry))
                self.journal(lib,dict(before=row,after=row,root=self.root_id,group=expected,remaining=remaining))
            if gid:
                changed[gid] = remaining

    def restore_clean(self,lib,saved):
        entry = saved['before']['entry']
        require(self.c.excluded(lib,entry) and not self.c.one(
            'SELECT 1 FROM local_memberships WHERE entry=?',(entry,)))
        self.db.execute('DELETE FROM local_scan_exclusions WHERE library=? AND entry=?',(lib,entry))
        self.db.execute('INSERT INTO local_memberships VALUES(?,?)',(lib,entry))
        if not saved['group']:
            return
        group,members = saved['group']['group'],saved['group']['members']
        for member in members:
            if member!=entry:
                require(self.c.one('SELECT 1 FROM local_memberships WHERE library=? AND entry=?',(lib,member)))
                require(self.group_snapshot(lib,member)==saved['remaining'])
        if saved['remaining']:
            self.db.execute('UPDATE local_groups SET cover=:cover WHERE id=:id',group)
        else:
            self.db.execute("""INSERT INTO local_groups(id,library,title,cover,body)
                               VALUES(:id,:library,:title,:cover,:body)""",group)
        self.app._groups.save_members(lib,group['id'],members)

    def apply(self,lib,work):
        errors,changed = [],{}
        cleaning = self.state['kind']=='clean'
        copies = self.copies(lib,[row for row,_ in work]) if cleaning else set()
        for row,choice in work:
            if self.cancel.is_set():
                raise Paused()
            loc = row['id']
            try:
                if cleaning:
                    require(choice['digest'] not in copies,'库内仍有匹配内容，请先重新定位')
                    self.clean(lib,row,choice,changed)
                    self.state['done'] += 1
                    continue
                target = choice['path']
                require(identity(self.folder)==self.folder_id and selected_path(target)==target)
                require(self.digest(target,row['directory'])==choice['digest'],'候选内容已变化')
                with self.app._lock:
                    self.app._tasks.require_maintenance()
                    root = self.root(lib)
                    require(identity(root)==self.root_id)
                    self.approved(target,lib)
                    with self.lock,self.db:
                        require(self.missing(lib,loc)==row)
                        require(self.c.entry(row['entry'])['digest']==choice['digest'])
                        require(identity(self.folder)==self.folder_id and selected_path(target)==target
                                and file_signature(target)==choice['sig'] and not self.claimed(target))
                        external = choice['external']
                        self.c.put_location(row['entry'],target,(target if row['directory'] else target.parent)
                            if external else root,None if external else lib,loc,bool(row['scanned'] and not external))
                        self.journal(lib,dict(before=row,after=self.location(loc),root=self.root_id))
                self.state['done'] += 1
            except (ValueError,OSError,sqlite3.Error) as exc:
                errors.append(dict(id=loc,label=Path(row['path']).name,choices=[],
                                   reason=str(exc) if isinstance(exc,ValueError) else '访问失败，请重新检查'))
        return errors

    def restore_location(self,lib,row):
        require(self.sync.local_issue(row,'missing')['selectable'])
        require(self.c.one('SELECT 1 FROM local_memberships WHERE library=? AND entry=?',(lib,row['entry'])))
        require(absent(Path(row['path'])) and not self.claimed(Path(row['path'])))
        self.db.execute("""UPDATE local_locations SET path=:path,path_key=:path_key,
            root=:root,directory=:directory,managed=:managed,owner=:owner,sig=:sig,
            scanned=:scanned WHERE id=:id AND entry=:entry""",row)

    def journal(self,lib,record):
        self.db.execute('INSERT INTO file_undo(token,kind,library,record) VALUES(?,?,?,?)',
                        (self.state['token'],self.state['kind'],lib,json.dumps(record)))

    def undo(self,lib,logs):
        errors = []
        for log in logs:
            if self.cancel.is_set():
                raise Paused()
            saved = json.loads(log['record'])
            row = saved['before']
            loc = row['id']
            try:
                with self.app._lock:
                    self.app._tasks.require_maintenance()
                    require(list(identity(self.root(lib)))==saved['root'])
                    with self.lock,self.db:
                        require(not self.c.trash_protected(loc) and self.location(loc)==saved['after'])
                        if log['kind']=='clean':
                            self.restore_clean(lib,saved)
                        else:
                            self.restore_location(lib,row)
                        self.db.execute('DELETE FROM file_undo WHERE seq=?',(log['seq'],))
                self.state['done'] += 1
            except (ValueError,OSError,sqlite3.Error):
                errors.append(dict(id=loc,label=Path(row['path']).name,choices=[],reason='原位置或关联已变化，未撤销'))
        return errors
