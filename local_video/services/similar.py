# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Bounded, on-demand visual comparisons. No paths are accepted from the UI."""
from itertools import combinations
from pathlib import Path
from threading import Lock

from PIL import Image
from ..images import read_image

SAMPLE_LIMIT = 120
PAIR_LIMIT = 30
HASH_SIDE = 8
MAX_DIFFERENCES = 9
MAX_CHANNEL_DELTA = 28
MAX_ASPECT_RATIO = 1.15


def signature(image):
    thumb = image.resize((HASH_SIDE+1,HASH_SIDE),Image.Resampling.LANCZOS).convert('L')
    bits = 0
    for y in range(HASH_SIDE):
        for x in range(HASH_SIDE):
            bits = (bits << 1) | (thumb.getpixel((x,y)) > thumb.getpixel((x+1,y)))
    return bits,image.resize((1,1),Image.Resampling.BOX).getpixel((0,0)),image.width/image.height


def distance(first,second):
    a,color,ratio = first
    b,other,aspect = second
    if (max(ratio,aspect)>MAX_ASPECT_RATIO*min(ratio,aspect)
            or max(abs(x-y) for x,y in zip(color,other))>MAX_CHANNEL_DELTA):
        return None
    diff = (a^b).bit_count()
    return diff if diff<=MAX_DIFFERENCES else None


class SimilarReview:
    def __init__(self,collection,libraries,cancel):
        self.collection,self.libraries,self.cancel = collection,libraries,cancel
        self.guard = Lock()
        with collection.lock,collection.db as db:
            db.execute("""CREATE TABLE IF NOT EXISTS similar_reviews(
               library TEXT, first TEXT, second TEXT, choice TEXT,
               PRIMARY KEY(library,first,second))""")

    def scan(self,p):
        if not self.guard.acquire(blocking=False):
            raise ValueError('图片扫描正在运行')
        try:
            return self._scan(self.libraries.get(p['library_id'])['id'])
        finally:
            self.guard.release()

    def _scan(self,library):
        c = self.collection
        entries = c.rows("""SELECT e.id,e.title,e.digest,e.bytes,
            (SELECT count(*) FROM local_memberships WHERE entry=e.id) refs
            FROM local_entries e JOIN local_memberships m ON e.id=m.entry
            WHERE m.library=? AND e.kind='image' AND NOT EXISTS (
            SELECT 1 FROM telegram_saved t WHERE t.library=m.library AND t.entry=e.id)
            ORDER BY e.added DESC,e.id DESC LIMIT ?""",(library,SAMPLE_LIMIT))
        records = []
        for entry in entries:
            if self.cancel.is_set():
                raise ValueError('已停止扫描')
            row = next((r for r in c.location_rows(entry['id']) if r['owner'] in (None,library)
                        and c.state(r)=='available'),None)
            if not row:
                continue
            try:
                with read_image(Path(row['path'])) as image:
                    fingerprint = signature(image)
                    width,height = image.size
            except (OSError,ValueError):
                continue
            if c.state(row)!='available':
                continue
            tags = [t['name'] for t in c.rows('SELECT name FROM local_tags WHERE entry=? ORDER BY normalized',(entry['id'],))]
            info = dict(id=entry['id'],title=entry['title'],width=width,height=height,size=entry['bytes'],
                        refs=entry['refs'],tags=tags,source='库内' if row['managed'] else '引用')
            records.append((entry['digest'],fingerprint,info))
        ignored = {(row['first'],row['second']) for row in c.rows('SELECT first,second FROM similar_reviews WHERE library=?',(library,))}
        pairs = []
        for (a,left,x),(b,right,y) in combinations(records,2):
            if a==b or tuple(sorted((a,b))) in ignored:
                continue
            diff = distance(left,right)
            if diff is not None:
                pairs.append((diff,x,y))
        pairs.sort(key=lambda row:row[0])
        return dict(scanned=len(records),skipped=len(entries)-len(records),total=len(pairs),
                    pairs=[[x,y] for _,x,y in pairs[:PAIR_LIMIT]])

    def mark(self,p):
        library = self.libraries.get(p['library_id'])['id']
        choice = p['choice']
        if choice not in ('versions','ignore','undo'):
            raise ValueError('只能标记、忽略或撤销')
        with self.collection.lock,self.collection.db as db:
            keys = [row[0] for row in db.execute("""SELECT e.digest FROM local_entries e
                JOIN local_memberships m ON e.id=m.entry WHERE m.library=? AND e.kind='image'
                AND e.id IN (?,?) ORDER BY e.digest""",(library,p['left'],p['right']))]
            if len(keys)!=2:
                raise ValueError('请重新扫描图片')
            if choice=='undo':
                db.execute('DELETE FROM similar_reviews WHERE library=? AND first=? AND second=?',(library,*keys))
            else:
                db.execute('INSERT OR REPLACE INTO similar_reviews VALUES(?,?,?,?)',(library,*keys,choice))
        return True
