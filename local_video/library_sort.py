# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Allowlisted card ordering shared by the desktop and LAN rosters."""
from dataclasses import dataclass
import hashlib
import json
from pathlib import PureWindowsPath

from .library_search import MODEL_PATH, normalized, path_predicate, local_path
from .local_import_files import _natural_name

FIELDS = ('added','modified','name','size','pages','read','duration','count','rating')


def setup_sort(db):
    def compare(a,b):
        first, second = _natural_name(a), _natural_name(b)
        return (first > second) - (first < second)
    db.create_collation('library_name',compare)
    db.create_function('library_path',1,normalized,deterministic=True)
    db.create_function('library_filename',1,lambda path: PureWindowsPath(path or '').name,deterministic=True)
    db.create_function('comic_public_id',1,lambda identifier:
        hashlib.sha256(f'local:{identifier}'.encode()).hexdigest()[:32],deterministic=True)
    db.create_aggregate('card_value',3,CardValue)
    db.executescript("""
        CREATE TEMP TABLE IF NOT EXISTS unavailable_media(
            source TEXT, identifier INTEGER, PRIMARY KEY(source,identifier));
        CREATE TABLE IF NOT EXISTS library_sort_preferences(
            library TEXT PRIMARY KEY, field TEXT NOT NULL, direction TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS library_file_info(
            path_key TEXT PRIMARY KEY, modified REAL, duration REAL);
    """)


class CardValue:
    """Count a media identity once, even if there are multiple copies/qualities."""
    def __init__(self):
        self.items = {}

    def step(self, field, key, value):
        self.field = field
        old = self.items.get(key)
        if old is None or (value is not None and value > old):
            self.items[key] = value

    def finalize(self):
        known = [v for v in self.items.values() if v is not None]
        if not known or (self.field in ('duration','size') and len(known) != len(self.items)):
            return None
        if self.field == 'rating':
            return round(sum(known) / len(known), 2)
        if self.field == 'modified':
            return max(known)
        return sum(known) or None


@dataclass(frozen=True)
class CardSort:
    field: str = 'added'
    direction: str = 'desc'

    def __post_init__(self):
        if self.field not in FIELDS or self.direction not in ('asc','desc'):
            raise ValueError('无效的媒体库排序')

    @classmethod
    def parse(cls, params):
        return cls(params.get('sort','added'),params.get('direction','desc'))

    def order(self, tie):
        if self.field == 'added':
            return f'added {self.direction},' + tie
        collate = ' COLLATE library_name' if self.field == 'name' else ''
        return f'metric IS NULL,metric{collate} {self.direction},added DESC,' + tie

    def annotate(self, item, row):
        if self.field not in ('added','name'):
            item['sort_info'] = dict(field=self.field, value=row['metric'])
        return item

    def local(self, folder='', recursive=True, *, web=False, history=None):
        """Use the aliases of the local card query or the single shared entry."""
        field = self.field
        if field == 'added':
            return 'NULL', []
        if field == 'name':
            title = "COALESCE(NULLIF(e.display_title,''),e.title)"
            return (title if web else f"MIN(COALESCE(NULLIF(g.title,''),{title}) COLLATE library_name)"), []
        if field == 'read' and web:
            return "(SELECT value FROM json_each(?) WHERE key=comic_public_id(e.id))", [json.dumps(history or {})]
        if field in ('pages','read'):
            value = "json_array_length(e.pages)" if field == 'pages' else 'e.read_at'
            expr = f"CASE WHEN e.kind='comic' THEN {value} END"
            return (expr if web else f'MAX({expr})'), []
        args = []
        if field in ('modified','duration'):
            clause, args = path_predicate(local_path('p'),folder,recursive)
            if not web:
                allowed = 'AND (p.owner IS NULL OR p.owner=m.library) AND (c.id IS NULL OR p.id=t.local_location)'
            else:
                allowed = 'AND (p.owner=lm.library OR p.owner IS NULL)'
            value = f"""(SELECT MAX(fi.{field}) FROM local_locations p
                LEFT JOIN library_file_info fi ON fi.path_key=library_path(p.path)
                WHERE p.entry=e.id {allowed} {'AND ' + clause if clause else ''})"""
            if field == 'duration':
                value = f"CASE WHEN e.kind='video' THEN {value} ELSE 0 END"
        elif field == 'rating':
            identity = "json_array('local',lm.library,e.id)" if web else """CASE WHEN mm.id IS NULL
                THEN json_array('local',m.library,e.id) ELSE json_array('telegram',m.library,mm.id) END"""
            value = f"(SELECT score FROM video_ratings WHERE key={identity})"
        else:
            value = '1' if field == 'count' else 'e.bytes'
        if web:
            return f'NULLIF({value},0)', args
        return f"card_value('{field}',e.id,{value})", args

    def social(self, library, *, web=False):
        field = self.field
        if field in ('added','pages','read'):
            return 'NULL', []
        path = MODEL_PATH if web else 'local_path'
        kind = 'm.media_type' if web else 'media_type'
        key = "m.id" if web else "media_type || ':' || media_id"
        if field == 'name':
            return f'MIN(library_filename({path}) COLLATE library_name)', []
        args = []
        if field == 'rating':
            if web:
                identity = """CASE WHEN s.platform='telegram' THEN json_array('telegram',?,m.id)
                    ELSE json_array('x',?,c.native_id,m.native_id) END"""
                args = [library,library]
            else:
                identity = "json_array('x',?,tweet_id,media_id)"
                args = [library]
            value = f"(SELECT score FROM video_ratings WHERE key={identity})"
        elif field in ('duration','modified'):
            value = f'(SELECT {field} FROM library_file_info WHERE path_key=library_path({path}))'
            if field == 'duration':
                value = f"CASE WHEN {kind}='video' THEN {value} ELSE 0 END"
        elif field == 'size':
            value = 'l.bytes' if web else 'bytes'
        else:
            value = '1'
        return f"card_value('{field}',{key},{value})",args
