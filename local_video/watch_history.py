# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Private per-viewer observations. A reservation is never a view."""
import hashlib
import heapq
import json
import math
import random
import time

ROUND_SIZE = 100
RECENT_LIMIT = 50
SKIP_COOLDOWN = 24 * 3600
UNSEEN_FACTOR = 2.5
DESKTOP = 'desktop'


def scope_key(libraries):
    return hashlib.sha256(json.dumps(sorted(set(libraries))).encode()).hexdigest()


def media_key(store, source, identifier):
    with store.lock:
        if source == 'local':
            row = store.db.execute('SELECT digest FROM local_entries WHERE id=?', (identifier,)).fetchone()
        else:
            row = store.db.execute('SELECT sha256 FROM jobs WHERE id=?', (identifier,)).fetchone()
    return 'hash:' + row[0].lower() if row and row[0] else f'{source}:{identifier}'


class SessionHistory:
    """A guest session never writes viewing data to disk."""
    def __init__(self):
        self.clear(None)

    def clear(self,viewer):
        self.views, self.played, self.target = {},set(),None

    def snapshot(self,viewer,scope):
        return dict(reversed(self.views.items())),self.played,self.target

    def start(self,viewer,scope,target):
        self.played.clear()
        self.target = target

    def observe(self,viewer,key,watched,scope=None):
        _, was_watched = self.views.pop(key,(0,False))
        self.views[key] = (time.time(),watched or was_watched)
        if scope and not watched:
            self.played.add(key)


class WatchHistory:
    def __init__(self, store):
        self.db, self.lock = store.db, store.lock
        with self.lock:
            self.db.executescript("""
                CREATE TABLE IF NOT EXISTS lan_resume(
                    viewer TEXT, library TEXT, kind TEXT, media TEXT, position INTEGER, revision TEXT,
                    PRIMARY KEY(viewer,library,kind,media));
                CREATE TABLE IF NOT EXISTS video_views(
                    viewer TEXT, media TEXT, shown REAL, watched INTEGER, PRIMARY KEY(viewer,media));
                CREATE INDEX IF NOT EXISTS views_recent ON video_views(viewer,shown DESC);
                CREATE TABLE IF NOT EXISTS video_rounds(
                    viewer TEXT, scope TEXT, target INTEGER, PRIMARY KEY(viewer,scope));
                CREATE TABLE IF NOT EXISTS video_draws(
                    viewer TEXT, scope TEXT, media TEXT, PRIMARY KEY(viewer,scope,media));
            """)

    def clear(self, viewer):
        with self.lock, self.db:
            for table in ('video_views','video_rounds','video_draws','lan_resume'):
                self.db.execute(f'DELETE FROM {table} WHERE viewer=?', (viewer,))
        return True

    def observe(self, viewer, key, watched, scope=None):
        with self.lock, self.db:
            self.db.execute("""INSERT INTO video_views VALUES(?,?,?,?)
                ON CONFLICT(viewer,media) DO UPDATE SET
                    shown=CASE WHEN excluded.watched THEN shown ELSE excluded.shown END,
                    watched=max(watched,excluded.watched)""", (viewer,key,time.time(),int(watched)))
            if scope and not watched:
                self.db.execute('INSERT OR IGNORE INTO video_draws VALUES(?,?,?)', (viewer,scope,key))

    def snapshot(self, viewer, scope):
        with self.lock:
            views = {r[0]:(r[1],r[2]) for r in self.db.execute(
                'SELECT media,shown,watched FROM video_views WHERE viewer=? ORDER BY shown DESC',(viewer,))}
            played = {r[0] for r in self.db.execute(
                'SELECT media FROM video_draws WHERE viewer=? AND scope=?',(viewer,scope))}
            target = self.db.execute('SELECT target FROM video_rounds WHERE viewer=? AND scope=?',
                                     (viewer,scope)).fetchone()
        return views, played, target[0] if target else None

    def start(self, viewer, scope, target):
        with self.lock, self.db:
            self.db.execute('DELETE FROM video_draws WHERE viewer=? AND scope=?',(viewer,scope))
            self.db.execute('INSERT OR REPLACE INTO video_rounds VALUES(?,?,?)',(viewer,scope,target))


def draw(history, viewer, scope, scores, limit, *, reserved=(), exclude=(), recent=(), rng=random):
    """scores maps canonical content to its effective rating (None means unrated).
    Call while holding the queue lock. Only displayed frames advance the durable round.
    """
    from .video_ratings import UNRATED_WEIGHT
    pool = {k:v for k,v in scores.items() if v != 0}
    if not pool or limit <= 0:
        return []
    views, played, target = history.snapshot(viewer,scope)
    count = len(pool)
    held = set(reserved).intersection(pool) - played
    if target is None or len(played) >= target or not pool.keys() - played:
        if held:
            return []
        target = min(count,ROUND_SIZE) if any(v is not None for v in pool.values()) else count
        history.start(viewer,scope,target)
        played.clear()
    remaining = min(limit, target - len(played) - len(held))
    available = pool.keys() - played - held - set(exclude)
    if remaining <= 0 or not available:
        return []
    protected = list(dict.fromkeys([*recent,*list(views)[:RECENT_LIMIT]]))[:min(RECENT_LIMIT,count//2)]
    eligible = available.difference(protected)
    # Never release a protected item just to fill speculative slots.
    if not eligible and not held:
        eligible = {next(k for k in reversed(protected) if k in available)}
    now = time.time()

    def rank(key):
        score = pool[key]
        weight = score if score is not None else UNRATED_WEIGHT
        shown, watched = views.get(key, (0,False))
        # Existing ratings without viewing history are legacy data.
        if not watched and now-shown >= SKIP_COOLDOWN and (score is None or (shown and score > 2)):
            weight *= UNSEEN_FACTOR
        return -math.log(max(rng.random(), 1e-15)) / weight

    return heapq.nsmallest(remaining,eligible,key=rank)
