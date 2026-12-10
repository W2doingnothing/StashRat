# SPDX-License-Identifier: GPL-2.0-only
"""A shuffle session over saved video records from selected libraries."""
from dataclasses import dataclass
import random
import secrets

from ..video_ratings import weighted_order, UNRATED_WEIGHT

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
        self._forecast_scores = None
        self._weighted_history = None
        self._cursor = 0
        self._seed = secrets.randbits(128)
        self._round = 0
        self._index = 0
        self._order = self._round_order(0)
        self._revision = secrets.token_hex(16)
        if self._has_scores():
            self._weighted_history = []
            self._weighted_step('current')

    def _has_scores(self):
        with self._ratings.lock:
            return bool(self._ratings.db.execute('SELECT 1 FROM video_ratings LIMIT 1').fetchone())

    def _score_map(self):
        with self._ratings.lock:
            return {row['key']:row['score'] for row in self._ratings.db.execute('SELECT * FROM video_ratings')}

    @staticmethod
    def _args(item, location=None):
        return (item.library_id,item.id if item.source=='x' else None,
                item.id if item.source=='local' else None,location)

    def _descriptor(self,item):
        if item not in self._identity_cache:
            try:
                self._identity_cache[item] = self._ratings.describe(*self._args(item))
            except ValueError:
                self._identity_cache[item] = {}
        return self._identity_cache[item]

    def _weight(self,index,scores):
        weights = [scores.get(self._descriptor(item).get('key'))
                   for item in self._items[index]]
        return max((UNRATED_WEIGHT if value is None else value for value in weights),default=0)

    def _history_start(self):
        if self._weighted_history is None:
            self._weighted_history = list(self._order[:self._index + 1])
            self._cursor = len(self._weighted_history) - 1

    def _draw(self,scores,previous=None,earlier=None):
        def weight(index):
            base = self._weight(index,scores)
            return base * (.12 if index==previous else .45 if index==earlier else 1)
        return next(iter(weighted_order(range(len(self._items)),weight,
                                         random.Random(secrets.randbits(128)))),None)

    def _recent_forecast(self,scores):
        if scores != self._forecast_scores:
            self._forecast = []
            self._forecast_scores = scores
        return self._forecast

    def upcoming(self):
        if self._weighted_history is not None:
            scores = self._score_map()
            forecast = self._recent_forecast(scores)
            history = self._weighted_history
            ahead = [index for index in history[self._cursor+1:] if self._weight(index,scores)]
            previous = history[-2:]
            while len(ahead) + len(forecast) < _PRELOAD_COUNT:
                tail = (previous + forecast)[-2:]
                index = self._draw(scores,tail[-1] if tail else None,tail[-2] if len(tail)>1 else None)
                if index is None:
                    break
                forecast.append(index)
            indices = (ahead + forecast)[:_PRELOAD_COUNT]
        else:
            if self._has_scores():
                return []
            scores = {}
            round_number, position, order = self._round, self._index, self._order
            indices = []
            for _ in range(min(_PRELOAD_COUNT,len(self._items)-1)):
                position += 1
                if position == len(order):
                    round_number += 1
                    position = 0
                    order = self._round_order(round_number)
                indices.append(order[position])
        return [[item for item in self._items[index]
                 if not scores or scores.get(self._descriptor(item).get('key')) != 0] for index in indices]

    def preload_candidates(self,revision):
        if revision != self._revision or self._played is None:
            return None
        return [[self._play_payload(item) for item in group] for group in self.upcoming()]

    def _weighted_step(self,direction):
        self._history_start()
        scores = self._score_map()
        forecast = self._recent_forecast(scores)
        history = self._weighted_history
        if direction=='previous':
            for index in range(self._cursor-1,-1,-1):
                if self._weight(history[index],scores):
                    self._cursor = index
                    break
        elif direction=='next':
            for index in range(self._cursor+1,len(history)):
                if self._weight(history[index],scores):
                    self._cursor = index
                    return
            next_index = (forecast.pop(0) if forecast else
                          self._draw(scores,history[-1] if history else None,
                                     history[-2] if len(history)>1 else None))
            if next_index is not None:
                history.append(next_index)
                if len(history)>_HISTORY_LIMIT:
                    del history[0]
                self._cursor = len(history)-1
        if not history or not self._weight(history[self._cursor],scores):
            forecast.clear()
            next_index = self._draw(scores)
            if next_index is not None:
                history.append(next_index)
                if len(history)>_HISTORY_LIMIT:
                    del history[0]
                self._cursor = len(history)-1

    def _shuffled(self, round_number):
        order = list(range(len(self._items)))
        random.Random(self._seed + round_number).shuffle(order)
        return order

    def _round_order(self, round_number):
        if len(self._items) <= 2:
            return self._shuffled(0)
        order = self._shuffled(round_number)
        # The adjustment only touches the first two positions, so the final
        # item of another round is reproducible without retaining its order.
        if round_number and order[0] == self._shuffled(round_number - 1)[-1]:
            order[0], order[1] = order[1], order[0]
        return order

    def _choices(self):
        if self._weighted_history is not None:
            if not self._weighted_history:
                return []
            choices = self._items[self._weighted_history[self._cursor]]
        else:
            choices = self._items[self._order[self._index]]
        scores = self._score_map()
        return [item for item in choices if not scores or scores.get(self._descriptor(item).get('key')) != 0]

    def step(self, direction):
        if direction not in ('current', 'next', 'previous'):
            raise ValueError('随机播放切换方向无效')
        count = len(self._items)
        if self._weighted_history is not None or self._has_scores():
            self._weighted_step(direction)
            display_index = self._cursor
            can_previous = self._cursor > 0
        else:
            if direction == 'next':
                if self._index + 1 == count:
                    self._round += 1
                    self._order = self._round_order(self._round)
                self._index = (self._index + 1) % count
            elif direction == 'previous' and count > 1:
                if self._index:
                    self._index -= 1
                elif self._round:
                    self._round -= 1
                    self._order = self._round_order(self._round)
                    self._index = count - 1
            display_index = self._index
            can_previous = count > 1 and bool(self._index or self._round)
        if direction != 'current':
            self._revision = secrets.token_hex(16)
            self._played = None
        choices = self._choices()
        if not choices:
            return None
        item = self._played if self._played in choices else choices[0]
        fresh = self._ratings.describe(*self._args(item,self._descriptor(item).get('location_id')))
        return dict(revision=self._revision, title=item.title, library=item.library,
                    index=display_index, count=max(count,display_index+1),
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
        self._history_start()
        if score==0:
            self._played = None
        return data

    def restore(self,identifier):
        self._ratings.restore(identifier)
        return True
