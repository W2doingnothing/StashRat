from hashlib import sha256
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock

from local_video.libraries import LibraryManager
from local_video.services.telegram_queue import TelegramQueue
from local_video.services.telegram_transport import TelegramTransportError
from local_video.store import Store


class TelegramQueueTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.media = self.root / 'media'
        self.media.mkdir()
        self.store = Store(self.root / 'queue.db')
        self.addCleanup(self.store.close)
        self.libraries = LibraryManager(self.root / 'libraries.json')
        self.library = self.libraries.add('媒体库', self.media)
        self.transport = Mock()
        self.register = Mock()
        self.queue = self.create_queue()
        self.addCleanup(lambda: self.stop(self.queue))
        self.item = dict(peer_id='-1001', peer_title='test', message_id=12, media_id='photo-34',
                         group_id='', title='示例', body='', url='', kind='video', extension='.mp4',
                         size=6, width=160, height=90, name='../CON.mp4')

    def create_queue(self):
        return TelegramQueue(self.store, self.libraries, self.transport, self.register, Mock())

    def stop(self, queue):
        deadline = time.monotonic() + 4
        while not queue.close():
            if time.monotonic() > deadline:
                self.fail('队列未停止')

    def state(self, expected, queue=None):
        queue = queue or self.queue
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            rows = queue.list()
            if rows and rows[0]['state'] == expected:
                return rows[0]
            time.sleep(.01)
        self.fail(f'等待 {expected}，当前为 {queue.list()}')

    def add(self):
        return self.queue.add([self.item], self.library['id'])

    def test_incremental_jobs_recover_lost_replies_and_removals(self):
        q = self.queue
        q.set_manual_hold(True)
        q.add([{**self.item, 'message_id':str(i)} for i in range(3000)], self.library['id'])
        snapshot = q.changes('')
        self.assertTrue(snapshot['reset'])
        self.assertEqual(len(snapshot['jobs']), 3000)
        first, second = snapshot['jobs'][:2]
        self.assertGreater(first['queue_order'], second['queue_order'])
        self.assertEqual(q.changes(snapshot['cursor'])['jobs'], [])
        q._write("UPDATE telegram_downloads SET received=3 WHERE id=?", (first['id'],))
        q._write("UPDATE telegram_downloads SET hidden=1 WHERE id=?", (second['id'],))
        delta = q.changes(snapshot['cursor'])
        self.assertFalse(delta['reset'])
        self.assertEqual(delta['removed'], [second['id']])
        self.assertEqual(delta['jobs'], [{**first, 'received':3, 'can_move':False}])
        self.assertTrue(q.changes(snapshot['cursor'])['reset'])

    def test_large_pause_resume_updates_runnable_rows_in_one_batch(self):
        self.queue.set_manual_hold(True)
        items = [{**self.item,'message_id':str(i)} for i in range(2100)]
        self.queue.add(items, self.library['id'])
        self.queue._write("UPDATE telegram_downloads SET ignored=1 WHERE message_id='2'")
        self.queue._write("UPDATE telegram_downloads SET state='completed' WHERE message_id='1'")
        self.queue._write("UPDATE telegram_downloads SET received=3,partial_digest='checkpoint' WHERE message_id='3'")
        self.queue._wake = Mock()
        sql = []
        self.store.db.set_trace_callback(sql.append)
        try:
            resumed = self.queue.set_manual_hold(False, report=True)
            paused = self.queue.set_manual_hold(True, report=True)
        finally:
            self.store.db.set_trace_callback(None)
        self.assertEqual(len(resumed), len(items)-2)
        self.assertEqual(paused,resumed)
        self.assertIn({'library_id': self.library['id'],'media_key':'-1001:3:photo-34'}, paused)
        self.assertEqual(len([q for q in sql if q.strip().upper().startswith('UPDATE TELEGRAM_DOWNLOADS')]), 2)
        row, = self.queue._rows("SELECT received,partial_digest FROM telegram_downloads WHERE message_id='3'")
        self.assertEqual(row,dict(received=3,partial_digest='checkpoint'))

    def test_duplicate_scan_ignore_blocks_one_attachment_without_touching_sibling(self):
        self.queue.set_manual_hold(True)
        library = self.library['id']
        with self.store.lock, self.store.db:
            self.store.db.execute('INSERT INTO telegram_scan_ignored_media VALUES (?,?,?)',
                                  (library,self.item['peer_id'],'12:photo-34'))
        self.assertEqual(self.queue.add([self.item,{**self.item,'media_id':'sibling'}],library),1)
        self.assertEqual([row['media_key'] for row in self.queue.list(visible_only=True)],['-1001:12:sibling'])

    def test_ignore_covers_whole_card_and_survives_restart_and_automatic_enqueue(self):
        self.queue.set_manual_hold(True)
        first = {**self.item,'group_id':'123'}
        other = {**first,'message_id':13}
        self.queue.add([first,other], self.library['id'])
        key = self.queue.list()[0]['id']
        self.queue.control('ignore', [key])
        self.assertTrue(all(job['ignored'] for job in self.queue.list()))
        self.stop(self.queue)
        self.queue = self.create_queue()
        self.queue.set_manual_hold(False)
        self.assertEqual(self.queue.add([{**first,'message_id':14}],self.library['id'],background=True),0)
        self.assertFalse(self.queue.busy())
        self.queue.control('unignore', [key])
        self.assertTrue(all(not job['ignored'] and job['state']=='paused' for job in self.queue.list()))
        self.transport.chunks.side_effect = lambda item,offset,cancel=None: iter((b'abcdef',))
        self.queue.control('resume')
        self.state('completed')

    def test_ignore_one_failed_attachment_never_revives_or_ignores_its_message(self):
        self.queue.set_manual_hold(True)
        library = self.library['id']
        first = dict(self.item, group_id='123')
        second = dict(first, media_id='second')
        self.queue.add([first, second], library)
        jobs = {r['media_key'].split(':')[-1]: r['id'] for r in self.queue.list()}
        chosen, sibling = jobs[first['media_id']], jobs['second']
        self.assertFalse(self.queue.control('ignore_failed_media', [chosen]))
        self.queue._write("UPDATE telegram_downloads SET state='failed'", ())
        report = self.queue.control('ignore_failed_media', [chosen], report=True)
        self.assertEqual([r['media_key'] for r in report], ['-1001:12:photo-34'])
        self.assertEqual([r['id'] for r in self.queue.list(visible_only=True)], [sibling])
        self.assertEqual(self.queue.download_totals()['states'], {'failed': 1})
        self.stop(self.queue)
        self.queue = self.create_queue()
        for action in ('retry_failed', 'retry', 'resume', 'cancel'):
            self.assertFalse(self.queue.control(action, [chosen]))
        self.assertEqual(self.queue.add([first], library, retry_failed=True), 0)
        self.assertEqual(self.queue.states(library, '-1001')[('12', first['media_id'])], 'media_ignored')
        self.assertEqual(self.queue.add([second, dict(first, media_id='new')], library, retry_failed=True), 2)
        self.assertFalse(any(r['ignored'] for r in self.queue.list()))

    def test_failed_retry_rechecks_state_and_preserves_paused_canceled_and_ignored(self):
        self.queue.set_manual_hold(True)
        self.queue.add([{**self.item, 'message_id': n} for n in range(5)], self.library['id'])
        rows = sorted(self.queue.list(), key=lambda r:r['message_key'])
        states = ('failed', 'paused', 'canceled', 'failed', 'failed')
        for index, (row, state) in enumerate(zip(rows, states)):
            self.queue._write('UPDATE telegram_downloads SET state=?, ignored=? WHERE id=?',
                              (state, index == 3, row['id']))
        self.transport.chunks.return_value = iter((b'abcdef',))
        self.assertTrue(self.queue.control('retry_failed', [row['id'] for row in rows[:4]]))
        deadline = time.monotonic() + 4
        while self.queue.busy() and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertEqual([r['state'] for r in sorted(self.queue.list(), key=lambda r:r['message_key'])],
                         ['completed', 'paused', 'canceled', 'failed', 'failed'])
        self.assertTrue(self.queue.manual_hold)

    def test_success_deduplicates_and_registers_verified_file(self):
        self.transport.chunks.return_value = iter((b'abc', b'def'))
        self.assertEqual(self.add(), 1)
        self.assertEqual(self.add(), 0)
        row = self.state('completed')
        self.assertEqual((row['received'], row['total']), (6, 6))
        job, path, digest = self.register.call_args.args
        self.assertEqual(job['library_id'], self.library['id'])
        self.assertEqual(digest, sha256(b'abcdef').hexdigest())
        self.assertEqual(path.read_bytes(), b'abcdef')
        self.assertTrue(path.is_relative_to(self.media))
        self.assertEqual(list(self.media.rglob('*.part')), [])

    def test_two_files_transfer_in_parallel_and_pause_keeps_only_its_partial(self):
        self.queue.concurrency = lambda: 2
        started = {str(n): threading.Event() for n in range(3)}
        finish = {str(n): threading.Event() for n in range(3)}
        for event in finish.values():
            self.addCleanup(event.set)

        def chunks(item, offset, cancel=None):
            number = item['message_id']
            if offset == 0:
                yield b'abc'
                started[number].set()
                if not finish[number].wait(3):
                    raise AssertionError('fixture failed to release transfer')
            yield b'def'

        self.transport.chunks.side_effect = chunks
        self.queue.add([dict(self.item, message_id=str(n)) for n in range(3)], self.library['id'])
        self.assertTrue(started['0'].wait(2))
        self.assertTrue(started['1'].wait(2))
        self.assertFalse(started['2'].is_set())
        rows = sorted(self.queue._rows('SELECT * FROM telegram_downloads'), key=lambda row: row['message_id'])
        self.assertTrue(self.queue.control('pause', [rows[0]['id']]))
        finish['0'].set()
        self.assertTrue(started['2'].wait(2))
        finish['1'].set()
        finish['2'].set()
        deadline = time.monotonic() + 3
        while self.queue.busy() and time.monotonic() < deadline:
            time.sleep(.01)
        outcomes = {row['id']: (row['state'], row['received']) for row in self.queue.list()}
        self.assertEqual([outcomes[row['id']] for row in rows],
                         [('paused', 3), ('completed', 6), ('completed', 6)])
        self.assertEqual(self.queue.add([dict(self.item, message_id='0')], self.library['id']), 0)
        self.assertTrue(self.queue.control('resume', [rows[0]['id']]))
        deadline = time.monotonic() + 3
        while self.queue.busy() and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertIn(('0', 3), [(call.args[0]['message_id'], call.args[1]) for call in self.transport.chunks.call_args_list])
        self.assertTrue(all(row['state'] == 'completed' for row in self.queue.list()))

    def test_flood_wait_blocks_other_jobs_and_survives_restart(self):
        entered = threading.Event()
        received = threading.Event()
        release = threading.Event()
        self.addCleanup(release.set)
        self.queue.concurrency = lambda: 2

        def chunks(item, offset, cancel=None):
            if item['message_id'] == '0':
                if not received.wait(3):
                    raise AssertionError('second task did not start')
                raise TelegramTransportError('fixture cooldown', code='flood_wait', seconds=60)
            if item['message_id'] == '1':
                yield b'abc'
                received.set()
                release.wait(3)
                yield b'def'
                return
            entered.set()
            yield b'abcdef'

        self.transport.chunks.side_effect = chunks
        self.queue.add([dict(self.item, message_id=str(n)) for n in range(3)], self.library['id'])
        self.assertTrue(received.wait(2))
        deadline = time.monotonic() + 3
        while not self.queue.retry_at and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertGreater(self.queue.retry_at, time.time())
        release.set()
        self.stop(self.queue)
        self.queue = self.create_queue()
        self.assertGreater(self.queue.retry_at, time.time())
        self.queue.control('resume')
        self.assertFalse(entered.wait(.15))

    def test_media_limit_rejects_known_size_and_stops_unknown_stream(self):
        self.queue.media_limit = lambda: 5
        self.transport.chunks.side_effect = lambda item, offset, cancel=None: iter((b'abc', b'def'))
        self.add()
        self.assertIn('超过单个媒体体积上限', self.state('failed')['error'])
        self.transport.chunks.assert_not_called()
        self.item.update(media_id='unknown', size=0)
        self.add()
        row = self.state('failed')
        self.assertEqual(row['received'], 3)
        self.assertIn('超过单个媒体体积上限', row['error'])
        self.register.assert_not_called()

    def test_pending_limit_admits_backlog_as_downloads_finish(self):
        self.queue.task_limit = lambda: 2
        started = threading.Event()
        finish = threading.Event()
        self.addCleanup(finish.set)

        def chunks(item, offset, cancel=None):
            started.set()
            finish.wait(3)
            yield b'abcdef'

        self.transport.chunks.side_effect = chunks
        self.queue.add([dict(self.item, message_id=n) for n in range(4)], self.library['id'])
        self.assertTrue(started.wait(2))
        states = [row['state'] for row in self.queue.list()]
        self.assertCountEqual(states, ['downloading', 'queued', 'deferred', 'deferred'])
        finish.set()
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and self.queue.busy():
            time.sleep(.01)
        self.assertEqual([row['state'] for row in self.queue.list()], ['completed'] * 4)

    def test_download_window_defers_new_items_and_leaves_manual_pause_in_place(self):
        self.queue.set_download_window(True, False)
        self.queue.add([self.item, dict(self.item, message_id=99)], self.library['id'])
        paused = self.queue.list()
        self.assertEqual([item['state'] for item in paused], ['paused', 'paused'])
        self.transport.chunks.assert_not_called()
        self.queue.control('pause', [paused[-1]['id']])
        self.transport.chunks.side_effect = lambda item, offset, cancel=None: iter((b'abcdef',))
        self.queue.set_download_window(True, True)
        self.queue.resume_scheduled()
        self.state('completed')
        self.assertEqual(self.queue.list()[-1]['state'], 'paused')

    def test_background_backfill_recovers_after_restart_without_resuming_manual_work(self):
        self.queue.set_download_window(True, False)
        self.queue.add([self.item], self.library['id'])
        self.queue.add([dict(self.item, message_id=99)], self.library['id'], background=True)
        self.stop(self.queue)
        self.queue = self.create_queue()
        self.transport.chunks.side_effect = lambda item, offset, cancel=None: iter((b'abcdef',))
        self.queue.resume_scheduled(background_only=True)
        self.state('completed')
        self.assertEqual(self.queue.list()[-1]['state'], 'paused')

    def test_pause_shutdown_and_resume_at_saved_offset(self):
        gate = threading.Event()
        started = threading.Event()

        def chunks(item, offset, cancel=None):
            if offset == 0:
                yield b'abc'
                started.set()
                gate.wait(timeout=2)
            yield b'def'

        self.transport.chunks.side_effect = chunks
        self.add()
        self.assertTrue(started.wait(2))
        self.assertFalse(self.queue.close())
        self.assertTrue(self.queue.busy())
        gate.set()
        self.stop(self.queue)
        self.assertFalse(self.queue.busy())
        self.queue = self.create_queue()
        paused = self.state('paused')
        self.assertEqual(paused['received'], 3)
        self.queue.resume_scheduled(background_only=True)
        self.state('completed')
        self.assertEqual(self.transport.chunks.call_args.args[1], 3)

    def test_bulk_cancel_can_keep_or_delete_active_partial(self):
        for delete_partial in (False, True):
            with self.subTest(delete_partial=delete_partial):
                self.item['media_id'] = f'bulk-{delete_partial}'
                gate = threading.Event()
                started = threading.Event()

                def chunks(item, offset, cancel=None):
                    if offset == 0:
                        yield b'abc'
                        started.set()
                        gate.wait(timeout=2)
                    yield b'def'

                self.transport.chunks.side_effect = chunks
                self.add()
                try:
                    self.assertTrue(started.wait(2))
                    self.assertTrue(self.queue.control('cancel', delete_partial=delete_partial))
                finally:
                    gate.set()
                deadline = time.monotonic() + 4
                while self.queue.busy() and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertFalse(self.queue.busy())
                row = self.state('canceled')
                self.assertEqual(row['received'], 0 if delete_partial else 3)
                self.assertEqual(len(list(self.media.rglob('*.part'))), int(not delete_partial))
                self.assertNotIn(row['id'], {job['id'] for job in self.queue.list(visible_only=True)})
                self.assertEqual(self.add(), 1)
                self.state('completed')
                self.assertEqual(self.transport.chunks.call_args.args[1], 0 if delete_partial else 3)
                self.assertEqual(len(list(self.media.rglob('*.mp4'))), 2 if delete_partial else 1)

    def test_short_transfer_retries_from_checkpoint(self):
        self.transport.chunks.side_effect = [iter((b'abc',)), iter((b'def',))]
        self.add()
        row = self.state('failed')
        self.assertEqual(row['received'], 3)
        self.register.assert_not_called()
        self.queue.control('retry', [row['id']])
        self.state('completed')
        self.assertEqual(self.transport.chunks.call_args.args[1], 3)

    def test_registration_failure_recovers_without_download(self):
        self.transport.chunks.return_value = iter((b'abcdef',))
        self.register.side_effect = [OSError('private/path'), None]
        self.add()
        row = self.state('failed')
        self.assertNotIn('private/path', row['error'])
        self.stop(self.queue)
        self.queue = self.create_queue()
        self.queue.control('retry', [row['id']])
        self.state('completed')
        self.transport.chunks.assert_called_once()
        self.assertEqual(self.register.call_count, 2)

    def test_quota_pauses_before_network_read(self):
        self.libraries.update(self.library['id'], quota_bytes=5)
        self.add()
        self.state('paused')
        self.transport.chunks.assert_not_called()

    def test_unknown_size_respects_exact_quota(self):
        self.item['size'] = 0
        self.libraries.update(self.library['id'], quota_bytes=6)
        self.transport.chunks.return_value = iter((b'abcde', b'f'))
        self.add()
        row = self.state('completed')
        self.assertEqual((row['received'], row['total']), (6, 6))

    def test_transient_timeout_resumes_automatically_from_verified_offset(self):
        def interrupted():
            yield b'abc'
            raise TelegramTransportError('timeout', code='timeout')
        self.transport.chunks.side_effect = [interrupted(), iter((b'def',))]
        self.add()
        self.state('waiting')
        self.state('completed')
        self.assertEqual(self.transport.chunks.call_args.args[1], 3)

    def test_retry_after_flood_wait_uses_saved_bytes(self):
        class FloodWait(Exception):
            seconds = .4

        def interrupted():
            yield b'abc'
            raise FloodWait('private proxy')

        self.transport.chunks.side_effect = [interrupted(), iter((b'def',))]
        self.add()
        waiting = self.state('waiting')
        self.assertNotIn('private proxy', waiting['error'])
        self.assertEqual(self.transport.chunks.call_count, 1)
        self.state('completed')
        self.assertEqual(self.transport.chunks.call_args.args[1], 3)

    def test_modified_partial_requires_explicit_cancel_before_retry(self):
        self.transport.chunks.side_effect = [iter((b'abc',)), iter((b'abcdef',))]
        self.add()
        row = self.state('failed')
        part, = self.media.rglob('*.part')
        part.write_bytes(b'xxx')
        self.queue.control('retry', [row['id']])
        result = self.state('failed')
        self.assertIn('校验失败', result['error'])
        self.assertEqual(part.read_bytes(), b'xxx')
        self.queue.control('cancel', [row['id']])
        self.assertFalse(part.exists())
        self.queue.control('retry', [row['id']])
        self.state('completed')
        self.assertEqual(self.transport.chunks.call_args.args[1], 0)
