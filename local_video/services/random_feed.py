# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""A shuffle session over saved video records from selected libraries."""
from dataclasses import dataclass
from ..watch_history import DESKTOP, RECENT_LIMIT, draw, media_key, scope_key
import secrets

from ..video_ratings import UNRATED_WEIGHT

_HISTORY_LIMIT = 200
_PRELOAD_COUNT = 4


@dataclass(frozen=True)
class Video:
    source: str
    id: int
    title: str
    library: str
    keys: tuple
    library_id: str = ""


def saved_videos(store, selected):
    names = {item['id']: item['name'] for item in selected}
    outputs = {item['path']: item for item in selected}
    output_parameters = ','.join('?' for _ in outputs)
    library_parameters = ','.join('?' for _ in names)
    with store.lock:
        downloads = store.db.execute(f"""
            SELECT id, tweet_id, media_id, author, substr(tweet_text, 1, 160) AS tweet_text, output, sha256
            FROM jobs WHERE output IN ({output_parameters})
            AND state='completed' AND media_type='video'
            ORDER BY id
        """, tuple(outputs)).fetchall()
        local = store.db.execute(f"""
            SELECT e.id, e.display_title, e.title, e.digest, MIN(m.library) AS library
            FROM local_memberships m JOIN local_entries e ON e.id=m.entry
            WHERE m.library IN ({library_parameters}) AND e.kind='video'
            AND EXISTS (SELECT 1 FROM local_locations l WHERE l.entry=e.id AND l.directory=0)
            GROUP BY e.id
        """, tuple(names)).fetchall()
    for row in downloads:
        text = row['tweet_text'].strip().splitlines()
        title = text[0] if text else '@'+row['author'] if row['author'] else 'X 视频'
        keys = [('x', row['tweet_id'], row['media_id'])]
        if row['sha256']:
            keys.append(('hash', row['sha256'].lower()))
        yield Video('x', row['id'], title[:160], outputs[row['output']]['name'], tuple(keys), outputs[row['output']]['id'])
    for row in local:
        title = row['display_title'] or row['title'] or '本地视频'
        key = ('hash', row['digest'].lower()) if row['digest'] else ('local', row['id'])
        yield Video('local', row['id'], title[:160], names[row['library']], (key,), row['library'])


def unique_videos(videos):
    """Coalesce X variants and byte-identical local copies into queue entries."""
    items = list(videos)
    parents = list(range(len(items)))
    owners = {}

    def root(index):
        while parents[index] != index:
            parents[index] = parents[parents[index]]
            index = parents[index]
        return index

    for index, item in enumerate(items):
        for key in item.keys:
            original = root(owners.setdefault(key, index))
            parents[root(index)] = original
    groups = {}
    for index, item in enumerate(items):
        groups.setdefault(root(index), []).append(item)
    return list(groups.values())


class RandomFeed:
    def __init__(self, store, libraries, library_ids):
        if not library_ids:
            raise ValueError('请至少选择一个媒体库')
        with libraries.lock:
            selected = [libraries.get(identifier) for identifier in library_ids]
        self._items = unique_videos(saved_videos(store, selected))
        if not self._items:
            raise ValueError('所选媒体库没有已保存的视频')
        self._ratings = store.video_ratings
        if self._ratings.libraries is None:
            self._ratings.libraries = libraries
        self._identity_cache = {}
        self._played = None
        self._forecast = []
        self._score_revision = None
        self._unavailable = frozenset()
        self._pool = {}
        self._store = store
        self._scope = scope_key(library_ids)
        self._keys = [media_key(store, group[0].source, group[0].id) for group in self._items]
        self._indices = {key:i for i,key in enumerate(self._keys)}
        self._history = []
        self._cursor = -1
        self._pending = set()
        self._revision = secrets.token_hex(16)
        self._replay = False
        self._advance('current')

    @staticmethod
    def _args(item, location=None):
        return (item.library_id,item.id if item.source=='x' else None,
                item.id if item.source=='local' else None,location)

    def _descriptor(self, item, *, refresh=False):
        # A file event can change a location, but should not trigger a catalog-wide
        # re-query. Refresh the actual candidates before issuing any ticket.
        revision = getattr(self._store, 'files_revision', 0)
        cached = self._identity_cache.get(item)
        if cached is None or (refresh and cached[0] != revision):
            try:
                descriptor = self._ratings.describe(*self._args(item))
            except ValueError:
                descriptor = {}
            self._identity_cache[item] = (revision, descriptor)
            return descriptor
        return cached[1]

    def _scores(self):
        with self._ratings.lock:
            revision = self._ratings.score_revision
            unavailable = getattr(self._store, 'unavailable_media', frozenset())
            if revision == self._score_revision and unavailable == self._unavailable:
                return self._score_cache
            if revision != self._score_revision:
                self._score_cache = {row['key']:row['score'] for row in
                                     self._ratings.db.execute('SELECT key,score FROM video_ratings')}
        scores = self._score_cache
        previous = self._pool
        pool = {}
        for key, group in zip(self._keys, self._items):
            values = [scores.get(desc['key']) for item in group
                      if (item.source,item.id) not in unavailable and (desc := self._descriptor(item))]
            pool[key] = max(values,key=lambda v: UNRATED_WEIGHT if v is None else v,default=0)
        # Keep the already buffered order unless the candidate itself changed.
        self._forecast = [key for key in self._forecast if pool[key] != 0 and pool[key] == previous[key]]
        self._pool = pool
        self._score_revision = revision
        self._unavailable = unavailable
        return scores

    def _available(self,item):
        return (item.source,item.id) not in getattr(self._store,'unavailable_media',())

    def _next_batch(self, count):
        self._scores()
        if len(self._forecast) < count:
            recent = [self._keys[i] for i in reversed(self._history[-RECENT_LIMIT:])]
            reserved = self._pending.union(self._forecast)
            keys = draw(self._store.watch,DESKTOP,self._scope,self._pool,
                        count-len(self._forecast),reserved=reserved,recent=recent)
            self._forecast.extend(keys)
        return self._forecast[:count]

    def _advance(self,direction):
        self._scores()
        if direction=='current' and self._cursor >= 0:
            return
        delta = -1 if direction=='previous' else 1
        for pos in range(self._cursor+delta, len(self._history) if delta>0 else -1,delta):
            if self._pool[self._keys[self._history[pos]]] != 0:
                self._cursor = pos
                self._replay = True
                return
        if direction=='previous':
            return
        if not self._next_batch(1):
            # Failed decodes and rapid skips are transient, not durable observations.
            self._pending.clear()
            if not self._next_batch(1):
                return
        key = self._forecast.pop(0)
        self._pending.add(key)
        self._history.append(self._indices[key])
        if len(self._history)>_HISTORY_LIMIT:
            del self._history[0]
        self._cursor = len(self._history)-1
        self._replay = False

    def observe(self, watched):
        if not self._played or self._cursor < 0:
            return False
        key = self._keys[self._history[self._cursor]]
        if not self._replay or watched:
            self._store.watch.observe(DESKTOP,key,watched,None if self._replay else self._scope)
        self._pending.discard(key)
        return True

    def _group(self,index,scores):
        return [i for i in self._items[index] if self._available(i)
                and (desc := self._descriptor(i,refresh=True)) and scores.get(desc['key']) != 0]

    def upcoming(self):
        scores = self._scores()
        ahead = [i for i in self._history[self._cursor+1:] if self._pool[self._keys[i]] != 0]
        count = max(0,_PRELOAD_COUNT-len(ahead))
        if count:
            ahead.extend(self._indices[k] for k in self._next_batch(count))
        return [self._group(i,scores) for i in ahead[:_PRELOAD_COUNT]]

    def preload_candidates(self,revision):
        if revision != self._revision or self._played is None:
            return None
        return [[self._play_payload(item) for item in group] for group in self.upcoming()]

    def _choices(self):
        if self._cursor < 0:
            return []
        return self._group(self._history[self._cursor],self._scores())

    def step(self, direction):
        if direction not in ('current','next','previous'):
            raise ValueError('随机播放切换方向无效')
        self._advance(direction)
        display_index = self._cursor
        can_previous = self._cursor > 0
        count = sum(v != 0 for v in self._pool.values())
        if direction != 'current':
            self._revision = secrets.token_hex(16)
            self._played = None
        choices = self._choices()
        if not choices:
            return None
        item = self._played if self._played in choices else choices[0]
        fresh = self._ratings.describe(*self._args(item,self._descriptor(item).get('location_id')))
        return dict(revision=self._revision, title=item.title, library=item.library,
                    index=display_index, count=count,
                    canPrevious=can_previous, rating=fresh['rating'])

    def _play_payload(self,item):
        payload = dict(source=item.source,id=item.id)
        if item.source=='local' and (location := self._descriptor(item).get('location_id')):
            payload['location_id'] = location
        return payload

    def play(self, revision, issue):
        if revision != self._revision:
            raise ValueError('视频已切换')
        for item in self._choices():
            payload = self._play_payload(item)
            try:
                ticket = issue(payload)
            except (ValueError, OSError):
                if 'location_id' not in payload:
                    continue
                payload.pop('location_id')
                try:
                    ticket = issue(payload)
                except (ValueError,OSError):
                    continue
            self._played = item
            score = self._ratings.describe(*self._args(item,payload.get('location_id')))['rating']
            return {**ticket, 'library': item.library, 'rating':score}
        raise ValueError('视频文件不可用')

    def rate(self,revision,score):
        if revision != self._revision or self._played is None or self._played not in self._choices():
            raise ValueError('请先播放要评分的视频')
        item = self._played
        data = self._ratings.set_score(*self._args(item,self._descriptor(item).get('location_id')),score)
        if score==0:
            self._played = None
        return data

    def restore(self,identifier):
        self._ratings.restore(identifier)
        return True
