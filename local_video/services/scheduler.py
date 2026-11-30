# SPDX-License-Identifier: GPL-2.0-only
"""Local-time download windows for the running desktop process."""
from datetime import datetime, timedelta
import json
from threading import Event, Thread
from time import time

from ..security import atomic_json


def download_window(now, start, end):
    """Return the local date of the current window, or None outside it."""
    minute = now.strftime('%H:%M')
    if start < end:
        return now.date() if start <= minute < end else None
    if minute >= start:
        return now.date()
    if minute < end:
        return now.date() - timedelta(days=1)
    return None


class DesktopScheduler:
    def __init__(self, settings, set_window, run_download, after_tick=lambda opened: None, *, clock=datetime.now):
        self.settings = settings
        self.set_window = set_window
        self.run_download = run_download
        self.after_tick = after_tick
        self.clock = clock
        self.stop = Event()
        self.changed = Event()
        self.worker = None
        self.window = None
        self.config = None
        self.attempted = set()

    def tick(self):
        settings = self.settings()
        config = (settings['schedule_enabled'], settings['schedule_start'], settings['schedule_end'])
        enabled, start, end = config
        now = self.clock()
        window = download_window(now, start, end) if enabled else None
        if config != self.config or window != self.window:
            self.set_window(enabled, window is not None)
            self.attempted.clear()
            self.config, self.window = config, window
        self.after_tick(window is not None)
        if window is not None:
            self.run_download(self.attempted)

    def start(self):
        if not self.worker:
            self.worker = Thread(target=self._run, name='StashRat scheduler', daemon=True)
            self.worker.start()

    def _run(self):
        while not self.stop.is_set():
            self.changed.clear()
            try:
                self.tick()
            except (OSError, ValueError):
                # A temporarily unavailable library or connection can be retried next tick.
                pass
            self.changed.wait(3)

    def close(self):
        self.stop.set()
        self.changed.set()
        if self.worker:
            self.worker.join(timeout=.2)
        return self.worker is None or not self.worker.is_alive()


class XLikesAutomation:
    def __init__(self, settings, start_scan, scan_status, after_scan, stamp, *, clock=time, profiles=None):
        self.settings, self.start_scan, self.scan_status = settings, start_scan, scan_status
        self.after_scan, self.stamp, self.clock = after_scan, stamp, clock
        self.profiles = profiles
        self.startup_due = settings()['x_scan_on_start']
        self.status = None
        self.active = None
        self.retry_at = {}
        self.startup_done = set()
        try:
            last = json.loads(stamp.read_text(encoding='utf8'))
            self.last = last if isinstance(last, dict) else {}
        except (OSError, ValueError):
            self.last = {}
        if not isinstance(self.last.get('accounts'), dict):
            self.last['accounts'] = {}

    def tick(self, opened, available, library_id):
        now = self.clock()
        if self.active is not None:
            self.status = self.scan_status()
            if not self.status or self.status['state'] == 'scanning':
                return
            target, scopes = self.active
            results = {row['id']: row['state'] for row in self.status.get('accounts', [])}
            changed = False
            for identifier, scope in scopes.items():
                if results.get(identifier, self.status['state']) == 'ready':
                    self.last['accounts'][scope] = now
                    self.startup_done.add(scope)
                    self.retry_at.pop(scope, None)
                    changed = True
                else:
                    self.retry_at[scope] = now + 60
            self.active = None
            if changed:
                atomic_json(self.stamp, self.last)
            if changed or self.status.get('queued'):
                self.after_scan(target)
        if not available:
            return
        settings = self.settings()
        startup = self.startup_due and settings['x_scan_on_start']
        timed = opened and settings['x_scan_in_window']
        if not startup and not timed:
            return
        if self.profiles is None:
            candidates = {'legacy': settings['username']}
        else:
            profiles = self.profiles()
            selected = set(settings.get('x_scan_account_ids') or [profiles['active']])
            candidates = {row['id']: row['username'] for row in profiles['accounts']
                          if row['id'] in selected and row['configured'] and row['username']}
        if not candidates:
            self.status = {'state': 'failed', 'error': '请配置自动扫描使用的推特账号'}
            return

        scopes = {}
        for identifier, username in candidates.items():
            legacy_scope = [username.lstrip('@').casefold(), library_id]
            scope = json.dumps([identifier, *legacy_scope], separators=(',', ':'))
            if now < self.retry_at.get(scope, 0):
                continue
            last = self.last['accounts'].get(scope)
            if last is None and identifier == 'legacy' and self.last.get('scope') == legacy_scope:
                last = self.last.get('at')
            due = type(last) not in (int, float) or last > now or now - last >= settings['x_scan_interval'] * 60
            if (startup and scope not in self.startup_done) or (timed and due):
                scopes[identifier] = scope
        if not scopes:
            return
        identifiers = (list(scopes),) if self.profiles is not None else ()
        try:
            if self.start_scan(library_id, settings['x_scan_limit'], *identifiers):
                self.active = library_id, scopes
                self.status = {'state': 'scanning'}
        except (OSError, ValueError) as exc:
            self.status = {'state': 'failed', 'error': str(exc)}
            self.retry_at.update(dict.fromkeys(scopes.values(), now + 60))
