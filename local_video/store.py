# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright (C) 2026 W2doingnothing
"""Persistent local queue, independent of the original Telegram archive."""
from dataclasses import asdict
import json
from pathlib import Path
import os
import sqlite3
import tempfile
import threading
import time


class Store:
    def __init__(self, path, defer_catalog=False):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.ignore_versions = {}
        self.likes_checkpoint_revision = 0
        self.db = sqlite3.connect(path, check_same_thread=False, timeout=15)
        self.db.row_factory = sqlite3.Row
        try:
            self._backup_before_catalog(path)
        except Exception:
            self.db.close()
            raise
        self.db.executescript('''
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS jobs (
                id INTEGER PRIMARY KEY, tweet_id TEXT NOT NULL, media_id TEXT NOT NULL,
                author TEXT NOT NULL, url TEXT NOT NULL, source TEXT NOT NULL,
                width INTEGER, height INTEGER, output TEXT NOT NULL, quality TEXT NOT NULL,
                state TEXT NOT NULL DEFAULT 'pending', error TEXT DEFAULT '',
                bytes INTEGER DEFAULT 0, sha256 TEXT DEFAULT '', updated REAL,
                verification TEXT DEFAULT '',
                UNIQUE(tweet_id, media_id, output, quality));
        ''')
        if 'verification' not in {row[1] for row in self.db.execute('PRAGMA table_info(jobs)')}:
            self.db.execute("ALTER TABLE jobs ADD COLUMN verification TEXT DEFAULT ''")
            self.db.commit()
        for column in ('local_path', 'relocation_source'):
            if column not in {row[1] for row in self.db.execute('PRAGMA table_info(jobs)')}:
                self.db.execute(f"ALTER TABLE jobs ADD COLUMN {column} TEXT DEFAULT ''")
                self.db.commit()
        if 'force_download' not in {row[1] for row in self.db.execute('PRAGMA table_info(jobs)')}:
            self.db.execute('ALTER TABLE jobs ADD COLUMN force_download INTEGER DEFAULT 0')
            self.db.commit()

        if 'x_account_id' not in {row[1] for row in self.db.execute('PRAGMA table_info(jobs)')}:
            self.db.execute("ALTER TABLE jobs ADD COLUMN x_account_id TEXT NOT NULL DEFAULT ''")
        columns = {row[1] for row in self.db.execute('PRAGMA table_info(jobs)')}
        for name, default in [('media_type','video'),('extension','mp4'),('tweet_text',''),('preview_url','')]:
            if name not in columns:
                self.db.execute(f"ALTER TABLE jobs ADD COLUMN {name} TEXT NOT NULL DEFAULT '{default}'")
        self.db.execute('CREATE TABLE IF NOT EXISTS ignored_tweets (tweet_id TEXT PRIMARY KEY, created REAL NOT NULL)')
        self.db.execute('CREATE TABLE IF NOT EXISTS x_likes_checkpoints (scope TEXT PRIMARY KEY, head TEXT NOT NULL)')
        self.db.execute('CREATE INDEX IF NOT EXISTS jobs_tweet_id ON jobs(tweet_id,id)')
        self.db.execute('CREATE INDEX IF NOT EXISTS jobs_state_id ON jobs(state,id)')
        self.db.execute('CREATE INDEX IF NOT EXISTS jobs_output_state ON jobs(output,state)')
        self.db.commit()

        from .catalog import Catalog
        self.catalog = Catalog(self.db, self.lock, defer=defer_catalog)
        from .resources import Resources
        self.resources = Resources(self.db,self.lock)
        from .removal import RemovalManager
        self.removal = RemovalManager(self)
        with self.lock, self.db:
            self.db.execute('''INSERT OR IGNORE INTO content_filters
                SELECT 'x',i.tweet_id,COALESCE((SELECT author FROM jobs WHERE tweet_id=i.tweet_id LIMIT 1),''),
                COALESCE((SELECT tweet_text FROM jobs WHERE tweet_id=i.tweet_id LIMIT 1),''),i.created,'ignored'
                FROM ignored_tweets i''')
        from .model import MediaModel
        self.model = MediaModel(self.db,self.lock)
        from .duplicate_links import DuplicateLinks
        self.duplicate_links = DuplicateLinks(self.db,self.lock)
        from .video_ratings import VideoRatings
        self.video_ratings = VideoRatings(self,None)
        from .watch_history import WatchHistory
        self.watch = WatchHistory(self)

    def _backup_before_catalog(self, path):
        """Snapshot a populated legacy DB before any schema additions.

        The application InstanceLock prevents concurrent startup. Publishing a
        completed temporary backup with an exclusive hard link also prevents an
        accidental second Store from replacing the one-time recovery snapshot.
        """
        if str(path) == ':memory:':
            return
        tables = {row[0] for row in self.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'jobs' not in tables or 'catalog_migrations' in tables:
            return
        if not self.db.execute('SELECT 1 FROM jobs LIMIT 1').fetchone():
            return
        source = Path(path).resolve()
        backup = source.with_name(source.name + '.pre-catalog-v1.bak')
        if backup.exists():
            return
        fd, temporary = tempfile.mkstemp(prefix=backup.name + '.', suffix='.tmp', dir=source.parent)
        os.close(fd)
        try:
            target = sqlite3.connect(temporary)
            try:
                self.db.backup(target, pages=500)
            finally:
                target.close()
            try:
                os.link(temporary, backup)
            except FileExistsError:
                # Another guarded startup already published a complete backup.
                pass
        finally:
            Path(temporary).unlink(missing_ok=True)

    def get_many(self, ids):
        ids = list(set(int(i) for i in ids))
        rows = []
        with self.lock:
            for start in range(0, len(ids), 500):
                batch = ids[start:start + 500]
                rows.extend(dict(r) for r in self.db.execute('SELECT * FROM jobs WHERE id IN (' + ','.join('?' for _ in batch) + ')', batch))
        return rows

    _resumable = "(state IN ('pending','paused','failed') OR force_download=1)"
    _not_ignored = "NOT EXISTS (SELECT 1 FROM ignored_tweets i WHERE i.tweet_id=jobs.tweet_id)"

    def resumable_outputs(self):
        with self.lock:
            return {row[0] for row in self.db.execute(
                'SELECT DISTINCT output FROM jobs WHERE ' + self._resumable + ' AND ' + self._not_ignored)}

    _automatic = "state IN ('pending','paused')"

    def has_automatic_jobs(self, output):
        path = str(Path(output).resolve())
        with self.lock:
            return self.db.execute(
                'SELECT 1 FROM jobs WHERE output=? AND ' + self._automatic +
                ' AND ' + self._not_ignored + ' LIMIT 1', (path,)).fetchone() is not None

    def runnable_ids(self, output=None, recheck=False, force_id=None, *, automatic=False):
        where, args = ("state='completed'" if recheck else self._resumable), []
        if automatic:
            where = self._automatic
        if force_id is not None:
            where, args = 'id=?', [force_id]
        elif output:
            where += ' AND output=?'
            args.append(str(Path(output).resolve()))
        if not recheck:
            where += " AND state!='media_ignored' AND " + self._not_ignored
        with self.lock:
            return [r[0] for r in self.db.execute('SELECT id FROM jobs WHERE ' + where + ' ORDER BY id', args)]

    def unfinished_page(self, offset=0, limit=100):
        with self.lock:
            return [dict(r) for r in self.db.execute("SELECT * FROM jobs WHERE state NOT IN ('completed','media_ignored') ORDER BY id DESC LIMIT ? OFFSET ?", (limit, offset))]

    def summary(self, output):
        with self.lock:
            counts = dict(self.db.execute('SELECT state,COUNT(*) FROM jobs GROUP BY state'))
            completed_output = self.db.execute("SELECT COUNT(*) FROM jobs WHERE state='completed' AND output=?", (str(Path(output).resolve()),)).fetchone()[0]
            active = [dict(r) for r in self.db.execute("SELECT * FROM jobs WHERE state='downloading' ORDER BY id DESC")]
            recent = [dict(r) for r in self.db.execute("SELECT * FROM jobs WHERE state='completed' ORDER BY id DESC LIMIT 3")]
        return counts, completed_output, active, recent

    def completed_for_output(self, output):
        with self.lock:
            return [dict(r) for r in self.db.execute("SELECT * FROM jobs WHERE output=? AND state='completed' ORDER BY id DESC", (str(Path(output).resolve()),))]

    def enqueue(self, video, output, quality, baseline=None, x_account_id=''):
        values = asdict(video)
        if video.media_type == "image":
            quality = "image"
        values.update(output=str(Path(output).resolve()), quality=quality, updated=time.time(), x_account_id=x_account_id)
        with self.lock, self.db:
            if baseline is not None and self.ignore_versions.get(video.tweet_id,0) != baseline.get(video.tweet_id,0):
                # Legacy ignore still queues newly discovered media for a later explicit continue.
                # Removed content must wait for a new scan, including newly discovered siblings.
                if self.db.execute('SELECT 1 FROM removal_items r JOIN jobs j ON j.id=r.job_id WHERE j.tweet_id=? LIMIT 1',(video.tweet_id,)).fetchone():
                    return None
            if self.is_ignored(video.tweet_id) or self.db.execute(
                """SELECT 1 FROM jobs WHERE tweet_id=? AND media_id=? AND media_type=? AND output=?
                   AND state='media_ignored' LIMIT 1""",
                (video.tweet_id, video.media_id, video.media_type, values['output'])).fetchone():
                return None
            linked = self.db.execute("""SELECT j.id FROM jobs j JOIN duplicate_links dl
                ON dl.origin_type='x' AND dl.origin_id=j.id
                WHERE j.tweet_id=? AND j.media_id=? AND j.media_type=? AND j.output=?
                AND j.state='completed' ORDER BY j.id LIMIT 1""",
                (video.tweet_id,video.media_id,video.media_type,values['output'])).fetchone()
            if linked:
                return linked['id']
            self.db.execute("UPDATE jobs SET state='pending',local_path='',relocation_source='',bytes=0,sha256='',verification='',error='' WHERE tweet_id=? AND media_id=? AND output=? AND quality=? AND state='removed'", (video.tweet_id,video.media_id,values['output'],quality))
            self.db.execute('''INSERT INTO jobs(tweet_id,media_id,author,url,source,width,height,output,quality,updated,media_type,extension,tweet_text,preview_url,x_account_id)
                VALUES(:tweet_id,:media_id,:author,:url,:source,:width,:height,:output,:quality,:updated,:media_type,:extension,:tweet_text,:preview_url,:x_account_id)
                ON CONFLICT(tweet_id,media_id,output,quality) DO UPDATE SET
                url=CASE WHEN jobs.state='downloading' OR (jobs.state!='failed' AND jobs.x_account_id!=''
                    AND jobs.x_account_id!=excluded.x_account_id) THEN jobs.url ELSE excluded.url END,
                updated=excluded.updated,
                x_account_id=CASE WHEN excluded.x_account_id!='' AND jobs.state NOT IN ('completed','downloading')
                    AND (jobs.x_account_id='' OR jobs.state='failed')
                    THEN excluded.x_account_id ELSE jobs.x_account_id END,
                state=jobs.state, tweet_text=CASE WHEN excluded.tweet_text!='' THEN excluded.tweet_text ELSE jobs.tweet_text END, preview_url=CASE WHEN excluded.preview_url!='' THEN excluded.preview_url ELSE jobs.preview_url END''', values)
            self.catalog.upsert(video.tweet_id, video.author, video.author_id, video.display_name, video.avatar_url)
            return self.db.execute('SELECT id FROM jobs WHERE tweet_id=? AND media_id=? AND output=? AND quality=?', (video.tweet_id, video.media_id, values['output'], quality)).fetchone()[0]

    def list(self):
        with self.lock:
            return [dict(row) for row in self.db.execute('SELECT * FROM jobs ORDER BY id DESC')]

    def recover(self):
        with self.lock, self.db:
            self.db.execute("UPDATE jobs SET state='paused' WHERE state='downloading'")

    def set_state(self, job_id, state, error='', **result):
        if state not in {'pending', 'downloading', 'paused', 'failed', 'completed'}:
            raise ValueError('invalid queue state')
        with self.lock, self.db:
            self.db.execute("UPDATE jobs SET state=?,error=?,bytes=?,sha256=?,verification=?,updated=? WHERE id=? AND state NOT IN ('removing','removed','media_ignored')", (state, error, result.get('bytes', 0), result.get('sha256', ''), result.get('verification', ''), time.time(), job_id))
            if state == 'completed':self.resources.record(job_id)

    def update_url(self, job_id, url):
        with self.lock, self.db:
            self.db.execute('UPDATE jobs SET url=? WHERE id=?', (url, job_id))

    def set_force(self, job_id, enabled):
        with self.lock, self.db:
            self.db.execute('UPDATE jobs SET force_download=? WHERE id=?', (int(enabled), job_id))

    def relocate(self, job_id, target, source):
        with self.lock, self.db:
            cursor = self.db.execute("UPDATE jobs SET local_path=?,relocation_source=?,updated=? WHERE id=? AND state='completed'", (str(Path(target).resolve()), str(Path(source).resolve()), time.time(), job_id))
            if cursor.rowcount != 1:
                raise RuntimeError('任务状态发生变化，已保留原视频')

    def finish_relocation(self, job_id):
        with self.lock, self.db:
            self.db.execute("UPDATE jobs SET relocation_source='' WHERE id=?", (job_id,))

    def close(self):
        with self.lock:
            self.db.close()

    def update_metadata(self, job_id, media):
        with self.lock, self.db:
            self.db.execute("UPDATE jobs SET tweet_text=CASE WHEN ?!='' THEN ? ELSE tweet_text END,preview_url=CASE WHEN ?!='' THEN ? ELSE preview_url END WHERE id=?", (media.tweet_text,media.tweet_text,media.preview_url,media.preview_url,job_id))
            row = self.db.execute('SELECT tweet_id,author FROM jobs WHERE id=?', (job_id,)).fetchone()
            if row:
                self.catalog.upsert(row['tweet_id'], row['author'], media.author_id, media.display_name, media.avatar_url)

    def tweet_rows(self, tweet_id):
        with self.lock:
            return [dict(r) for r in self.db.execute('SELECT * FROM jobs WHERE tweet_id=?', (tweet_id,))]

    def ignore_failed_media(self, job_id):
        with self.lock, self.db:
            row = self.db.execute("SELECT tweet_id,media_id,media_type,output FROM jobs WHERE id=? AND state='failed'", (job_id,)).fetchone()
            if not row or self.is_ignored(row['tweet_id']):
                raise ValueError('该媒体当前不在待处理的失败任务中')
            self.db.execute("""UPDATE jobs SET state='media_ignored',force_download=0,error=''
                WHERE tweet_id=? AND media_id=? AND media_type=? AND output=? AND state='failed'""", tuple(row))

    def is_ignored(self, tweet_id):
        with self.lock:
            return self.db.execute('SELECT 1 FROM ignored_tweets WHERE tweet_id=?',(str(tweet_id),)).fetchone() is not None

    def ignore_tweets(self, ids, ignored=True):
        ids = list(set(str(i) for i in ids))
        if any(not i.isascii() or not i.isdigit() or len(i)>30 for i in ids):
            raise ValueError('无效推文 ID')
        with self.lock, self.db:
            if ignored:
                self.db.executemany('INSERT OR IGNORE INTO ignored_tweets(tweet_id,created) VALUES(?,?)',[(i,time.time()) for i in ids])
                for i in ids:
                    row = self.db.execute('SELECT author,tweet_text FROM jobs WHERE tweet_id=? ORDER BY id DESC LIMIT 1',(i,)).fetchone()
                    self.db.execute("INSERT OR IGNORE INTO content_filters VALUES('x',?,?,?,?, 'ignored')",(i,row['author'] if row else '',row['tweet_text'] if row else '',time.time()))
            else:
                if any(self.db.execute("SELECT 1 FROM removal_items r JOIN jobs j ON j.id=r.job_id WHERE j.tweet_id=? AND r.status!='done' LIMIT 1",(i,)).fetchone() for i in ids):
                    raise ValueError('请先完成或重试移除，再取消过滤')
                deleted = self.db.executemany('DELETE FROM ignored_tweets WHERE tweet_id=?',[(i,) for i in ids])
                self.db.executemany("DELETE FROM content_filters WHERE platform='x' AND message_id=?",[(i,) for i in ids])
                if deleted.rowcount:
                    # The person may be restoring an older like behind the saved scan boundary.
                    self.db.execute('DELETE FROM x_likes_checkpoints')
                    self.likes_checkpoint_revision += 1
            for tid in ids:self.ignore_versions[tid]=self.ignore_versions.get(tid,0)+1

    def ignore_snapshot(self):
        with self.lock:return dict(self.ignore_versions)

    def load_likes_head(self, scope):
        with self.lock:
            row = self.db.execute('SELECT head FROM x_likes_checkpoints WHERE scope=?',
                                  (json.dumps(scope),)).fetchone()
            return self.likes_checkpoint_revision, json.loads(row['head']) if row else []

    def save_likes_head(self, scope, revision, head):
        with self.lock, self.db:
            if revision == self.likes_checkpoint_revision:
                self.db.execute('INSERT OR REPLACE INTO x_likes_checkpoints VALUES (?, ?)',
                                (json.dumps(scope), json.dumps(head)))

    def claim(self, job_id, force=False, baseline=None, *, failed_only=False):
        # Ignore and start share this transaction/lock. A successful claim may finish.
        with self.lock, self.db:
            if baseline is not None:
                row=self.db.execute('SELECT tweet_id FROM jobs WHERE id=?',(job_id,)).fetchone()
                if not row or self.ignore_versions.get(row[0],0)!=baseline.get(row[0],0):return False
            cursor = self.db.execute("""UPDATE jobs SET state='downloading',error='',
                force_download=CASE WHEN ? THEN 1 ELSE force_download END,updated=?
                WHERE id=? AND state NOT IN ('removed','removing','media_ignored')
                AND (?=0 OR state='failed') AND NOT EXISTS (SELECT 1 FROM ignored_tweets i WHERE i.tweet_id=jobs.tweet_id)
                AND (?=1 OR state!='completed' OR NOT EXISTS (
                    SELECT 1 FROM duplicate_links dl WHERE dl.origin_type='x' AND dl.origin_id=jobs.id))""",
                (int(force),time.time(),job_id,failed_only,int(force)))
            return cursor.rowcount==1

    def rows_for_tweets(self, ids):
        ids=list(set(str(i) for i in ids));rows=[]
        with self.lock:
            for start in range(0,len(ids),500):
                batch=ids[start:start+500]
                rows.extend(dict(r) for r in self.db.execute('SELECT * FROM jobs WHERE tweet_id IN ('+','.join('?' for _ in batch)+') ORDER BY id DESC',batch))
        return rows

    def tweet_count(self, ignored=False):
        with self.lock:
            if ignored:return self.db.execute('SELECT COUNT(*) FROM ignored_tweets').fetchone()[0]
            return self.db.execute("SELECT COUNT(DISTINCT tweet_id) FROM jobs WHERE state NOT IN ('completed','media_ignored') AND NOT EXISTS (SELECT 1 FROM ignored_tweets i WHERE i.tweet_id=jobs.tweet_id)").fetchone()[0]

    def tweet_page(self, offset=0, limit=100, ignored=False):
        with self.lock:
            if ignored:
                ids=[r[0] for r in self.db.execute('SELECT tweet_id FROM ignored_tweets ORDER BY created DESC,tweet_id DESC LIMIT ? OFFSET ?',(limit,offset))]
            else:
                ids=[r[0] for r in self.db.execute("SELECT tweet_id FROM jobs WHERE state NOT IN ('completed','media_ignored') AND NOT EXISTS (SELECT 1 FROM ignored_tweets i WHERE i.tweet_id=jobs.tweet_id) GROUP BY tweet_id ORDER BY MAX(id) DESC LIMIT ? OFFSET ?",(limit,offset))]
            grouped={i:[] for i in ids}
            for row in self.rows_for_tweets(ids):
                if row['state'] != 'media_ignored': grouped[row['tweet_id']].append(row)
            return [grouped[i] for i in ids if grouped[i]]
