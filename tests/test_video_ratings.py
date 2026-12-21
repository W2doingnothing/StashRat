# SPDX-License-Identifier: LicenseRef-MITNC-1.0
import hashlib
import os
from pathlib import Path
import random
import tempfile
import unittest
from unittest.mock import patch

from local_video.desktop_service import DesktopService
from local_video.discovery import Video


class VideoRatingsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.lib = self.root / 'one'
        self.lib.mkdir()
        self.garbage = self.root / 'trash'
        self.garbage.mkdir()
        self.service = DesktopService(self.root/'data', self.root)
        self.addCleanup(self.service._close)
        self.service._libraries.items = [{'id':'one','path':str(self.lib),'name':'合成媒体库'}]
        self.store = self.service._store

    def video(self, message='17', item='1'):
        video = Video(message,item,'author','https://video.twimg.com/test.mp4','https://x.com/author/status/'+message)
        identifier = self.store.enqueue(video,self.lib,'best')
        path = self.lib / f'{message}-{item}.mp4'
        path.write_bytes(b'synthetic-video')
        self.store.set_state(identifier,'completed',bytes=path.stat().st_size)
        with self.store.lock,self.store.db:
            self.store.db.execute('UPDATE jobs SET local_path=? WHERE id=?',(str(path),identifier))
        return identifier,path,video

    def test_owner_score_persists_and_reweights_later_draws(self):
        from local_video.video_ratings import VideoRatings, weighted_order
        rating = self.store.video_ratings
        job,_,_ = self.video()
        self.assertIsNone(rating.describe('one',job,None,None)['rating'])
        rating.set_score('one',job,None,None,4)
        loaded = VideoRatings(self.store,self.service._libraries)
        self.assertEqual(loaded.describe('one',job,None,None)['rating'],4)
        self.assertGreater(sum(weighted_order([1,5],lambda n:n,random.Random(seed))[0]==5
                               for seed in range(120)),85)
        self.assertEqual(weighted_order([0,1],lambda n:n,random.Random(2)),[1])

    def test_zero_recycles_after_grace_and_never_requeues(self):
        from local_video.video_ratings import TRASH_LIFETIME
        rating = self.store.video_ratings
        job,path,video = self.video()
        sibling,remaining,_ = self.video(item='2')
        with self.assertRaises(ValueError):
            rating.set_score('one',job,None,None,0)
        self.assertTrue(path.is_file())
        rating.configure(self.garbage)
        result = rating.set_score('one',job,None,None,0)
        self.assertEqual(result['rating'],0)
        self.assertFalse(path.exists())
        self.assertTrue(remaining.is_file())
        self.assertIsNone(self.store.enqueue(video,self.lib,'best'))
        self.assertEqual(self.store.get_many([sibling])[0]['state'],'completed')
        item, = rating.status()['items']
        with patch('local_video.video_ratings.recycle_file',
                   side_effect=lambda target: target.unlink()) as recycler:
            rating.cleanup(item['trashed_at'] + TRASH_LIFETIME - 1)
            recycler.assert_not_called()
            rating.cleanup(item['trashed_at'] + TRASH_LIFETIME)
            recycler.assert_called_once()
        self.assertIsNone(self.store.enqueue(video,self.lib,'best'))
        self.assertEqual(rating.status()['items'],[])

    def test_trash_thumbnail_reads_only_an_active_validated_item(self):
        import base64
        from io import BytesIO
        from PIL import Image
        ratings = self.store.video_ratings
        job, source, _ = self.video()
        ratings.configure(self.garbage)
        result = ratings.set_score('one', job, None, None, 0)
        identifier = result['trash_id']
        with patch('local_video.services.local_library.windows_thumbnail',
                   side_effect=lambda path, size: Image.new('RGB',(16,9))) as thumbnail:
            response = self.service.call('video_trash_preview', {'id': identifier})
            self.assertTrue(response['ok'], response)
            raw = base64.b64decode(response['data'].split(',',1)[1])
            with Image.open(BytesIO(raw)) as image:
                self.assertEqual(image.size, (16,9))
            self.assertEqual(thumbnail.call_args.args[0].parent, self.garbage)
            ratings.restore(identifier)
            self.assertIsNone(self.service.call('video_trash_preview', {'id': identifier})['data'])
            self.assertEqual(thumbnail.call_count, 1)
            self.assertTrue(source.is_file())

    def test_restore_preserves_file_and_preexisting_positive_score(self):
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        job,path,_ = self.video()
        rating.set_score('one',job,None,None,3)
        rating.set_score('one',job,None,None,0)
        item, = rating.status()['items']
        rating.restore(item['id'])
        self.assertEqual(path.read_bytes(), b'synthetic-video')
        self.assertEqual(rating.describe('one',job,None,None)['rating'],3)
        self.assertEqual(self.store.get_many([job])[0]['state'],'completed')

    def local_video(self, key, content):
        data = f'synthetic-{key}'.encode()
        path = self.lib / (key + '.mp4')
        path.write_bytes(data)
        catalog = self.service._local.collection
        record = dict(kind='video',title=key,extension='mp4',bytes=len(data),pages=[])
        entry = catalog.add(record, key, path, self.lib, 'one', True)
        location = catalog.location_rows(entry)[0]['id']
        if content:
            model = self.store.model
            media = model.media(content, '100:'+key, 'video')
            variant = model.variant(media,'original','mp4')
            assigned = model.location(variant,self.lib,path,bytes=len(data))
            with self.store.lock,self.store.db:
                self.store.db.execute('INSERT INTO telegram_saved VALUES (?,?,?,?,?,?,?)',
                                       ('one',variant,entry,location,assigned,100,'unused'))
        return entry,location,path

    def test_telegram_tombstone_preserves_siblings_and_saved_history(self):
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        content = self.store.model.content('telegram','fixture-channel','100','Fixture','message text')
        entry, location, path = self.local_video('first',content)
        sibling, sibling_location, sibling_path = self.local_video('second',content)
        score = rating.set_score('one',None,entry,location,0,content_id=content)
        self.assertEqual(score['rating'],0)
        self.assertFalse(path.exists())
        groups = self.service._groups
        self.assertEqual([item['id'] for item in groups.telegram_card('one',content)['telegram_items']], [sibling])
        self.assertEqual(self.service._telegram._archive.saved_media('one','fixture-channel'),{'100:first','100:second'})
        rating.set_score('one',None,sibling,sibling_location,0,content_id=content)
        self.assertFalse(sibling_path.exists())
        self.assertEqual(groups.page('one','',[],False,0,50)['total'],0)
        rating.restore(score['trash_id'])
        self.assertTrue(path.is_file())
        self.assertEqual([item['id'] for item in groups.telegram_card('one',content)['telegram_items']], [entry])

    def test_replaced_local_video_is_never_moved(self):
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        entry, location, path = self.local_video('replaced', None)
        path.write_bytes(b'unrelated')
        rating.set_score('one', None, entry, location, 0)
        self.assertEqual(path.read_bytes(), b'unrelated')
        self.assertTrue(rating.status()['items'][0]['shared'])

    def test_replaced_download_with_same_size_is_not_moved(self):
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        job, path, _ = self.video()
        self.store.set_state(job, 'completed', bytes=path.stat().st_size,
                             sha256=hashlib.sha256(path.read_bytes()).hexdigest())
        path.write_bytes(b'x' * path.stat().st_size)
        with self.assertRaises(ValueError):
            rating.set_score('one', job, None, None, 0)
        self.assertTrue(path.is_file())
        self.assertEqual(rating.status()['items'], [])

    @unittest.skipUnless(os.name == 'nt', 'Windows path comparison')
    def test_duplicate_link_target_kept_across_path_case_changes(self):
        from local_video.local_collection import file_signature
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        job, path, _ = self.video()
        other, alias, _ = self.video(item='2')
        links = self.store.duplicate_links
        with links.before_recycling('x', other, alias, self.lib, file_signature(alias),
                                    Path(str(path).upper()), self.lib, file_signature(path)):
            alias.unlink()
        rating.set_score('one', job, None, None, 0)
        self.assertTrue(rating.status()['items'][0]['shared'])
        self.assertEqual(links.resolve('x', other, alias).read_bytes(), b'synthetic-video')

    def test_restart_rolls_back_interruption_before_move(self):
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        job, path, _ = self.video()
        rating.set_score('one', job, None, None, 4)
        with patch('local_video.video_ratings._move', side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                rating.set_score('one', job, None, None, 0)
        with self.assertRaises(ValueError):
            rating.set_score('one', job, None, None, 0)
        rating.cleanup()
        self.assertTrue(path.is_file())
        self.assertEqual(rating.describe('one', job, None, None)['rating'], 4)
        self.assertEqual(rating.set_score('one', job, None, None, 0)['rating'], 0)
        self.assertFalse(path.exists())

    def test_restart_keeps_both_files_if_restore_destination_is_occupied(self):
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        job, path, _ = self.video()
        identifier = rating.set_score('one', job, None, None, 0)['trash_id']
        with patch('local_video.video_ratings._move', side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                rating.restore(identifier)
        path.write_bytes(b'unrelated')
        rating.cleanup()
        self.assertEqual(rating.status()['items'][0]['id'], identifier)
        with self.assertRaises(ValueError):
            rating.restore(identifier)
        self.assertEqual(path.read_bytes(), b'unrelated')
        self.assertEqual(next(self.garbage.iterdir()).read_bytes(), b'synthetic-video')

    def test_shared_local_video_keeps_physical_other_reference(self):
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        other = self.root / 'two'
        other.mkdir()
        self.service._libraries.items.append({'id':'two','path':str(other),'name':'second'})
        entry, location, path = self.local_video('shared',None)
        self.service._local.collection.set_link(entry,'two',True)
        rating.set_score('one',None,entry,location,0)
        self.assertTrue(path.is_file())
        self.assertTrue(rating.status()['items'][0]['shared'])
        self.assertEqual(self.service._groups.page('one','',[],False,0,50)['total'],0)
        self.assertEqual(self.service._groups.page('two','',[],False,0,50)['total'],1)

    def test_trash_cover_reuses_native_asset_and_survives_reload_without_registering_a_library(self):
        from PIL import Image
        from local_video.video_ratings import VideoRatings
        cover_path = self.root/'synthetic-cover.png'
        Image.new('RGB', (32,24), 'blue').save(cover_path)
        with patch.object(self.service._native, 'choose_image', return_value=cover_path):
            updated = self.service.call('video_trash_cover', {'kind':'image', 'emoji':'📚'})
        self.assertTrue(updated['ok'], updated)
        self.assertEqual(updated['data']['emoji'], '📚')
        self.assertIsNotNone(updated['data']['cover'])
        self.assertEqual(VideoRatings(self.store, self.service._libraries).appearance()['cover'], updated['data']['cover'])
        asset = self.service.call('cover', {'id':'__video_trash__'})
        self.assertTrue(asset['data'].startswith('data:image/jpeg;base64,'))
        self.assertEqual([item['id'] for item in self.service._libraries.items], ['one'])
        self.assertEqual(self.service.call('video_trash_cover', {'kind':'reset'})['data']['emoji'], '📚')
        self.assertIsNone(self.service.call('cover', {'id':'__video_trash__'})['data'])

    def test_desktop_overview_random_omits_zero_ratings_but_keeps_siblings(self):
        rate = self.store.video_ratings
        rate.configure(self.garbage)
        x_hidden,_,_ = self.video(item='hidden')
        x_keep,_,_ = self.video(item='keep')
        local_hidden,local_location,_ = self.local_video('hidden-local',None)
        local_keep,_,_ = self.local_video('keep-local',None)
        content = self.store.model.content('telegram','fixture-channel','100','Fixture','message text')
        tg_hidden,tg_location,_ = self.local_video('hidden-tg',content)
        tg_keep,_,_ = self.local_video('keep-tg',content)
        rate.set_score('one',x_hidden,None,None,0)
        rate.set_score('one',None,local_hidden,local_location,0)
        rate.set_score('one',None,tg_hidden,tg_location,0,content_id=content)
        result = self.service.call('overview_random', {'limit':9})
        self.assertTrue(result['ok'], result)
        media = {(member['source'],member['id']) for card in result['data'] for member in card['media']}
        self.assertEqual(media, {('x',x_keep),('local',local_keep),('local',tg_keep)})

    def test_restart_recovers_file_restored_before_metadata_commit(self):
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        job,path,_ = self.video()
        rating.set_score('one',job,None,None,2)
        result = rating.set_score('one',job,None,None,0)
        identifier = result['trash_id']
        with self.store.lock,self.store.db:
            row = self.store.db.execute('SELECT dest FROM video_trash WHERE id=?',(identifier,)).fetchone()
            self.store.db.execute("UPDATE video_trash SET phase='restoring' WHERE id=?",(identifier,))
        Path(row['dest']).rename(path)
        rating.cleanup()
        self.assertTrue(path.is_file())
        self.assertEqual(rating.describe('one',job,None,None)['rating'],2)
        self.assertEqual(rating.status()['items'],[])

    def test_expiry_never_recycles_replaced_trash_file(self):
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        job,_,_ = self.video()
        result = rating.set_score('one',job,None,None,0)
        item, = rating.status()['items']
        with self.store.lock:
            row = self.store.db.execute('SELECT dest FROM video_trash WHERE id=?',(result['trash_id'],)).fetchone()
        dest = Path(row['dest'])
        dest.write_bytes(b'changed content')
        with patch('local_video.video_ratings.recycle_file') as recycle:
            rating.cleanup(item['expires_at'])
            recycle.assert_not_called()
        self.assertEqual(dest.read_bytes(),b'changed content')
        self.assertEqual(len(rating.status()['items']),1)

    def test_zero_does_not_probe_unrelated_local_files(self):
        from local_video.services import duplicates
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        entry,location,path = self.local_video('selected', None)
        others = [self.local_video('other'+str(n), None)[2] for n in range(8)]
        with patch.object(duplicates, '_location', wraps=duplicates._location) as probe:
            rating.set_score('one',None,entry,location,0)
        self.assertEqual(probe.call_count, 1)
        self.assertFalse(path.exists())
        self.assertTrue(all(other.is_file() for other in others))

    def test_revocation_during_verification_keeps_original(self):
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        job,path,_ = self.video()
        approvals = iter([True, False])
        with self.assertRaises(PermissionError):
            rating.set_score('one',job,None,None,0,authorize=lambda:next(approvals))
        self.assertTrue(path.is_file())
        self.assertIsNone(rating.describe('one',job,None,None)['rating'])
        self.assertEqual(rating.status()['items'],[])

    def test_revoked_web_permission_does_not_write_or_move(self):
        rating = self.store.video_ratings
        rating.configure(self.garbage)
        job,path,_ = self.video()
        for score in (4,0):
            with self.assertRaises(PermissionError):
                rating.set_score('one',job,None,None,score,authorize=lambda:False)
            self.assertIsNone(rating.describe('one',job,None,None)['rating'])
            self.assertTrue(path.is_file())
        self.assertEqual(rating.status()['items'],[])
