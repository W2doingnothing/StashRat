import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from local_video.desktop_service import DesktopService


class OverviewTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name).resolve()
        self.service = self.reopen()
        self.addCleanup(lambda: self.service._close())

    def reopen(self):
        return DesktopService(self.path/'data',self.path/'home')

    def test_layout_is_validated_and_persists_in_display_order(self):
        layout = [
            {'id':'libraries','visible':True,'width':'full'},
            {'id':'stats','visible':False,'width':'half'},
            {'id':'recent','visible':True,'width':'half'},
        ]
        encoded = json.dumps(layout)
        self.assertTrue(self.service.call('settings',{'overview_layout':encoded})['ok'])
        duplicate = json.dumps([layout[0],layout[0],layout[2]])
        self.assertFalse(self.service.call('settings',{'overview_layout':duplicate})['ok'])
        self.assertTrue(self.service._close())
        self.service = self.reopen()
        self.assertEqual(json.loads(self.service._settings_service.public()['overview_layout']),layout)
        self.assertTrue(self.service.call('settings',{'overview_layout':''})['ok'])

    def test_hidden_panels_skip_the_corresponding_database_queries(self):
        resources = self.service._store.resources
        with patch.object(resources,'page',wraps=resources.page) as page, patch.object(
                resources,'summary',wraps=resources.summary) as summary:
            self.assertTrue(self.service.call('resource_overview',{'stats':True,'recent':False})['ok'])
            page.assert_not_called()
            summary.assert_called_once()
            summary.reset_mock()
            self.assertTrue(self.service.call('resource_overview',{'stats':False,'recent':True})['ok'])
            page.assert_called_once()
            summary.assert_not_called()
            page.reset_mock()
            self.assertTrue(self.service.call('resource_overview',{'stats':False,'recent':False})['ok'])
            page.assert_not_called()
            summary.assert_not_called()

    def test_random_media_supports_comics_and_respects_excluded_cards(self):
        library = self.service._libraries.get()
        folder = Path(library['path'])
        folder.mkdir(parents=True, exist_ok=True)
        from PIL import Image
        for i, kind in enumerate(('image', 'movie', 'comic')):
            path = folder / f'{kind}.png'
            Image.new('RGB', (2, 2), (i, 0, 0)).save(path)
            self.service._local.collection.add(
                dict(kind='image' if kind != 'comic' else 'comic', title=kind, extension='png',
                     bytes=path.stat().st_size, pages=[]), str(i), path, folder, library['id'], False)
        sampled = self.service.call('overview_random', {'limit':3})['data']
        self.assertEqual({item['title'] for item in sampled}, {'image.png','movie.png','comic.png'})
        exclude = [item['key'] for item in sampled[:2]]
        next_card = self.service.call('overview_random', {'limit':1, 'exclude':exclude})['data']
        self.assertEqual(next_card, sampled[2:])
        group = self.service.call('overview_random', {'limit':9, 'previous':exclude})['data']
        self.assertEqual(group[0], sampled[2])
        self.assertEqual({item['key'] for item in group}, {item['key'] for item in sampled})
        self.assertEqual(len(group), 3)

    def test_random_tweet_keeps_all_available_media_and_skips_duplicate_qualities(self):
        from local_video.discovery import Video
        from local_video.runner import destination_for
        library = self.service._libraries.get()
        store = self.service._store
        for media_id, quality, present in [('1','best',True), ('2','best',True),
                                            ('2','720p',True), ('3','best',False)]:
            job = store.enqueue(Video('12',media_id,'alice','https://video.twimg.com/test.mp4',
                                      'https://x.com/alice/status/12',tweet_text='  同一条推文  '),
                                library['path'],quality)
            path = destination_for(store.get_many([job])[0])
            if present:
                path.parent.mkdir(parents=True,exist_ok=True)
                path.write_bytes(b'fixture')
            store.set_state(job,'completed')
        card, = self.service.call('overview_random', {'limit':9})['data']
        self.assertEqual((card['key'],card['body'],card['platform']),('x:12','同一条推文','X'))
        self.assertCountEqual([m['title'] for m in card['media']],['12_1.mp4','12_2.mp4'])

    def test_group_size_defaults_validates_and_persists(self):
        self.assertEqual(self.service._settings_service.public()['overview_group_size'],3)
        for invalid in (0,10,True):
            self.assertFalse(self.service.call('settings', {'overview_group_size':invalid})['ok'])
        for size in (1,9):
            self.assertTrue(self.service.call('settings', {'overview_group_size':size})['ok'])
        self.assertTrue(self.service._close())
        self.service = self.reopen()
        self.assertEqual(self.service._settings_service.public()['overview_group_size'],9)

    def test_overview_reports_pending_telegram_bytes_without_resuming_task(self):
        library = self.service._libraries.get()
        queue = self.service._telegram._queue
        queue.set_manual_hold(True)
        queue.add([dict(peer_id='saved:1', message_id='1', media_id='2', kind='video',
                        extension='mp4', size=10240)], library['id'])
        data = self.service.call('overview_downloads')['data']
        self.assertEqual(data['telegram'], dict(states={'paused':1}, speed=0, remaining=10240, unknown=0))
        self.assertFalse(data['x_active'])
