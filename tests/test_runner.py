from pathlib import Path
from contextlib import closing
import tempfile
import threading
import unittest
from unittest.mock import patch

from local_video.discovery import Video
from local_video.runner import Runner, InstanceLock, destination_for
from local_video.store import Store
from local_video.transfer import Paused


class RunnerTests(unittest.TestCase):
    def test_precancel_is_respected_before_job_starts(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp) / 'jobs.sqlite3')
            video = Video('123', '1', 'alice', 'https://video.twimg.com/a.mp4', 'https://x.com/alice/status/123')
            store.enqueue(video, tmp, 'best')
            runner = Runner(store, {}, {}, lambda e: None)
            runner.cancel.set()
            with patch('local_video.runner.Downloader.download', return_value={'bytes': 4, 'sha256': 'x', 'verification': 'sha256-only'}):
                runner.run()
            self.assertEqual(store.list()[0]['state'], 'pending')
            store.close()

    def test_output_quality_scoped_and_sandboxed(self):
        with tempfile.TemporaryDirectory() as tmp:
            row = {'output': tmp, 'quality': '720p', 'author': 'alice', 'tweet_id': '123', 'media_id': '1'}
            self.assertEqual(destination_for(row), Path(tmp).resolve() / '720p/alice/123/123_1.mp4')
            with self.assertRaises(ValueError):
                destination_for({**row, 'author': '../../escape'})

    def test_duplicate_instance_is_blocked_then_released(self):
        with tempfile.TemporaryDirectory() as tmp:
            first = InstanceLock(Path(tmp) / 'run.lock')
            with self.assertRaises(RuntimeError):
                InstanceLock(Path(tmp) / 'run.lock')
            first.close()
            second = InstanceLock(Path(tmp) / 'run.lock')
            second.close()

    def test_paused_work_becomes_completed_and_error_is_redacted(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp) / 'jobs.sqlite3')
            video = Video('123', '1', 'alice', 'https://video.twimg.com/a.mp4', 'https://x.com/alice/status/123')
            job_id = store.enqueue(video, tmp, 'best')
            events = []
            runner = Runner(store, {'proxy': '', 'connections': 1}, {'auth_token': 'fixture-secret'}, events.append)
            with patch('local_video.runner.Downloader.download', side_effect=Paused('paused')):
                runner.run()
            self.assertEqual(store.list()[0]['state'], 'paused')
            with patch('local_video.runner.Downloader.download', return_value={'bytes': 4, 'sha256': 'hash', 'verification': 'length+sha256'}):
                runner.run()
            self.assertEqual(store.list()[0]['state'], 'completed')
            store.set_state(job_id, 'pending')
            with patch('local_video.runner.Downloader.download', side_effect=OSError('auth_token=fixture-secret')):
                runner.run()
            self.assertNotIn('fixture-secret', str(events))
            self.assertNotIn('fixture-secret', store.list()[0]['error'])
            store.close()


class IncrementalQueueTests(unittest.TestCase):
    def test_likes_backfill_persists_head_and_does_not_advance_on_scan_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'queue.db'
            source = [('first', 'https://x.com/fixture/likes')]
            settings = {'output': tmp, '_library_id': 'main', '_x_accounts': {'first': {}}}
            history = [str(number) for number in range(30, 10, -1)]
            events = []
            visited = []

            def timeline(ids, fail=False):
                for tid in ids:
                    visited.append(tid)
                    yield tid
                    yield Video(tid, '1', 'fixture', 'https://video.twimg.com/a.mp4',
                                f'https://x.com/fixture/status/{tid}')
                if fail:
                    raise ValueError('fixture connection lost')

            def scan(store, ids, fail=False):
                runner = Runner(store, settings, {}, events.append)
                with patch('local_video.runner.discover', side_effect=lambda *a, **kw: timeline(ids, fail)) as discover:
                    runner.run(likes_sources=source, scan_only=True, likes_checkpoint='incremental')
                self.assertTrue(discover.call_args.kwargs['include_posts'])

            with closing(Store(path)) as store:
                scan(store, history)
                self.assertEqual(len(store.list()), len(history))
                scan(store, ['32'], fail=True)
                self.assertTrue(any(e.get('state') == 'failed' for e in events))
            with closing(Store(path)) as store:
                events.clear()
                visited.clear()
                scan(store, ['32', '31', *history, '9'])
                self.assertEqual({row['tweet_id'] for row in store.list()}, {'32', '31', *history})
                self.assertEqual(visited, ['32', '31', *history[:11]])
                ready = next(e for e in events if e.get('state') == 'ready')
                self.assertEqual(ready['found'], 2)
                self.assertEqual(ready['queued'], 2)

    def test_restoring_ignored_media_invalidates_saved_and_in_flight_likes_heads(self):
        with tempfile.TemporaryDirectory() as tmp, closing(Store(Path(tmp) / 'queue.db')) as store:
            scope = ('first', 'https://x.com/fixture/likes', 'main', 'video', 'best')
            revision, _ = store.load_likes_head(scope)
            store.save_likes_head(scope, revision, ['30', '29'])
            store.ignore_tweets(['11'])
            self.assertEqual(store.load_likes_head(scope), (revision, ['30', '29']))
            store.ignore_tweets(['11'], ignored=False)
            store.save_likes_head(scope, revision, ['31', '30'])
            self.assertEqual(store.load_likes_head(scope)[1], [])

    def test_isolated_discovery_surfaces_child_errors(self):
        from threading import Event
        from local_video.discovery import DiscoveryError, discover

        with self.assertRaisesRegex(DiscoveryError, '无效的点赞时间线地址'):
            list(discover('https://example.test/fixture/likes', {}, '', Event(), isolated=True))

    def test_likes_scans_overlap_and_share_one_deduplicated_queue(self):
        from threading import Barrier

        with tempfile.TemporaryDirectory() as tmp, closing(Store(Path(tmp) / 'queue.db')) as store:
            events = []
            gate = Barrier(2, timeout=4)
            video = Video('123', '1', 'fixture', 'https://video.twimg.com/a.mp4', 'https://x.com/fixture/status/123')
            accounts = {name: {'auth_token': name} for name in ('first', 'second', 'third')}
            runner = Runner(store, {'output': tmp, '_x_accounts': accounts}, {}, events.append)

            def discover(source, credentials, *args, **kwargs):
                name = source.split('/')[3]
                self.assertEqual(credentials['auth_token'], name)
                self.assertTrue(kwargs['isolated'])
                if name in ('first', 'second'):
                    gate.wait()
                if name == 'second':
                    raise ValueError('second credential expired')
                yield video

            sources = [(name, f'https://x.com/{name}/likes') for name in accounts]
            with patch('local_video.runner.discover', side_effect=discover):
                runner.run(likes_sources=sources, scan_only=True)
            rows = store.list()
            self.assertEqual(len(rows), 1)
            self.assertIn(rows[0]['x_account_id'], ('first', 'third'))
            reports = {event['id']: event for event in events if event['type'] == 'x_likes_progress'}
            self.assertEqual([reports[name]['state'] for name in accounts], ['ready', 'failed', 'ready'])
            self.assertEqual(sum(report['queued'] for report in reports.values()), 1)
            self.assertEqual(sum(report['skipped'] for report in reports.values()), 1)
            self.assertNotIn('second credential', reports['second']['error'])

    def test_scan_only_enqueues_without_starting_transfer_and_deduplicates(self):
        with tempfile.TemporaryDirectory() as tmp, closing(Store(Path(tmp) / 'queue.db')) as store:
            saved, new = [Video(str(number), '1', 'fixture', 'https://video.twimg.com/a.mp4',
                                f'https://x.com/fixture/status/{number}') for number in (123, 124)]
            saved_id = store.enqueue(saved, tmp, 'best')
            store.set_state(saved_id, 'completed')
            runner = Runner(store, {'output': tmp}, {}, lambda event: None)
            with patch.object(runner, '_job') as download, patch('local_video.runner.discover') as discover:
                for _ in range(2):
                    discover.return_value = iter([saved, new])
                    runner.run(source='https://x.com/fixture/likes', limit=50, scan_only=True)
                download.assert_not_called()
            self.assertCountEqual([row['state'] for row in store.list()], ['completed', 'pending'])

    def test_initial_query_failure_reports_error_and_finishes(self):
        with tempfile.TemporaryDirectory() as tmp, closing(Store(Path(tmp)/'queue.db')) as store:
            events=[]
            runner=Runner(store,{}, {},events.append)
            with patch.object(store,'runnable_ids',side_effect=OSError('fixture query failure')):
                runner.run()
            self.assertEqual(events[-1]['type'],'finished')
            self.assertTrue(any(e['type']=='message' and 'fixture query failure' in e['text'] for e in events))

    def test_scheduling_and_discovery_do_not_reload_history(self):
        with tempfile.TemporaryDirectory() as tmp, closing(Store(Path(tmp)/'queue.db')) as store:
            videos=[Video(str(100+i),'1','fixture','https://video.twimg.com/a.mp4','https://x.com/fixture/status/123') for i in range(5)]
            for video in videos[:3]: store.enqueue(video,tmp,'best')
            seen=[]; events=[]
            runner=Runner(store,{'output':tmp}, {},events.append)
            with patch.object(store,'list',side_effect=AssertionError('full history scan')), patch.object(runner,'_job',side_effect=lambda row,**kw:seen.append(row['id'])), patch('local_video.runner.discover',return_value=iter(videos)):
                runner.run(source='fixture')
            self.assertEqual(sorted(seen),[1,2,3,4,5])
            self.assertTrue(all('id' in e for e in events if e['type']=='changed'))


if __name__ == '__main__':
    unittest.main()
