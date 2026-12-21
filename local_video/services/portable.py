# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Local organization only. A preview is a single-use, in-memory write plan."""
import json
import re
from secrets import token_hex
import time

from ..catalog import normalize_tag
from ..local_groups import MAX_MEMBERS

MAX_BYTES = 32 * 1024 * 1024
MAX_TAGS = 20
FORMAT = 'stashrat-local-1'


def require(valid):
    if not valid:
        raise ValueError('清单格式、内容或版本不受支持')


def validate(data):
    require(type(data) is dict and set(data) == {'format','items','groups'} and data['format'] == FORMAT)
    items = data['items']
    require(type(items) is list and type(data['groups']) is list)
    seen = set()
    for item in items:
        require(type(item) is dict and {'key','tags'} <= item.keys() <= {'key','tags','score','page'})
        key = item['key']
        require(type(key) is str and re.fullmatch('(image|video|comic):[a-f0-9]{64}',key) and key not in seen)
        seen.add(key)
        require(type(item['tags']) is list and len(item['tags']) <= MAX_TAGS)
        for tag in item['tags']:
            normalize_tag(tag)
        if 'score' in item:
            require(key.startswith('video:') and type(item['score']) is int and 1 <= item['score'] <= 5)
        if 'page' in item:
            require(key.startswith('comic:') and type(item['page']) is int and item['page'] >= 0)
    used = set()
    for group in data['groups']:
        require(type(group) is dict and set(group) == {'title','members','cover'})
        title,members = group['title'],group['members']
        require(type(title) is str and title.strip() and len(title)<=160 and not re.search(r'[\r\n\0]',title))
        require(type(members) is list and 2 <= len(members) <= MAX_MEMBERS)
        require(all(type(k) is str and k in seen and k not in used for k in members))
        require(len(set(members)) == len(members) and group['cover'] in members)
        require(len({k.startswith('comic:') for k in members}) == 1)
        used.update(members)


def page_order(row):
    pages = [p['id'] for p in json.loads(row['pages'])]
    return pages, json.loads(row['page_order']) or pages


class Portable:
    def __init__(self, groups, ratings, libraries, native):
        self.groups,self.ratings,self.libraries,self.native = groups,ratings,libraries,native
        self.db,self.lock = groups.db,groups.lock
        self.pending = None

    def catalog(self, library):
        rows = self.db.execute("""SELECT e.*,EXISTS(SELECT 1 FROM local_memberships x
            WHERE x.entry=e.id AND x.library<>m.library) shared
            FROM local_memberships m JOIN local_entries e ON e.id=m.entry
            WHERE m.library=? AND NOT EXISTS(SELECT 1 FROM telegram_saved t
              WHERE t.entry=e.id AND t.library=m.library) ORDER BY e.id""",(library,))
        entries = {r['kind']+':'+r['digest']:dict(r,tags={}) for r in rows}
        keys = {r['id']:k for k,r in entries.items()}
        for entry,key,name in self.db.execute("""SELECT t.entry,t.normalized,t.name FROM local_tags t
            JOIN local_memberships m ON m.entry=t.entry WHERE m.library=? ORDER BY t.normalized""",(library,)):
            if entry in keys:
                entries[keys[entry]]['tags'][key] = name
        scores = dict(self.db.execute('SELECT key,score FROM video_ratings'))
        for row in entries.values():
            row['rating'] = self.ratings._key('local',library,row['id'])
            row['score'] = scores.get(row['rating'])
        groups,occupied = [],set()
        for gid,title,cover in self.db.execute('SELECT id,title,cover FROM local_groups WHERE library=? ORDER BY id',(library,)):
            members = self.groups.members(gid)
            occupied.update(keys[m] for m in members if m in keys)
            if cover in keys and all(m in keys for m in members):
                groups.append(dict(title=title,members=[keys[m] for m in members],cover=keys[cover]))
        return entries,groups,occupied

    def choose(self, save):
        path = self.native.choose_metadata(save)
        if path and (path.suffix.lower() != '.json' or ':' in path.name):
            raise ValueError('请选择 JSON 文件')
        return path

    def export(self, p):
        library = self.libraries.get(p['library_id'])['id']
        path = self.choose(True)
        if not path:
            return None
        with self.lock:
            entries,groups,_ = self.catalog(library)
        items = []
        for key,row in entries.items():
            item = dict(key=key,tags=list(row['tags'].values()))
            if row['kind']=='video' and row['score']:
                item['score'] = row['score']
            if p.get('progress') and row['kind']=='comic' and (row['read_at'] or row['page']):
                pages,order = page_order(row)
                if row['page'] < len(order):
                    item['page'] = pages.index(order[row['page']])
            items.append(item)
        data = dict(format=FORMAT,items=items,groups=groups)
        validate(data)
        raw = json.dumps(data,ensure_ascii=False).encode()
        if len(raw)>MAX_BYTES:
            raise ValueError('清单超出容量上限')
        try:
            with path.open('xb') as stream:
                stream.write(raw)
        except FileExistsError:
            raise ValueError('文件已存在，请选择新文件名') from None
        except OSError:
            raise ValueError('清单写入失败，请检查可用空间和文件权限') from None
        return dict(count=len(items))

    def plan(self, library, data, progress):
        entries,existing,occupied = self.catalog(library)
        missing,conflicts = 0,0
        tags,scores,pages,groups = [],[],[],[]
        for item in data['items']:
            row = entries.get(item['key'])
            if not row:
                missing += 1
                continue
            additions = dict(normalize_tag(t) for t in item['tags'])
            for name in row['tags']:
                additions.pop(name,None)
            score = item.get('score')
            page = None
            if progress and 'page' in item:
                natural,order = page_order(row)
                if item['page'] >= len(natural) or natural[item['page']] not in order:
                    conflicts += 1
                    continue
                page = order.index(natural[item['page']])
                if page == row['page'] and row['read_at'] is not None:
                    page = None
            if (len(row['tags'])+len(additions)>MAX_TAGS or (row['shared'] and (additions or page is not None))
                    or (score and row['score'] not in (None,score))
                    or (page is not None and (row['page'] or row['read_at'] is not None))):
                conflicts += 1
                continue
            tags.extend((row['id'],k,v) for k,v in additions.items())
            if score and row['score'] is None:
                scores.append((row['rating'],score))
            if page is not None:
                pages.append((page,row['id']))
        existing_by_cover = {g['cover']:g for g in existing}
        for group in data['groups']:
            if existing_by_cover.get(group['cover']) == group:
                continue
            if any(k not in entries or k in occupied for k in group['members']):
                conflicts += 1
                continue
            groups.append((group['title'],entries[group['cover']]['id'],[entries[k]['id'] for k in group['members']]))
        summary = dict(matched=len(data['items'])-missing,missing=missing,conflicts=conflicts,
                       groups=len(groups),tags=len(tags),scores=len(scores),pages=len(pages),
                       changes=sum(map(len,(tags,scores,pages,groups))))
        return summary,tags,scores,pages,groups

    def preview(self,p):
        self.pending = None
        library = self.libraries.get(p['library_id'])['id']
        path = self.choose(False)
        if not path:
            return None
        try:
            with path.open('rb') as stream:
                raw = stream.read(MAX_BYTES+1)
            require(len(raw)<=MAX_BYTES)
            data = json.loads(raw.decode('utf-8-sig'))
            validate(data)
        except (OSError,ValueError,RecursionError):
            raise ValueError('无法读取有效的整理清单，请检查文件、格式和大小') from None
        progress = p.get('progress',False)
        with self.lock:
            plan = self.plan(library,data,progress)
            token = token_hex(16)
            self.pending = token,library,data,progress,plan
            return dict(plan[0],token=token)

    def apply(self,p):
        library = self.libraries.get(p['library_id'])['id']
        with self.lock,self.db:
            pending,self.pending = self.pending,None
            if not pending or pending[:2] != (p['token'],library):
                raise ValueError('请重新预演')
            _,_,data,progress,plan = pending
            if self.plan(library,data,progress) != plan:
                raise ValueError('媒体库已变化，请重新预演')
            summary,tags,scores,pages,groups = plan
            self.db.executemany('INSERT INTO local_tags VALUES (?,?,?)',tags)
            for key,score in scores:
                self.ratings._write_score(key,score)
            self.db.executemany('UPDATE local_entries SET page=?,read_at=? WHERE id=?',
                                ((page,time.time(),entry) for page,entry in pages))
            for title,cover,members in groups:
                gid = self.db.execute('INSERT INTO local_groups(library,title,cover) VALUES(?,?,?)',
                                      (library,title,cover)).lastrowid
                self.groups.save_members(library,gid,members)
            return summary
