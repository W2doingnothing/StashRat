# SPDX-License-Identifier: LicenseRef-MITNC-1.0
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from unittest import TestCase
from unittest.mock import Mock, patch

from local_video.desktop_service import DesktopService
from local_video.discovery import Video


class TaskCoordinationTests(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        self.app = DesktopService(root/'data', root/'home')
        self.addCleanup(self.app._close)
        self.library = self.app._libraries.get()
        Path(self.library['path']).mkdir(parents=True, exist_ok=True)
        self.key = self.library['id']
        self.queue = self.app._telegram._queue

    def test_pause_layout_is_scoped_and_does_not_hydrate_completed_history(self):
        states = ['queued','waiting','deferred','downloading','failed','paused','completed']
        with self.app._store.db as db:
            db.executemany("""INSERT INTO telegram_downloads
                (id,library_id,peer_id,message_id,media_id,payload,state,filename,total,received,partial_digest)
                VALUES (?,?,'1',?,'3','{}',?,'fixture.mp4',100,7,'partial')""",
                [(state,self.key,state,state) for state in states] + [('unrelated','other','queued','waiting')])
        with patch.object(self.queue, 'list', side_effect=AssertionError('queue materialized')):
            self.app._change_storage(self.key, lambda p: True, {})
        rows = self.queue._rows('SELECT id,state,received,partial_digest FROM telegram_downloads')
        expected = {state: 'paused' if state in states[:4] else state for state in states}
        self.assertEqual({row['id']:row['state'] for row in rows}, dict(expected, unrelated='waiting'))
        self.assertTrue(all(row['received']==7 and row['partial_digest']=='partial' for row in rows))

    def test_active_backfill_blocks_layout_before_pausing_transfers(self):
        entered, finish = Event(), Event()
        self.addCleanup(finish.set)
        def scan(*args, **kwargs):
            entered.set()
            finish.wait(5)
            return []
        transport = self.app._telegram._transport
        with patch.object(transport, 'status', return_value={'authorized':True}), patch.object(transport,'scan',side_effect=scan):
            result = self.app.call('tg_scan',dict(mode='saved',source='',media_mode='all',limit=50,
                                                  backfill=True,library_id=self.key))
            self.assertTrue(result['ok'], result)
            self.assertTrue(entered.wait(2))
            operation = Mock()
            with self.assertRaisesRegex(ValueError, 'Telegram'):
                self.app._change_storage(self.key, operation, {})
            operation.assert_not_called()

    def test_pending_layout_blocks_writers_but_pause_remains_available(self):
        with patch.object(self.app._libraries,'auto_flatten_pending',return_value=True):
            scan = Mock(return_value={})
            with patch.dict(self.app._handlers, tg_scan=scan):
                args = dict(mode='saved',source='',media_mode='all',limit=50,library_id=self.key)
                self.assertFalse(self.app.call('tg_scan',dict(args,backfill=True))['ok'])
                self.assertTrue(self.app.call('tg_scan',args)['ok'])
                self.assertEqual(scan.call_count,1)
            self.assertTrue(self.app.call('tg_bulk_control',dict(action='pause'))['ok'])
            self.assertTrue(self.queue.manual_hold)
            with self.assertRaises(ValueError):
                self.app.continue_downloads()
            self.assertTrue(self.queue.manual_hold)
            with patch.object(self.app._telegram,'resume_backfill') as resume, patch.object(
                    self.app,'_telegram_authorized',return_value=True):
                self.app._scheduled_downloads(set())
                self.app._background_scans(True)
                resume.assert_not_called()

    def test_scan_competes_with_layout_and_trash_but_not_downloads(self):
        dup = self.app._duplicates
        with dup._gate:
            dup._snapshot = dup._empty('paused',[self.key])
        with self.assertRaisesRegex(ValueError,'重复'):
            self.app._change_storage(self.key, Mock(), {})
        with self.assertRaisesRegex(ValueError,'重复'):
            with self.app._rating_storage():
                self.fail('trash should not modify files during a duplicate scan')
        self.assertTrue(self.app._storage_idle())
        with patch.object(self.app._video_ratings,'cleanup') as cleanup:
            self.app._background_scans(False)
            cleanup.assert_not_called()
            with dup._gate:
                dup._snapshot = dup._empty('idle')
            self.app._background_scans(False)
            cleanup.assert_called_once()

    def test_scheduler_checks_existence_instead_of_reading_a_full_queue(self):
        store = self.app._store
        store.enqueue(Video('123','1','test','https://video.twimg.com/test.mp4',
                            'https://x.com/test/status/123'),self.library['path'],'best')
        with patch.object(store,'runnable_ids',side_effect=AssertionError('unbounded lookup')), patch.object(
                self.app._downloads,'start') as start:
            store.ignore_tweets(['123'],True)
            self.app._scheduled_downloads(set())
            start.assert_not_called()
            store.ignore_tweets(['123'],False)
            self.app._scheduled_downloads(set())
            start.assert_called_once_with({'library_id': self.key},automatic=True)
