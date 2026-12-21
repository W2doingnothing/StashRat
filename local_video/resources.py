# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Saved-media projection: stable identity/order, no media filesystem scans."""
import json
import time
from pathlib import Path
from .library_sort import CardSort, setup_sort
from .catalog import MEDIA_FIELDS, normalize_tag
from .library_search import MODEL_PATH, path_predicate, normalized, parent, local_path


class Resources:
    def __init__(self, db, lock):
        self.db,self.lock=db,lock
        with lock,db:
            setup_sort(db)
            db.create_function('library_parent', 1, lambda path: normalized(parent(path)), deterministic=True)
            db.execute('''CREATE TABLE IF NOT EXISTS resource_entries (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL,
                message_id TEXT NOT NULL, media_type TEXT NOT NULL, media_id TEXT NOT NULL,
                added_at REAL, UNIQUE(platform,message_id,media_type,media_id))''')
            if not db.execute("SELECT 1 FROM catalog_migrations WHERE name='resources-v1'").fetchone():
                if db.execute("SELECT 1 FROM sqlite_master WHERE name='model_saved'").fetchone():
                    db.execute("DELETE FROM model_saved WHERE media_id IN (SELECT m.id FROM model_media m JOIN model_contents c ON c.id=m.content_id JOIN model_sources s ON s.id=c.source_id WHERE s.platform='x' AND s.scope='')")
                db.execute('''INSERT OR IGNORE INTO resource_entries(platform,message_id,media_type,media_id,added_at)
                    SELECT 'x',tweet_id,media_type,media_id,NULL FROM jobs WHERE state='completed'
                    GROUP BY tweet_id,media_type,media_id ORDER BY MIN(id)''')
                db.execute("INSERT INTO catalog_migrations VALUES('resources-v1',1)")

    def record(self, job_id):
        # Called inside the completed-state write transaction and Store lock.
        self.db.execute('''INSERT OR IGNORE INTO resource_entries(platform,message_id,media_type,media_id,added_at)
            SELECT 'x',tweet_id,media_type,media_id,? FROM jobs WHERE id=? AND state='completed' ''',(time.time(),job_id))

    def _scope(self, outputs):
        paths=list(dict.fromkeys(str(Path(p).resolve()) for p in outputs))
        if not paths:return '0',[]
        marks = ','.join('?' for _ in paths)
        return f"""l.state='completed' AND l.output IN ({marks}) AND NOT EXISTS (
            SELECT 1 FROM telegram_saved st JOIN model_variants tv ON tv.id=st.variant
            JOIN video_trash hidden ON hidden.library=st.library AND hidden.media_id=tv.media_id
            WHERE st.model_location=l.id AND hidden.source='telegram'
              AND hidden.phase IN ('active','expired','restoring','expiring'))""", paths

    def _base(self, selected=False):
        # For page details, keep SQLite on the selected IDs before probing locations.
        join = 'CROSS JOIN' if selected else 'JOIN'
        return f""" FROM model_contents c JOIN model_media m ON m.content_id=c.id
            {join} model_variants v ON v.media_id=m.id {join} model_locations l ON l.variant_id=v.id
            JOIN model_sources s ON s.id=c.source_id JOIN model_saved saved ON saved.media_id=m.id """

    @staticmethod
    def _cross_social(content, output):
        # CROSS JOIN keeps each correlated check on this card's variants. Starting
        # at output/state instead would re-scan the library for every card.
        return f'''EXISTS (
            SELECT 1 FROM model_media blocked_media
            CROSS JOIN model_variants blocked_variant ON blocked_variant.media_id=blocked_media.id
            CROSS JOIN model_locations blocked_loc ON blocked_loc.variant_id=blocked_variant.id
            LEFT JOIN telegram_saved blocked_tg ON blocked_tg.model_location=blocked_loc.id
            CROSS JOIN duplicate_links link ON
              (link.origin_type='x' AND link.origin_id=blocked_loc.legacy_job_id)
              OR (link.origin_type='local' AND link.origin_id=blocked_tg.local_location)
            WHERE blocked_media.content_id={content} AND blocked_loc.output={output}
              AND blocked_loc.state='completed' AND link.source_root=blocked_loc.output
              AND link.target_root<>link.source_root)'''

    @staticmethod
    def _cross_local(entry, output):
        return f'''EXISTS (
            SELECT 1 FROM local_locations blocked_loc
            CROSS JOIN duplicate_links link ON link.origin_type='local' AND link.origin_id=blocked_loc.id
            WHERE blocked_loc.entry={entry} AND link.source_root={output}
              AND link.target_root<>link.source_root)'''

    def share_hidden(self, output, *, content_id=None, local_entry=None):
        # Use the same whole-card rule for tickets minted before recycling.
        if content_id is None and local_entry is None:
            return False
        predicate = (self._cross_social('?', '?') if content_id is not None
                     else self._cross_local('?', '?'))
        with self.lock:
            return bool(self.db.execute('SELECT ' + predicate,
                                        (content_id if content_id is not None else local_entry, output)).fetchone()[0])

    @staticmethod
    def _local_candidates(libraries, kind='all', query='', tags=(), share_titles_only=False, metric='NULL'):
        marks = ','.join('?' for _ in libraries)
        sql = f"""SELECT DISTINCT e.id,e.kind,e.added,{metric} metric FROM local_entries e
            JOIN local_memberships lm ON lm.entry=e.id WHERE lm.library IN ({marks})
            AND NOT EXISTS (SELECT 1 FROM video_trash hidden WHERE hidden.library=lm.library
              AND hidden.entry_id=e.id AND hidden.source='local' AND hidden.phase IN ('active','expired','restoring','expiring'))
            AND NOT EXISTS (SELECT 1 FROM telegram_saved ts JOIN model_locations ml ON ml.id=ts.model_location
                WHERE ts.entry=e.id AND ml.state='completed' AND ts.library IN ({marks}))"""
        args = [*libraries, *libraries]
        if share_titles_only:
            root = 'CASE lm.library ' + ' '.join('WHEN ? THEN ?' for _ in libraries) + ' END'
            sql += ' AND NOT ' + Resources._cross_local('e.id', root)
            args.extend(part for pair in libraries.items() for part in pair)
        if kind != 'all':
            sql += ' AND e.kind=?'
            args.append(kind)
        elif share_titles_only:
            sql += " AND e.kind IN ('image','video','comic')"
        for word in str(query)[:200].split():
            if share_titles_only:
                sql += " AND instr(lower(COALESCE(NULLIF(e.display_title,''),e.title)),lower(?))"
                args.append(word)
                continue
            sql += """ AND (instr(lower(e.title||' '||e.display_title||' '||e.body),lower(?))
                OR EXISTS(SELECT 1 FROM local_locations ll WHERE ll.entry=e.id AND instr(lower(ll.path),lower(?))))"""
            args.extend([word, word])
        for tag in tags or ():
            sql += ' AND EXISTS(SELECT 1 FROM local_tags lt WHERE lt.entry=e.id AND lt.normalized=?)'
            args.append(normalize_tag(tag)[0])
        return sql, args

    def _local_labels(self, identifiers):
        labels = {}
        if identifiers:
            marks = ','.join('?' for _ in identifiers)
            for entry, name in self.db.execute(
                    f'SELECT entry,name FROM local_tags WHERE entry IN ({marks}) ORDER BY entry,normalized',
                    identifiers):
                labels.setdefault(entry, []).append(name)
        return labels

    def _local_resources(self, identifiers, libraries, folder='', recursive=True):
        if not identifiers:
            return {}
        marks = ','.join('?' for _ in identifiers)
        library_marks = ','.join('?' for _ in libraries)
        entries = {row['id']: row for row in self.db.execute(f"""
            SELECT id,digest,title,display_title,kind,extension,bytes,added
            FROM local_entries WHERE id IN ({marks})""", identifiers)}
        memberships = {}
        for entry, library in self.db.execute(f"""
                SELECT entry,library FROM local_memberships
                WHERE library IN ({library_marks}) AND entry IN ({marks}) ORDER BY library""",
                [*libraries, *identifiers]):
            memberships.setdefault(entry, []).append(library)
        paths = {}
        predicate, values = path_predicate(local_path('loc'), folder, recursive)
        location_filter = ' AND ' + predicate if predicate else ''
        for row in self.db.execute(f"""
                SELECT entry,id,path,owner FROM local_locations loc
                WHERE entry IN ({marks}) {location_filter} ORDER BY entry,id""",
                [*identifiers, *values]):
            paths.setdefault(row['entry'], []).append(row)
        labels = self._local_labels(identifiers)
        # Preserve roster order even on a page containing only local entries.
        return {i: self._local_resource(entries[i], libraries, memberships[i], paths.get(i, []), labels.get(i, []))
                for i in identifiers}

    @staticmethod
    def _local_resource(e, libraries, memberships, paths, labels):
        identifier = e['id']
        locations = []
        for lib in memberships:
            choices = [r for r in paths if r['owner'] == lib] or paths[:1]
            for row in choices or [None]:
                locations.append(dict(id=-identifier,local_entry=identifier,preview_version=e['digest'],local_location=row['id'] if row else None,
                    library_id=lib,output=libraries[lib],filename=Path(row['path']).name if row else e['title'],
                    media_id=str(identifier),media_type=e['kind'],extension=e['extension'],bytes=e['bytes'],
                    state='completed' if row else 'missing',quality='原件',width=0,height=0,error='',verification=''))
        return dict(key=f'local:{identifier}',platform='local',source_label='本地导入',message_id=str(identifier),
                    media_id=str(identifier),media_type=e['kind'],added_at=e['added'],title=e['display_title'] or e['title'],
                    author='',tags=labels,locations=locations)

    def share_paths(self, library, root):
        """Indexed candidates only. The share service must still check physical access."""
        local, params = self._local_candidates({library: root}, share_titles_only=True)
        scope, args = self._scope([root])
        with self.lock:
            return self.db.execute(f"""
                SELECT loc.path, -a.id, a.id, loc.id, a.kind, NULL FROM ({local}) a
                JOIN local_locations loc ON loc.entry=a.id WHERE loc.owner=? OR
                  (loc.owner IS NULL AND loc.id=(SELECT min(b.id) FROM local_locations b WHERE b.entry=a.id)
                   AND NOT EXISTS(SELECT 1 FROM local_locations b WHERE b.entry=a.id AND b.owner=?))
                UNION ALL
                SELECT {MODEL_PATH}, COALESCE(l.legacy_job_id,-l.id), ts.entry, ts.local_location,
                    m.media_type, c.id {self._base()}
                LEFT JOIN telegram_saved ts ON ts.model_location=l.id
                WHERE {scope} AND NOT {self._cross_social('c.id','l.output')}
                AND m.media_type IN ('image','video')""", [*params, library, library, *args]).fetchall()

    def summary(self, outputs, include_telegram=True, libraries=None, *, share_titles_only=False):
        scope,args=self._scope(outputs)
        if not include_telegram:
            scope += " AND s.platform!='telegram'"
        if share_titles_only:
            scope += ' AND NOT ' + self._cross_social('c.id', 'l.output')
        with self.lock:
            rows=self.db.execute('SELECT m.media_type,COUNT(DISTINCT m.id) count'+self._base()+' WHERE '+scope+' GROUP BY m.media_type',args).fetchall()
            counts={r['media_type']:r['count'] for r in rows}
            result = {'video_count':counts.get('video',0),'image_count':counts.get('image',0)}
            if libraries:
                sql,params = self._local_candidates(libraries, share_titles_only=share_titles_only)
                result['comic_count'] = 0
                for kind,count in self.db.execute(f'SELECT kind,COUNT(*) FROM ({sql}) GROUP BY kind',params):
                    result[kind+'_count'] = result.get(kind+'_count',0) + count
            return result

    def page(self, outputs, kind='all', query='', tags=None, offset=0, limit=50, local_tags=False, libraries=None, share_titles_only=False, share_random=False, share_cards=False, share_folder='', recursive=True, sorting=CardSort(), history=None):
        if kind not in ('all','video','image','comic'):raise ValueError('媒体类型无效')
        if not isinstance(tags or [],(list,tuple)) or len(tags or [])>20:raise ValueError('标签筛选无效')
        locations_scope,location_args=self._scope(outputs)
        if share_folder:
            predicate, values = path_predicate(MODEL_PATH, share_folder, recursive)
            locations_scope += ' AND ' + predicate
            location_args.extend(values)
        scope,args=locations_scope,location_args.copy()
        if share_titles_only:
            scope += ' AND NOT ' + self._cross_social('c.id', 'l.output')
        if kind!='all':scope+=' AND m.media_type=?';args.append(kind)
        elif share_titles_only: scope += " AND m.media_type IN ('image','video','comic')"
        for word in str(query)[:200].split():
            if share_titles_only:
                scope += " AND instr(lower(c.text),lower(?))"
                args.append(word)
                continue
            scope+=" AND (c.text LIKE ? ESCAPE '\\' OR l.local_path LIKE ? ESCAPE '\\' OR (c.native_id || '_' || m.native_id || '.' || v.extension) LIKE ? ESCAPE '\\' OR m.native_id LIKE ? ESCAPE '\\')"
            escaped=word.replace('\\','\\\\').replace('%','\\%').replace('_','\\_')
            args.extend(['%'+escaped+'%']*4)
        for tag in set(normalize_tag(t)[0] for t in (tags or [])):
            match = """(s.scope='' AND EXISTS(SELECT 1 FROM catalog_message_tags mt
                WHERE mt.platform=s.platform AND mt.message_id=c.native_id AND mt.tag=?))"""
            args.append(tag)
            if local_tags:
                match += """ OR EXISTS(SELECT 1 FROM telegram_saved ts JOIN local_tags lt ON lt.entry=ts.entry
                    WHERE ts.model_location=l.id AND lt.normalized=?)"""
                args.append(tag)
            scope += ' AND (' + match + ')'
        offset,limit=max(0,int(offset)),min(100,max(1,int(limit)))
        with self.lock:
            roster = None
            local_rows = {}
            if libraries:
                local_metric, local_values = sorting.local(share_folder, recursive, web=True, history=history)
                model_metric, model_values = sorting.social(next(iter(libraries)), web=True)
                local_sql,params = self._local_candidates(libraries,kind,query,tags,share_titles_only,local_metric)
                if share_folder:
                    predicate, values = path_predicate(local_path('loc'), share_folder, recursive)
                    local_sql += f""" AND EXISTS(SELECT 1 FROM local_locations loc WHERE loc.entry=e.id
                        AND (loc.owner=lm.library OR (loc.owner IS NULL
                        AND loc.id=(SELECT min(b.id) FROM local_locations b WHERE b.entry=e.id)
                        AND NOT EXISTS(SELECT 1 FROM local_locations b WHERE b.entry=e.id AND b.owner=lm.library)))
                        AND {predicate})"""
                    params.extend(values)
                candidates = ((f'SELECT 0 local,c.id,MAX(saved.added_at) added,MAX(saved.seq) tie,{model_metric} metric'
                               if share_cards else 'SELECT DISTINCT 0 local,m.id,saved.added_at added,saved.seq tie,NULL metric')
                              + self._base() + ' WHERE ' + scope + (' GROUP BY c.id' if share_cards else '')
                              + ' UNION ALL SELECT 1,id,added,id,metric FROM (' + local_sql + ')')
                roster_args = [*model_values,*args,*local_values,*params]
                order = 'random()' if share_random else sorting.order('local,tie DESC')
                # Count and page the same narrow IDs without repeating the visibility filters.
                roster = self.db.execute(f"""
                    WITH candidates AS MATERIALIZED ({candidates}),
                         stats AS (SELECT COUNT(*) total FROM candidates)
                    SELECT local,id,metric,(SELECT total FROM stats) total FROM candidates
                    ORDER BY {order} LIMIT ? OFFSET (
                        SELECT CASE WHEN ? >= total THEN max(0,(total-1)/?)*? ELSE ? END FROM stats
                    )""", [*roster_args,limit,offset,limit,limit,offset]).fetchall()
                total = roster[0]['total'] if roster else 0
                if offset >= total: offset = max(0,(total-1)//limit)*limit
                local_rows = self._local_resources([r['id'] for r in roster if r['local']], libraries, share_folder, recursive)
                model_ids = [r['id'] for r in roster if not r['local']]
                if not model_ids:
                    rows = list(local_rows.values())
                    if share_cards:
                        rows = [sorting.annotate(dict(key=row['key'], source='local', author='', body='', media=[row]),record)
                                for record,row in zip(roster,rows)]
                    return dict(resources=rows,total=total,offset=offset)
                scope += (' AND c.id IN (' if share_cards else ' AND m.id IN (') + ','.join('?' for _ in model_ids) + ')'
                args.extend(model_ids)
            else:
                total=self.db.execute('SELECT COUNT(DISTINCT m.id)'+self._base()+' WHERE '+scope,args).fetchone()[0]
                if offset>=total:offset=max(0,(total-1)//limit)*limit
            tail = ' ORDER BY saved.seq' if share_cards else ' ORDER BY saved.seq DESC LIMIT ? OFFSET ?'
            tail_args = [] if share_cards else [limit, 0 if roster is not None else offset]
            entries=self.db.execute('SELECT DISTINCT m.id,m.native_id media_id,m.media_type,c.id content_id,'
                'c.native_id message_id,c.text,c.author,s.platform,s.scope,s.label,saved.seq,saved.added_at,'
                'tm.forward_title'+self._base(selected=roster is not None)+' LEFT JOIN telegram_messages tm ON tm.content=c.id WHERE '+
                scope+tail,[*args,*tail_args]).fetchall()
            if not entries:return {'resources':[],'total':total,'offset':offset}
            ids=[r['id'] for r in entries]
            preview_version = 'le.digest' if libraries else 'NULL'
            local_join = ' LEFT JOIN local_entries le ON le.id=ts.entry' if libraries else ''
            rows=self.db.execute('SELECT l.*,v.media_id,v.quality,v.extension,v.width,v.height,'
                f'{preview_version} preview_version,ts.entry local_entry,ts.local_location,ts.library,ts.url,ts.message_order'+self._base(selected=True)+
                ' LEFT JOIN telegram_saved ts ON ts.model_location=l.id'+local_join+' WHERE '+locations_scope+
                ' AND m.id IN ('+','.join('?' for _ in ids)+') ORDER BY v.width*v.height DESC,l.bytes DESC,l.id DESC',[*location_args,*ids]).fetchall()
            by_media={}
            for row in rows:by_media.setdefault(row['media_id'],[]).append(row)
            local_labels = self._local_labels(list(dict.fromkeys(
                r['local_entry'] for r in rows if r['local_entry']))) if local_tags else {}
            tag_keys=list(dict.fromkeys((r['platform'],r['message_id']) for r in entries if not r['scope']))
            labels_by_content={}
            if tag_keys and not share_cards:
                conditions=' OR '.join('(mt.platform=? AND mt.message_id=?)' for _ in tag_keys)
                tag_rows=self.db.execute('SELECT mt.platform,mt.message_id,t.name FROM catalog_message_tags mt JOIN catalog_tags t ON t.normalized=mt.tag WHERE '+conditions+' ORDER BY t.normalized',[part for key in tag_keys for part in key])
                for row in tag_rows:labels_by_content.setdefault((row['platform'],row['message_id']),[]).append(row['name'])
            resources=[]
            cards = {}
            for entry in entries:
                locations=[]
                for r in by_media[entry['id']]:
                    filename=Path(r['local_path']).name if r['local_path'] else f"{entry['message_id']}_{entry['media_id']}.{r['extension']}"
                    item = dict(id=r['legacy_job_id'] if r['legacy_job_id'] is not None else -r['id'],media_id=entry['media_id'],media_type=entry['media_type'],extension=r['extension'],state=r['state'],error=r['error'],bytes=r['bytes'],width=r['width'],height=r['height'],quality=r['quality'],output=r['output'],verification=r['verification'],filename=filename)
                    if r['local_entry']:
                        item.update(local_entry=r['local_entry'], preview_version=r['preview_version'], local_location=r['local_location'],
                                    library_id=r['library'], has_source=bool(r['url']), content_id=entry['content_id'])
                    locations.append(item)
                    if local_tags and r['local_entry']:
                        labels = local_labels.get(r['local_entry'], [])
                        labels_by_content.setdefault(entry['id'], {}).update(dict.fromkeys(labels))
                labels=labels_by_content.get((entry['platform'],entry['message_id']),[]) if not entry['scope'] else []
                if entry['platform'] == 'telegram':
                    labels = list(labels_by_content.get(entry['id'], {}))
                telegram = entry['platform'] == 'telegram'
                fallback = {'image': '图片', 'video': '视频'}.get(entry['media_type'], '媒体') if telegram else locations[0]['filename']
                key=[entry[k] for k in ('platform','message_id','media_type','media_id')]
                if entry['scope']:key.insert(1,entry['scope'])
                resource = dict(key=json.dumps(key,separators=(',',':')),platform=entry['platform'],
                    source_label=(entry['forward_title'] or '') if telegram else entry['label'],
                    message_id=entry['message_id'],media_id=entry['media_id'],media_type=entry['media_type'],
                    added_at=entry['added_at'],title=next((line.strip() for line in entry['text'].splitlines() if line.strip()),fallback),
                    author='' if telegram else entry['author'] or '',tags=labels,locations=locations)
                if share_titles_only:
                    resource['content_id'] = entry['content_id']
                resources.append(resource)
                if share_cards:
                    content = entry['content_id']
                    card = cards.setdefault(content, dict(key=f'content:{content}', source=entry['platform'],
                        author=(entry['forward_title'] if telegram else '') or entry['author'] or '',
                        body=entry['text'], media=[]))
                    order = next((r['message_order'] for r in by_media[entry['id']]
                                  if r['message_order'] is not None), entry['seq'])
                    card['media'].append((order, resource))
            if share_cards:
                for card in cards.values():
                    card['media'] = [resource for _, resource in sorted(card['media'], key=lambda pair: pair[0])]
                local_cards = {i:dict(key=row['key'], source='local', author='', body='', media=[row])
                               for i,row in local_rows.items()}
                resources = [sorting.annotate((local_cards if r['local'] else cards)[r['id']],r) for r in roster]
            elif roster is not None:
                modeled = dict(zip(ids, resources))
                resources = [(local_rows if r['local'] else modeled)[r['id']] for r in roster]
            return {'resources':resources,'total':total,'offset':offset}
