# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Persistent Telegram media downloads with verified, resumable staging."""
from contextlib import closing, nullcontext
from dataclasses import dataclass, field
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import stat
import threading
import time
from uuid import uuid4

from ..cloud_catalog import safe_filename
from ..auto_flatten import AutoFlatten, TELEGRAM_PLACEMENT_ERROR
from ..images import check_image, is_alias
from ..local_import_files import IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, selected_path
from ..transfer import Paused, file_hash
from ..playback_io import yield_to_playback
from .telegram_transport import TelegramTransportError


_FIELDS = ('peer_id', 'peer_title', 'message_id', 'media_id', 'group_id', 'title',
           'body', 'url', 'kind', 'extension', 'size', 'width', 'height', 'name',
           'sent_at', 'forward_id', 'forward_title', 'forward_url', 'avatar_key')
TASK_CARD_FIELDS = ('peer_title', 'name', 'body', 'sent_at', 'forward_title', 'forward_id', 'avatar_key', 'extension', 'width', 'height')
_IDENTITY_FIELDS = ('peer_id', 'message_id', 'media_id')
_CHECKPOINT_BYTES = 4 * 1024**2
_MOVABLE = "state IN ('paused', 'failed') AND root='' AND received=0 AND partial_digest='' AND digest=''"
_CONTROLS = {
    'pause': ('paused', ('queued', 'downloading', 'waiting', 'deferred')),
    'resume': ('queued', ('paused',)),
    'cancel': ('canceled', ('queued', 'downloading', 'waiting', 'deferred', 'paused', 'failed')),
    'retry': ('queued', ('failed', 'canceled')),
    'retry_failed': ('queued', ('failed',)),
    'ignore_failed_media': ('media_ignored', ('failed',)),
    'delete': ('canceled', ('queued', 'downloading', 'waiting', 'deferred', 'paused', 'failed', 'completed')),
}


class _DownloadError(ValueError):
    """A download failure whose message is safe to show in the desktop app."""


@dataclass
class _Transfer:
    received: int
    phase: str = "准备下载"
    speed: int = 0
    updated: float = 0
    cancel: threading.Event = field(default_factory=threading.Event)
    delete_partial: bool = False

    def check_cancel(self):
        if self.cancel.is_set():
            raise Paused('下载已暂停，进度已保留')


def task_card_keys(item):
    message_key = f"{item['peer_id']}:{item['message_id']}"
    group = item.get('group_id')
    card_key = f"{item['peer_id']}:post:{group}" if group else message_key
    return dict(message_key=message_key, media_key=f"{message_key}:{item['media_id']}", card_key=card_key)


class TelegramQueue:
    def __init__(self, store, libraries, transport, register, notify, media_limit=lambda: 0,
                 task_limit=lambda: 0, concurrency=lambda: 1):
        self.store = store
        self.libraries = libraries
        self.transport = transport
        self.register = register
        self.notify = notify
        self.media_limit = media_limit
        self.task_limit = task_limit
        self.concurrency = concurrency
        self.condition = threading.Condition()
        self.worker = None
        self.active = {}
        self.stopping = False
        self.window_paused = False
        with store.lock, store.db:
            store.db.execute("""CREATE TABLE IF NOT EXISTS telegram_download_backoff (
                id INTEGER PRIMARY KEY CHECK(id=1), retry_at REAL NOT NULL
            )""")
            existing_backoff = store.db.execute('SELECT retry_at FROM telegram_download_backoff WHERE id=1').fetchone()
            self.retry_at = existing_backoff[0] if existing_backoff else 0
            store.db.execute("""CREATE TABLE IF NOT EXISTS telegram_queue_hold (
                id INTEGER PRIMARY KEY CHECK(id=1)
            )""")
            self.manual_hold = bool(store.db.execute('SELECT 1 FROM telegram_queue_hold').fetchone())
            store.db.execute("""
                CREATE TABLE IF NOT EXISTS telegram_downloads (
                    id TEXT PRIMARY KEY, library_id TEXT NOT NULL,
                    peer_id TEXT NOT NULL, message_id TEXT NOT NULL, media_id TEXT NOT NULL,
                    payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
                    root TEXT NOT NULL DEFAULT '', filename TEXT NOT NULL,
                    total INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0,
                    partial_digest TEXT NOT NULL DEFAULT '', digest TEXT NOT NULL DEFAULT '',
                    error TEXT NOT NULL DEFAULT '', retry_at REAL NOT NULL DEFAULT 0,
                    UNIQUE (library_id, peer_id, message_id, media_id)
                )
            """)
            columns = {row[1] for row in store.db.execute('PRAGMA table_info(telegram_downloads)')}
            for column in ('resume_on_start', 'network_attempts'):
                if column not in columns:
                    store.db.execute(f'ALTER TABLE telegram_downloads ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0')
            if 'ignored' not in columns:
                store.db.execute('ALTER TABLE telegram_downloads ADD COLUMN ignored INTEGER NOT NULL DEFAULT 0')
            if 'card_key' not in columns:
                store.db.execute("ALTER TABLE telegram_downloads ADD COLUMN card_key TEXT NOT NULL DEFAULT ''")
                store.db.execute("""UPDATE telegram_downloads SET card_key=peer_id||':'||
                    CASE WHEN COALESCE(json_extract(payload,'$.group_id'),'') NOT IN ('',0)
                    THEN 'post:'||json_extract(payload,'$.group_id') ELSE message_id END""")
            store.db.execute('CREATE INDEX IF NOT EXISTS telegram_ignored_card ON telegram_downloads(library_id,card_key,ignored)')
            if 'auto_paused' not in columns:
                store.db.execute('ALTER TABLE telegram_downloads ADD COLUMN auto_paused INTEGER NOT NULL DEFAULT 0')
            if 'background' not in columns:
                store.db.execute('ALTER TABLE telegram_downloads ADD COLUMN background INTEGER NOT NULL DEFAULT 0')
            store.db.execute("""
                UPDATE telegram_downloads SET state='paused', auto_paused=1, resume_on_start=1, retry_at=0
                WHERE state IN ('queued', 'downloading', 'waiting', 'deferred')
            """)
            if 'hidden' not in columns:
                store.db.execute('ALTER TABLE telegram_downloads ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0')
            store.db.execute('CREATE INDEX IF NOT EXISTS telegram_download_state ON telegram_downloads(state)')

        self._job_versions = {}
        self._total_changes = -1
        self._cursor = None
        self._previous_active = set()
        self._data_version = None

    def changes(self, cursor):
        # Only a consumer holding the last token can apply a patch. A lost reply,
        # process restart or write from another connection requires a new snapshot.
        with self.condition, self.store.lock:
            db = self.store.db
            version = db.execute('PRAGMA data_version').fetchone()[0]
            reset = not cursor or cursor != self._cursor or version != self._data_version
            active = set(self.active)
            changed = active | self._previous_active
            # Job payloads are immutable after enqueue. Read only mutable card fields
            # on writes, without decoding all historical media or tracking writes via triggers.
            versions = self._job_versions
            if reset or self._total_changes != db.total_changes:
                versions = {row[0]: tuple(row)[1:] for row in db.execute(f'''
                    SELECT id,rowid,state,library_id,received,total,error,ignored,auto_paused,({_MOVABLE})
                    FROM telegram_downloads WHERE hidden=0 AND state!='canceled'
                ''')}
                if not reset:
                    changed.update(self._job_versions.keys() - versions.keys())
                    changed.update(key for key, value in versions.items()
                                   if value != self._job_versions.get(key))
            if not reset and not changed:
                self._total_changes = db.total_changes
                return dict(cursor=cursor, reset=False, jobs=[], removed=[])
            rows = self.list(visible_only=True, changed=None if reset else changed, with_order=True)
            removed = [] if reset else sorted(changed.difference(row['id'] for row in rows))
            self._job_versions = versions
            self._total_changes = db.total_changes
            self._previous_active = active
            self._data_version = version
            self._cursor = uuid4().hex
            return dict(cursor=self._cursor, reset=reset, jobs=rows, removed=removed)

    def _rows(self, sql, args=()):
        with self.store.lock:
            return [dict(row) for row in self.store.db.execute(sql, args)]

    def _write(self, sql, args=()):
        with self.store.lock, self.store.db:
            return self.store.db.execute(sql, args).rowcount

    @staticmethod
    def _payload(item):
        payload = {field: item.get(field) for field in _FIELDS}
        if not all(payload[field] not in (None, '') for field in _IDENTITY_FIELDS):
            raise ValueError('Telegram 媒体缺少来源标识')
        payload['size'] = int(payload['size'] or 0)
        if not 0 <= payload['size'] < 2**63:
            raise ValueError('Telegram 媒体大小无效')
        extension = str(payload['extension'] or '').lower().lstrip('.')
        if payload['kind'] == 'image' and extension in IMAGE_EXTENSIONS:
            return payload, extension
        if payload['kind'] == 'video' and extension in VIDEO_EXTENSIONS:
            return payload, extension
        raise ValueError('Telegram 媒体格式不受支持')

    def add(self, items, library_id, *, revive_canceled=True, retry_failed=False, background=False):
        library = self.libraries.get(library_id)
        records = []
        for item in items:
            payload, extension = self._payload(item)
            identifier = uuid4().hex
            name = safe_filename(str(payload['name'] or payload['title'] or 'Telegram'), extension)
            # The unique suffix gives staging and final files an unambiguous owner.
            filename = f'{identifier}-{Path(name).stem[:90]}.{extension}'
            records.append((identifier, library['id'], str(payload['peer_id']), str(payload['message_id']),
                            str(payload['media_id']), json.dumps(payload, ensure_ascii=False),
                            filename, payload['size'], task_card_keys(payload)['card_key']))
        with self.condition:
            if self.stopping:
                raise ValueError('Telegram 下载队列正在关闭')
            held = self.manual_hold or self.window_paused
            state = 'paused' if held else 'deferred' if self.task_limit() else 'queued'
            excluded, active_ids = self._exclude_active()
            with self.store.lock, self.store.db:
                count = self.store.db.executemany(f"""
                    INSERT INTO telegram_downloads
                    (id, library_id, peer_id, message_id, media_id, payload, filename, total, card_key, state, auto_paused, background)
                    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                    WHERE NOT EXISTS (SELECT 1 FROM telegram_downloads WHERE library_id=? AND card_key=?
                                      AND ignored=1 AND hidden=0 AND state!='canceled')
                    AND NOT EXISTS (SELECT 1 FROM telegram_scan_ignored_media WHERE library=? AND peer_id=? AND native_media=?)
                    ON CONFLICT(library_id,peer_id,message_id,media_id) DO UPDATE SET
                        state=excluded.state, auto_paused=excluded.auto_paused, background=excluded.background,
                        hidden=0, ignored=0, retry_at=0, error=''
                    WHERE {excluded} AND (
                        (? AND telegram_downloads.state='canceled') OR
                        (? AND telegram_downloads.state='failed' AND telegram_downloads.error!='超过单个媒体体积上限')
                    )
                """, [(*record, state, self.window_paused and not self.manual_hold, background, library_id, record[-1], library_id, record[2], f'{record[3]}:{record[4]}', *active_ids,
                       revive_canceled, retry_failed)
                       for record in records]).rowcount
            if count and not held:
                self._wake()
        if count:
            self.notify()
        return count

    def list(self, *, visible_only=False, changed=None, with_order=False):
        where = "WHERE hidden=0 AND state!='canceled'" if visible_only else ''
        args = ()
        if changed is not None:
            where += (" AND " if where else "WHERE ") + "id IN (SELECT value FROM json_each(?))"
            args = (json.dumps(list(changed)),)
        with self.condition:
            rows = self._rows(f'SELECT rowid AS queue_order, *, ({_MOVABLE}) AS movable FROM telegram_downloads {where} ORDER BY rowid DESC', args)
            now = time.monotonic()
            progress = {key:(t.received, t.phase, t.speed if now-t.updated < 2 else 0)
                        for key,t in self.active.items()}
        result = []
        for row in rows:
            item = json.loads(row['payload'])
            received, phase, speed = (progress.get(row['id']) if row['state'] == 'downloading' else None) or (row['received'], '', 0)
            result.append(dict(id=row['id'], title=item.get('title') or item.get('name') or 'Telegram 媒体',
                               kind=item['kind'], state=row['state'], error=row['error'], total=row['total'],
                               received=received, phase=phase, speed=speed, ignored=bool(row['ignored']), auto_paused=bool(row['auto_paused']),
                               can_move=bool(row['movable']) and not row['ignored'] and row['id'] not in progress,
                               library_id=row['library_id'], **task_card_keys({**row, 'group_id': item.get('group_id')}),
                               **{key:item[key] for key in TASK_CARD_FIELDS if key in item}))
            if with_order:
                result[-1]['queue_order'] = row['queue_order']
        return result

    def download_totals(self):
        with self.condition:
            rows = self._rows("""SELECT state,COUNT(*) count,
                COALESCE(SUM(MAX(0,total-received)),0) remaining, SUM(total<=0) unknown
                FROM telegram_downloads WHERE hidden=0 AND ignored=0 AND state!='canceled' GROUP BY state""")
            stats = {row['state']: row['count'] for row in rows}
            unfinished = [row for row in rows if row['state'] != 'completed']
            remaining = sum(row['remaining'] for row in unfinished)
            now = time.monotonic()
            speed = 0
            for identifier, transfer in self.active.items():
                if now - transfer.updated < 2:
                    speed += transfer.speed
                if checkpoint := self._rows("""SELECT total,received FROM telegram_downloads
                    WHERE id=? AND state='downloading' AND total>0""", (identifier,)):
                    remaining -= max(0, min(checkpoint[0]['total'], transfer.received) - checkpoint[0]['received'])
            return dict(states=stats, speed=speed, remaining=max(0, remaining),
                        unknown=sum(row['unknown'] for row in unfinished))

    def move_pending(self, source, destination, saved_media):
        """Retarget paused tasks that have no on-disk staging data."""
        with self.condition:
            if self.stopping:
                raise ValueError('Telegram 下载队列正在关闭')
            inactive, active_ids = self._exclude_active()
            rows = self._rows(f"""SELECT id, peer_id, message_id, media_id FROM telegram_downloads AS src
                WHERE library_id=? AND hidden=0 AND ignored=0 AND {_MOVABLE} AND {inactive}
                  AND NOT EXISTS (
                    SELECT 1 FROM telegram_downloads AS dst WHERE dst.library_id=?
                    AND ((dst.peer_id=src.peer_id AND dst.message_id=src.message_id AND dst.media_id=src.media_id)
                         OR (dst.card_key=src.card_key AND dst.ignored=1 AND dst.hidden=0 AND dst.state!='canceled'))
                  )""", (source, *active_ids, destination))
            saved = {peer: saved_media(destination, peer) for peer in {row['peer_id'] for row in rows}}
            with self.store.lock, self.store.db:
                count = self.store.db.executemany('UPDATE telegram_downloads SET library_id=?, auto_paused=0 WHERE id=?',
                    [(destination, row['id']) for row in rows
                     if f"{row['message_id']}:{row['media_id']}" not in saved[row['peer_id']]]).rowcount
        if count:
            self.notify()
        return count

    def preview_job(self, identifier):
        rows = self._rows("""SELECT library_id, peer_id, message_id, media_id, payload, state, digest
                             FROM telegram_downloads WHERE id=?""", (identifier,))
        if not rows:
            return None
        job = rows[0]
        item = json.loads(job['payload'])
        item.update({key: job[key] for key in _IDENTITY_FIELDS})
        return job, item

    def states(self, library, peer, *, include_canceled=False):
        return {(row['message_id'], row['media_id']): row['state'] for row in self._rows(
            """SELECT message_id,media_id,state FROM telegram_downloads
               WHERE library_id=? AND peer_id=? AND (? OR state!='canceled')""",
            (library, peer, include_canceled))}

    def avatar_item(self, key):
        rows = self._rows("""SELECT payload FROM telegram_downloads
            WHERE json_extract(payload,'$.avatar_key')=? ORDER BY rowid DESC LIMIT 1""", (key,))
        return json.loads(rows[0]['payload']) if rows else None

    def busy(self):
        with self.condition:
            return bool(self.active) or bool(self._rows("""
                SELECT 1 FROM telegram_downloads WHERE state IN ('queued', 'waiting', 'deferred') LIMIT 1
            """))

    def pause_for_storage(self, library):
        """Pause just this library in one transaction, preserving partial files."""
        with self.condition:
            targets = set()
            if self.active:
                marks = ','.join('?' for _ in self.active)
                targets = {row['id'] for row in self._rows(
                    f"SELECT id FROM telegram_downloads WHERE library_id=? AND id IN ({marks})",
                    (library, *self.active))}
            changed = self._write("""UPDATE telegram_downloads SET state='paused', auto_paused=0,
                resume_on_start=0, retry_at=0 WHERE library_id=?
                AND state IN ('queued','waiting','downloading','deferred')""", (library,))
            for identifier in targets:
                self.active[identifier].cancel.set()
            self.condition.notify_all()
        if changed:
            self.notify()
        return targets

    def has_active(self, ids):
        with self.condition:
            return not self.active.keys().isdisjoint(ids)

    def _exclude_active(self):
        ids = tuple(self.active)
        return ('id NOT IN (' + ','.join('?' for _ in ids) + ')', ids) if ids else ('1', ())

    def _ignore_cards(self, ids, ignored):
        if not ids or len(ids) > 500:
            raise ValueError('请选择要修改的电报任务')
        marks = ','.join('?' for _ in ids)
        with self.condition, self.store.lock, self.store.db as db:
            if self.stopping:
                return False
            group = f"""(library_id,card_key) IN (SELECT library_id,card_key FROM telegram_downloads
                        WHERE id IN ({marks}) AND hidden=0 AND state!='canceled')"""
            if ignored:
                active = db.execute(f"SELECT id FROM telegram_downloads WHERE {group} AND state='downloading'", ids).fetchall()
                db.execute(f"""UPDATE telegram_downloads SET state='paused',auto_paused=0,resume_on_start=0
                               WHERE {group} AND state IN ('downloading','queued','deferred','waiting','paused')""", ids)
                for row in active:
                    if transfer := self.active.get(row['id']):
                        transfer.cancel.set()
            db.execute(f"UPDATE telegram_downloads SET ignored=? WHERE {group} AND hidden=0 AND state!='canceled'",
                       [int(ignored), *ids])
            self.condition.notify_all()
        self.notify()
        return True

    def _control_all(self, action, *, report, persist_hold=False):
        """Commit the queue hold and its eligible rows together, without decoding payloads."""
        pausing = action == 'pause'
        target, previous = _CONTROLS[action]
        if not pausing and self.task_limit():
            target = 'deferred'
        marks = ','.join('?' for _ in previous)
        states = f'state IN ({marks})'
        if pausing:
            states += " OR (state='paused' AND auto_paused=1)"
        where = f"hidden=0 AND ignored=0 AND ({states})"
        with self.condition:
            if self.stopping:
                return [] if report else False
            with self.store.lock, self.store.db as db:
                if persist_hold:
                    db.execute('INSERT OR IGNORE INTO telegram_queue_hold VALUES (1)' if pausing
                               else 'DELETE FROM telegram_queue_hold')
                if report:
                    changed = self._rows(f"""SELECT library_id,peer_id,message_id,media_id
                        FROM telegram_downloads WHERE {where} ORDER BY rowid""", previous)
                active = []
                if pausing and self.active:
                    slots = ','.join('?' for _ in self.active)
                    active = self._rows(f"SELECT id FROM telegram_downloads WHERE {where} AND id IN ({slots})",
                                        (*previous, *self.active))
                count = db.execute(f"""UPDATE telegram_downloads SET state=?, auto_paused=0,
                    resume_on_start=0, network_attempts=0, error='', retry_at=0 WHERE {where}""",
                    (target, *previous)).rowcount
            if persist_hold:
                self.manual_hold = pausing
            for row in active:
                self.active[row['id']].cancel.set()
            if count:
                if pausing:
                    self.condition.notify_all()
                else:
                    self._wake()
        if count:
            self.notify()
        if report:
            return [dict(library_id=row['library_id'], media_key=task_card_keys(row)['media_key'])
                    for row in changed]
        return bool(count)

    def control(self, action, ids=None, *, delete_partial=True, report=False):
        if ids is None and action in ('pause','resume'):
            return self._control_all(action, report=report)
        if action in ('ignore','unignore'):
            return self._ignore_cards(ids, action == 'ignore')
        if action == 'ignore_failed_media' and (not ids or len(ids) != 1):
            raise ValueError('请选择一个失败的媒体')
        if action not in _CONTROLS:
            raise ValueError('Telegram 下载操作无效')
        target, previous = _CONTROLS[action]
        if target == 'queued' and self.task_limit():
            target = 'deferred'
        ids = None if ids is None else set(ids)
        changed = []
        with self.condition:
            if self.stopping:
                return [] if report else False
            if ids is None:
                rows = self._rows('SELECT * FROM telegram_downloads WHERE hidden=0')
            else:
                rows = []
                keys = tuple(ids)
                for start in range(0, len(keys), 500):
                    batch = keys[start:start + 500]
                    marks = ','.join('?' for _ in batch)
                    rows.extend(self._rows(f'SELECT * FROM telegram_downloads WHERE hidden=0 AND id IN ({marks})', batch))
            for row in rows:
                identifier = row['id']
                transfer = self.active.get(identifier)
                pending_pause = action == 'pause' and row['state'] == 'paused' and row['auto_paused']
                if row['hidden'] or (row['state'] not in previous and not pending_pause) or ids is not None and identifier not in ids:
                    continue
                if row['ignored'] and action != 'delete':
                    continue
                if action == 'delete' and row['state'] == 'completed':
                    self._write('UPDATE telegram_downloads SET hidden=1 WHERE id=?', (identifier,))
                    changed.append(row)
                    continue
                if row['state'] == 'canceled' and transfer:
                    continue
                if action == 'ignore_failed_media':
                    self._write("""UPDATE telegram_downloads SET state='media_ignored',hidden=1,
                        auto_paused=0,resume_on_start=0,retry_at=0,error='' WHERE id=? AND state='failed'""", (identifier,))
                    changed.append(row)
                    continue
                self._write("""
                    UPDATE telegram_downloads SET state=?, auto_paused=0, resume_on_start=0, network_attempts=0, error='', retry_at=0 WHERE id=?
                """, (target, identifier))
                if target == 'canceled':
                    if transfer:
                        transfer.delete_partial = delete_partial
                    elif delete_partial:
                        self._discard_partial(row)
                if transfer and target in ('paused', 'canceled'):
                    transfer.cancel.set()
                changed.append(row)
            if changed and action != 'ignore_failed_media':
                self._wake()
        if changed:
            self.notify()
        if report:
            return [dict(library_id=row['library_id'], media_key=task_card_keys(row)['media_key'])
                    for row in changed]
        return bool(changed)

    def _wake(self):
        if self.worker is None:
            self.worker = threading.Thread(target=self._run, name='x2lt-telegram', daemon=True)
            self.worker.start()
        self.condition.notify_all()

    def refresh_concurrency(self):
        with self.condition:
            self.condition.notify_all()

    def set_download_window(self, enabled, opened):
        with self.condition:
            self.window_paused = enabled and not opened
            if not self.window_paused:
                return
            changed = self._write("""UPDATE telegram_downloads SET state='paused', auto_paused=1, retry_at=0
                                     WHERE state IN ('queued','waiting','downloading','deferred')""")
            if changed:
                for transfer in self.active.values():
                    transfer.cancel.set()
        if changed:
            self.notify()

    def resume_scheduled(self, *, background_only=False):
        with self.condition:
            if self.stopping or self.window_paused or self.manual_hold:
                return
            state = 'deferred' if self.task_limit() else 'queued'
            changed = self._write("""UPDATE telegram_downloads SET state=?, auto_paused=0, resume_on_start=0
                                     WHERE state='paused' AND auto_paused=1 AND hidden=0 AND ignored=0 AND (?=0 OR background=1 OR resume_on_start=1)""",
                                  (state, background_only))
            if changed or self._rows("SELECT 1 FROM telegram_downloads WHERE state='deferred' LIMIT 1"):
                self._wake()
        if changed:
            self.notify()

    def set_manual_hold(self, held, *, report=False):
        return self._control_all('pause' if held else 'resume', report=report, persist_hold=True)

    def close(self):
        with self.condition:
            if not self.stopping:
                self.stopping = True
                self._write("""UPDATE telegram_downloads SET state='paused', auto_paused=1, resume_on_start=1, retry_at=0
                               WHERE state IN ('queued', 'waiting', 'downloading', 'deferred')""")
            for transfer in self.active.values():
                transfer.cancel.set()
            self.condition.notify_all()
            worker = self.worker
        if worker is not None:
            worker.join(timeout=.1)
        return worker is None or not worker.is_alive()

    def _run(self):
        while True:
            with self.condition:
                if self.stopping:
                    if self.active:
                        self.condition.wait()
                        continue
                    self.worker = None
                    return
                if len(self.active) >= min(8, max(1, self.concurrency())):
                    self.condition.wait()
                    continue
                self._admit()
                now = time.time()
                excluded, ids = self._exclude_active()
                rows = self._rows(f"""SELECT * FROM telegram_downloads
                    WHERE state IN ('queued', 'waiting') AND {excluded}
                    ORDER BY CASE WHEN state='waiting' AND retry_at>? THEN retry_at ELSE 0 END,
                             rowid LIMIT 1""", (*ids, now))
                if not rows:
                    if self.active:
                        self.condition.wait()
                        continue
                    self.worker = None
                    return
                row = rows[0]
                retry_at = max(self.retry_at, row['retry_at'] if row['state'] == 'waiting' else 0)
                if retry_at > now:
                    self.condition.wait(min(60, retry_at - now))
                    continue
                identifier = row['id']
                transfer = _Transfer(row['received'])
                self.active[identifier] = transfer
                self._write("UPDATE telegram_downloads SET state='downloading', error='' WHERE id=?", (identifier,))
                threading.Thread(target=self._run_job, args=(row, transfer), name='stashrat-telegram-file',
                                 daemon=True).start()

    def _run_job(self, row, transfer):
        identifier = row['id']
        try:
            self.notify()
            self._download(row, transfer)
        except Paused as exc:
            self._settle(identifier, 'paused', str(exc))
        except _DownloadError as exc:
            self._settle(identifier, 'failed', str(exc))
        except Exception as exc:
            seconds = getattr(exc, 'seconds', None)
            if isinstance(seconds, (int, float)) and 0 < seconds < math.inf:
                with self.condition:
                    retry_at = time.time() + seconds
                    if retry_at > self.retry_at:
                        self.retry_at = retry_at
                        self._write('REPLACE INTO telegram_download_backoff VALUES (1, ?)', (self.retry_at,))
                    self._settle(identifier, 'waiting', 'Telegram 限流，等待后重试', self.retry_at)
            elif (isinstance(exc, TelegramTransportError) and exc.code in ('network', 'timeout')
                  and row['network_attempts'] < 3):
                attempt = row['network_attempts'] + 1
                with self.condition:
                    self._write("""UPDATE telegram_downloads SET state='waiting',network_attempts=?,
                        error=?,retry_at=? WHERE id=? AND state='downloading'""",
                        (attempt, f'网络中断，等待重试（{attempt}/3）', time.time() + 2 ** attempt, identifier))
            elif isinstance(exc, TelegramTransportError):
                self._settle(identifier, 'failed', str(exc))
            else:
                self._settle(identifier, 'failed', 'Telegram 下载或入库失败，请检查连接和媒体库后重试')
        finally:
            with self.condition:
                try:
                    if transfer.delete_partial:
                        canceled = self._rows("SELECT * FROM telegram_downloads WHERE id=? AND state='canceled'", (identifier,))
                        if canceled:
                            self._discard_partial(canceled[0])
                finally:
                    del self.active[identifier]
                    self.condition.notify_all()
            self.notify()

    def _admit(self):
        limit = self.task_limit()
        with self.store.lock, self.store.db as db:
            slots = 500
            if limit:
                active = db.execute("""SELECT count(*) FROM telegram_downloads
                                       WHERE state IN ('queued','downloading','waiting')""").fetchone()[0]
                slots = min(500, max(0, limit - active))
            if slots:
                db.execute("""UPDATE telegram_downloads SET state='queued' WHERE id IN (
                    SELECT id FROM telegram_downloads WHERE state='deferred' ORDER BY rowid LIMIT ?)""",
                           (slots,))

    def _settle(self, identifier, state, error, retry_at=0):
        with self.condition:
            self._write("""
                UPDATE telegram_downloads SET state=?, error=?, retry_at=?
                WHERE id=? AND state='downloading'
            """, (state, error, retry_at, identifier))

    def _check_backoff(self, identifier):
        with self.condition:
            if self.retry_at > time.time():
                self._settle(identifier, 'waiting', 'Telegram 限流，等待后重试', self.retry_at)
                raise Paused('Telegram 限流，已保存下载进度')

    def _paths(self, row, create=False):
        library = self.libraries.get(row['library_id'])
        try:
            root = selected_path(library['path'])
        except (OSError, ValueError) as exc:
            raise Paused('媒体库目录不可用，请恢复后继续') from exc
        if not root.is_dir():
            raise Paused('媒体库目录不可用，请恢复后继续')
        if row['root'] and root != Path(row['root']):
            raise Paused('媒体库路径已更改，请恢复原路径后继续')
        directory = root / 'Telegram'
        if is_alias(directory):
            raise _DownloadError('Telegram 下载目录不能为链接或目录联接')
        if create:
            directory.mkdir(exist_ok=True)
        if not directory.is_dir() or selected_path(directory) != directory:
            raise _DownloadError('Telegram 下载目录不可用')
        filename = row['filename']
        if Path(filename).name != filename or not filename.startswith(row['id'] + '-'):
            raise _DownloadError('Telegram 下载文件名无效')
        final = directory / filename
        return root, final, final.with_suffix(final.suffix + '.part')

    @staticmethod
    def _artifact(path):
        if is_alias(path):
            raise _DownloadError('Telegram 下载文件不能为链接或目录联接')
        try:
            info = path.lstat()
        except FileNotFoundError:
            return None
        if not stat.S_ISREG(info.st_mode):
            raise _DownloadError('Telegram 下载路径存在非普通文件')
        return info

    def _discard_partial(self, row):
        if not row['root']:
            return
        try:
            _, _, part = self._paths(row)
            info = self._artifact(part)
            if info and info.st_nlink == 1:
                part.unlink()
        except (OSError, ValueError, Paused):
            return
        self._write("""
            UPDATE telegram_downloads SET received=0, partial_digest='' WHERE id=?
        """, (row['id'],))
        self.libraries.invalidate_capacity(row['library_id'])

    def _download(self, row, transfer):
        item = json.loads(row['payload'])
        identifier = row['id']
        limit = self.media_limit()
        if limit and max(row['total'], row['received']) > limit:
            raise _DownloadError('超过单个媒体体积上限')
        root, final, part = self._paths(row, create=True)
        with self.libraries.lease(part) as lease:
            if lease.library_id != row['library_id']:
                raise Paused('目标媒体库已更改，请恢复后继续')
            transfer.check_cancel()
            self._write('UPDATE telegram_downloads SET root=? WHERE id=?', (str(root), identifier))
            existing_final = self._artifact(final)
            if row['digest'] and existing_final:
                transfer.phase = '校验已保存文件'
                if final.stat().st_size != row['total'] or file_hash(final, transfer.cancel) != row['digest']:
                    raise _DownloadError('已保存的 Telegram 文件与校验记录不符')
                size, digest = row['total'], row['digest']
                promote = False
            else:
                if existing_final:
                    raise _DownloadError('Telegram 目标文件已存在')
                if row['digest'] and self._artifact(part) is None:
                    self._write("""
                        UPDATE telegram_downloads SET received=0, partial_digest='', digest='' WHERE id=?
                    """, (identifier,))
                    row = {**row, 'received': 0, 'partial_digest': '', 'digest': ''}
                size, digest = self._receive(row, item, part, lease, transfer, limit)
                promote = True
                if item['kind'] == 'image':
                    try:
                        check_image(part, 'jpg' if final.suffix == '.jpeg' else final.suffix[1:])
                    except ValueError as exc:
                        raise _DownloadError('Telegram 图片无法解码或格式无效') from exc
            with self.condition:
                transfer.check_cancel()
                if promote:
                    self._write("UPDATE telegram_downloads SET digest=?, total=? WHERE id=?", (digest, size, identifier))
                    self._promote(part, final)
                elif self._same_file(part, final):
                    part.unlink()
                self.register({**item, 'id': identifier, 'library_id': row['library_id']}, final, digest)
                self._write("""
                    UPDATE telegram_downloads SET state='completed', received=?, error='', retry_at=0 WHERE id=?
                """, (size, identifier))
            library = self.libraries.get(row['library_id'])
            if library.get('auto_flatten'):
                try:
                    AutoFlatten(self.store).place_download(library, 'telegram', identifier, transfer.cancel,
                                                           lambda event: self.notify())
                except Exception:
                    self._write("UPDATE telegram_downloads SET error=? WHERE id=?",
                                (TELEGRAM_PLACEMENT_ERROR, identifier))

    @staticmethod
    def _same_file(part, final):
        first, second = TelegramQueue._artifact(part), TelegramQueue._artifact(final)
        return first and second and os.path.samestat(first, second)

    @staticmethod
    def _promote(part, final):
        if not TelegramQueue._artifact(part):
            raise _DownloadError('Telegram 暂存文件不存在')
        if os.name == 'nt':
            # Windows rename refuses to overwrite an existing destination.
            part.rename(final)
        else:
            # Unix rename can replace a file that arrived after the existence check.
            os.link(part, final)
            part.unlink()

    def _receive(self, row, item, part, lease, transfer, limit=0):
        offset, total = row['received'], row['total']
        previous = self._artifact(part)
        if previous and previous.st_nlink != 1:
            raise _DownloadError('Telegram 暂存文件不能为硬链接')
        if offset and (previous is None or previous.st_size < offset):
            raise _DownloadError('Telegram 暂存文件缺失或不完整，请取消后重试')
        if total:
            transfer.phase = "检查可用空间"
            lease.reserve(total - offset, stop=transfer.cancel)
        digest = sha256()
        last_report = time.monotonic()
        reported_bytes = offset
        received = saved = offset
        with part.open('r+b' if previous else 'xb') as output:
            if previous and not os.path.samestat(previous, os.fstat(output.fileno())):
                raise _DownloadError('Telegram 暂存文件已被替换')
            if offset:
                transfer.phase = '校验已有断点'
            while output.tell() < offset:
                transfer.check_cancel()
                chunk = output.read(min(_CHECKPOINT_BYTES, offset - output.tell()))
                if not chunk:
                    raise _DownloadError('Telegram 暂存文件无法校验')
                digest.update(chunk)
            if offset and digest.hexdigest() != row['partial_digest']:
                raise _DownloadError('Telegram 暂存文件校验失败，请取消后重试')
            output.truncate(offset)
            try:
                transfer.check_cancel()
                if not total or offset < total:
                    transfer.phase = "等待媒体数据"
                    chunks = iter(self.transport.chunks(item, offset, cancel=transfer.cancel))
                    with closing(chunks) if hasattr(chunks, 'close') else nullcontext():
                        while True:
                            transfer.check_cancel()
                            self._check_backoff(row['id'])
                            chunk = next(chunks, None)
                            if chunk is None:
                                break
                            transfer.check_cancel()
                            if not chunk:
                                continue
                            if limit and received + len(chunk) > limit:
                                raise _DownloadError('超过单个媒体体积上限')
                            if total and received + len(chunk) > total:
                                raise _DownloadError('Telegram 下载长度超过消息记录')
                            yield_to_playback(part)
                            if total:
                                output.write(chunk)
                            else:
                                # Recheck space for each additional chunk when metadata has no length.
                                with self.libraries.lease(part) as chunk_space:
                                    chunk_space.reserve(len(chunk), stop=transfer.cancel)
                                    output.write(chunk)
                                    output.flush()
                            digest.update(chunk)
                            received += len(chunk)
                            transfer.phase = "下载中"
                            if received - saved >= _CHECKPOINT_BYTES:
                                self._checkpoint(row['id'], output, received, digest)
                                saved = received
                            now = time.monotonic()
                            report = now - last_report >= .25
                            with self.condition:
                                transfer.received = received
                                if report:
                                    transfer.speed = round((received - reported_bytes) / (now - last_report))
                                    transfer.updated = now
                            if report:
                                last_report = now
                                reported_bytes = received
                            transfer.check_cancel()
            finally:
                if received != saved:
                    self._checkpoint(row['id'], output, received, digest)
        if not received or total and received != total:
            raise _DownloadError('Telegram 下载长度与消息记录不符')
        transfer.check_cancel()
        transfer.phase = "校验下载文件"
        actual = self._artifact(part)
        checksum = digest.hexdigest()
        if actual is None or actual.st_size != received or file_hash(part, transfer.cancel) != checksum:
            raise _DownloadError('Telegram 暂存文件最终校验失败')
        return received, checksum

    def _checkpoint(self, identifier, output, received, digest):
        output.flush()
        os.fsync(output.fileno())
        self._write('UPDATE telegram_downloads SET received=?, partial_digest=? WHERE id=?',
                    (received, digest.hexdigest(), identifier))
