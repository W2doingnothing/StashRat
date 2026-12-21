# SPDX-License-Identifier: LicenseRef-MITNC-1.0
import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

from local_video.desktop_service import DesktopService
from local_video.discovery import Video
from local_video.services.random_feed import RandomFeed


class RandomFeedTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        # Match registered playback paths even when Windows TEMP uses a short name.
        self.root = Path(temporary.name).resolve(strict=True)
        self.service = DesktopService(self.root/'data', self.root/'home')
        self.addCleanup(self.service._close)
        self.store, self.libraries = self.service._store, self.service._libraries
        self.first = self.libraries.get()
        self.second = self.add_library('第二媒体库')
        self.other = self.add_library('未选择')

    def add_library(self, name):
        path = self.root/name
        path.mkdir()
        return self.libraries.add(name, path)

    def add_local(self, name, library, kind='video'):
        path = self.root/(name + ('.mp4' if kind == 'video' else '.jpg'))
        payload = name.encode('utf8')
        path.write_bytes(payload)
        digest = hashlib.sha256(payload).hexdigest()
        entry = self.service._local.collection.add(
            dict(kind=kind, title=name, extension=path.suffix[1:], bytes=len(payload), pages=[]),
            digest, path, self.root, library['id'], False)
        return (entry, digest)

    def add_download(self, title, tweet, library, digest='', complete=True):
        job = self.store.enqueue(
            Video(tweet, '1', 'demo', 'https://video.twimg.com/sample.mp4',
                  f'https://x.com/demo/status/{tweet}', tweet_text=title),
            library['path'], 'best')
        if complete:
            self.store.set_state(job, 'completed', sha256=digest)
        return job

    def test_rounds_history_and_cross_library_deduplication(self):
        local, digest = self.add_local('同一视频', self.first)
        self.service._local.collection.set_link(local, self.second['id'], True)
        self.add_download('X 原版', '123', self.first, digest)
        self.add_download('X 另一画质', '123', self.second, 'b'*64)
        self.add_download('第二段视频', '456', self.second)
        self.add_local('第三段视频', self.first)
        self.add_local('排除图片', self.first, 'image')
        self.add_download('排除未完成', '789', self.first, complete=False)
        self.add_local('排除其他库', self.other)

        feed = RandomFeed(self.store, self.libraries, [self.first['id'], self.second['id']])
        initial = feed.step('current')
        self.assertFalse(initial['canPrevious'])
        first_round = [initial, feed.step('next'), feed.step('next')]
        self.assertTrue(all(item['count'] == 3 for item in first_round))
        self.assertEqual({item['title'] for item in first_round}, {'X 原版', '第二段视频', '第三段视频'})
        next_round = [feed.step('next'), feed.step('next'), feed.step('next')]
        self.assertEqual(len({item['title'] for item in next_round}), 3)
        self.assertNotEqual(next_round[0]['title'], first_round[-1]['title'])
        history = [feed.step('previous')['title'] for _ in range(3)]
        self.assertEqual(history, [next_round[1]['title'], next_round[0]['title'], first_round[-1]['title']])
        self.assertEqual(feed.step('next')['title'], next_round[0]['title'])
        with self.assertRaisesRegex(ValueError, '已切换'):
            feed.play(initial['revision'], Mock())

    def test_lookahead_keeps_the_current_selection_and_matches_the_next_four_steps(self):
        for index in range(7):
            self.add_local('Synthetic clip '+str(index), self.first)
        feed = RandomFeed(self.store, self.libraries, [self.first['id']])
        initial = feed.step('current')
        warm = feed.upcoming()
        self.assertEqual(len(warm), 4)
        self.assertEqual(feed.step('current'), initial)
        self.assertEqual([group[0].title for group in warm],
                         [feed.step('next')['title'] for _ in range(4)])

    def test_weighted_lookahead_stays_stable_without_moving_history(self):
        videos = [self.add_local('Weighted clip '+str(index),self.first)[0] for index in range(6)]
        self.store.video_ratings.set_score(self.first['id'],None,videos[0],None,5)
        self.store.video_ratings.set_score(self.first['id'],None,videos[1],None,1)
        feed = RandomFeed(self.store,self.libraries,[self.first['id']])
        initial = feed.step('current')
        warm = feed.upcoming()
        self.assertEqual(len(warm),4)
        self.assertEqual(feed.upcoming(),warm)
        self.assertEqual(feed.step('current'),initial)
        self.assertEqual([entry[0].title for entry in warm],
                         [feed.step('next')['title'] for _ in range(4)])

    def test_actual_display_not_preloading_advances_saved_round(self):
        for index in range(4):
            self.add_local(f'Clip {index}',self.first)
        def start():
            return RandomFeed(self.store,self.libraries,[self.first['id']])
        feed = start()
        item = feed.step('current')
        feed.play(item['revision'],lambda _: {'token':'test'})
        feed.upcoming()
        self.assertFalse(self.store.watch.snapshot('desktop',feed._scope)[0])
        feed.observe(False)
        feed.observe(True)
        self.assertNotEqual(start().step('current')['title'],item['title'])
        self.assertTrue(self.service.call('video_history_clear')['ok'])
        self.assertFalse(self.store.watch.snapshot('desktop',feed._scope)[0])

    def test_file_refresh_keeps_valid_preloads_without_rereading_the_catalog(self):
        for index in range(32):
            self.add_local('Clip '+str(index),self.first)
        feed = RandomFeed(self.store,self.libraries,[self.first['id']])
        warm = feed.upcoming()
        missing = warm[0][0]
        self.store.unavailable_media = frozenset({(missing.source,missing.id)})
        self.store.files_revision += 1
        queries = []
        self.store.db.set_trace_callback(queries.append)
        try:
            item = feed.step('next')
            feed.play(item['revision'],lambda p:{})
        finally:
            self.store.db.set_trace_callback(None)
        self.assertLess(len(queries),32,'a file refresh must not cause per-video SQL on the next swipe')
        self.assertEqual(item['title'],warm[1][0].title)
        self.assertEqual(item['count'],31)
        self.assertNotIn(missing,[group[0] for group in feed.upcoming()])

    def test_external_zero_rating_skips_preloaded_item_and_restore_reenables_it(self):
        for index in range(7):
            self.add_local('Rated clip '+str(index),self.first)
        feed = RandomFeed(self.store,self.libraries,[self.first['id']])
        first, second = [group[0] for group in feed.upcoming()[:2]]
        trash = self.root/'trash'
        trash.mkdir()
        ratings = self.store.video_ratings
        ratings.configure(trash)
        result = ratings.set_score(self.first['id'],None,first.id,None,0)
        item = feed.step('next')
        self.assertEqual(item['title'],second.title)
        self.assertEqual(item['count'],6)
        ratings.restore(result['trash_id'])
        self.assertEqual(feed.step('current')['count'],7)

    def test_window_warms_only_approved_videos_reuses_and_revokes(self):
        from local_video.services.random_window import RandomFeedBridge
        for index in range(7):
            self.add_local('Window clip '+str(index),self.first)
        feed = RandomFeed(self.store,self.libraries,[self.first['id']])
        playback = self.service._playback
        shell = 'http://127.0.0.1:31587/index.html'
        window = SimpleNamespace(get_current_url=lambda:shell)
        bridge = RandomFeedBridge(feed,playback,window,shell,False,lambda a,b:a==b)
        self.addCleanup(bridge.release)
        def call(action,**payload):
            response = bridge.call('random_feed_'+action,payload)
            self.assertTrue(response['ok'],response)
            return response['data']
        current = call('step',direction='current')
        self.assertEqual(call('preload',revision=current['revision']),[])
        active = call('play',revision=current['revision'])
        warmed = call('preload',revision=current['revision'])
        self.assertEqual(len(warmed),4)
        self.assertEqual(call('preload',revision='obsolete'),[])
        call('rate',revision=current['revision'],score=4)
        self.assertIsNotNone(playback.session(warmed[0]['token']))
        self.assertEqual(call('preload',revision=current['revision']),warmed)
        new = call('step',direction='next')
        self.assertIsNone(playback.session(active['token']))
        next_ticket = call('play',revision=new['revision'])
        self.assertEqual(next_ticket['token'],warmed[0]['token'])
        rolling = call('preload',revision=new['revision'])
        self.assertEqual([ticket['token'] for ticket in rolling[:3]],[ticket['token'] for ticket in warmed[1:]])
        bridge.release()
        self.assertTrue(all(playback.session(item['token']) is None for item in [next_ticket,*rolling]))
        private = RandomFeedBridge(feed,playback,window,shell,True,lambda a,b:a==b)
        self.addCleanup(private.release)
        private.call('random_feed_play',{'revision':new['revision']})
        self.assertEqual(private.call('random_feed_preload',{'revision':new['revision']}),
                         {'ok':True,'data':[]})

    def test_fallback_copy_and_saved_selection(self):
        local, digest = self.add_local('备用副本', self.second)
        self.add_download('文件已移动', '123', self.first, digest)
        opened = SimpleNamespace(closed=False, close=Mock(), show=Mock())
        create = Mock(return_value=opened)
        self.service._create_random_player = create
        selected = [self.first['id'], self.second['id']]
        self.assertEqual(self.service.call('random_feed_launch', {'library_ids': selected}),
                         {'ok': True, 'data': {'opened': True}})
        self.assertEqual(self.service._settings['random_video_libraries'], selected)
        feed = create.call_args.args[0]
        current = feed.step('current')

        def issue(payload):
            if payload['source'] == 'x':
                raise ValueError('已移动')
            self.assertEqual(payload['id'], local)
            return {'token': 'test'}

        self.assertEqual(current['count'], 1)
        self.assertEqual(feed.play(current['revision'], issue),
                         {'token': 'test', 'library': self.second['name'], 'rating': None})
        self.assertEqual(self.service.call('random_feed_launch', {'library_ids': [self.other['id']]}),
                         {'ok': True, 'data': {'opened': False}})
        opened.show.assert_called_once()
        self.assertEqual(self.service._settings['random_video_libraries'], selected)

    def test_rejects_unknown_and_empty_libraries(self):
        create = Mock()
        self.service._create_random_player = create
        for ids in ([], ['missing'], [self.first['id']]):
            self.assertFalse(self.service.call('random_feed_launch', {'library_ids': ids})['ok'])
        create.assert_not_called()
        self.assertEqual(self.service._settings['random_video_libraries'], [])
