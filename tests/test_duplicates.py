# SPDX-License-Identifier: LicenseRef-MITNC-1.0
import hashlib
import json
import os
from pathlib import Path
import tempfile
from threading import Event
from time import monotonic, sleep
import unittest
from unittest.mock import patch

from local_video.desktop_service import DesktopService
from local_video.local_collection import file_signature, path_key
from local_video.services import duplicates


class DuplicateScanTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.service = DesktopService(self.root / 'data', self.root)
        self.addCleanup(self.service._close)
        self.db, self.lock = self.service._store.db, self.service._store.lock
        self.libs = []
        for name in ('one', 'two', 'three'):
            path = self.root / name
            path.mkdir()
            self.libs.append(dict(id=name, path=str(path)))
        self.service._libraries.items = self.libs
        self.ids = ['one', 'two']

    def call(self, action, data=None):
        response = self.service.call('duplicates_' + action, data)
        self.assertTrue(response['ok'], response)
        return response['data']

    def wait(self, state='completed'):
        deadline = monotonic() + 5
        while monotonic() < deadline:
            status = self.call('status')
            if status['state'] == state:
                return status
            self.assertNotEqual(status['state'], 'failed', status)
            sleep(.01)
        self.fail(f'Duplicate scan did not reach {state}: {status}')

    def add_x(self, lib, key, data, state='completed', filename=None):
        root = self.root / lib
        path = root / (filename or key + '.mp4')
        if data is not None:
            path.write_bytes(data)
        with self.lock, self.db:
            self.db.execute("""INSERT INTO jobs(tweet_id, media_id, author, url, source, output,
                quality, state, local_path) VALUES (?,?, 'author','unused','unused',?,'original',?,?)""",
                (key, key, str(root), state, str(path)))
        return path

    def local(self, lib, key, data=None, *, external=False, comic=False, folder=False):
        root = self.root if external else self.root / lib
        path = root / key
        if folder:
            path.mkdir()
            (path / 'page.jpg').write_bytes(b'equal!')
        else:
            path.write_bytes(data)
        with self.lock, self.db:
            entry = self.db.execute("""INSERT INTO local_entries(kind,digest,title,extension,bytes,added)
                VALUES (?,?,?,?,0,0)""", ('comic' if comic else 'image', key, key, path.suffix[1:])).lastrowid
            location = self.db.execute("""INSERT INTO local_locations(entry,path,path_key,root,directory,
                managed,owner,sig) VALUES (?,?,?,?,?,?,?,?)""", (entry, str(path), path_key(path), str(root),
                int(folder), int(not external), None if external else lib, json.dumps(file_signature(path)))).lastrowid
            self.db.execute('INSERT INTO local_memberships VALUES (?,?)', (lib, entry))
        return path, entry, location

    def test_cross_platform_content_groups_and_out_of_scope(self):
        x = self.add_x('one', 'x', b'equal!')
        self.add_x('one', 'partial', b'equal!', state='downloading')
        self.add_x('one', 'missing', None)
        self.add_x('three', 'unselected', b'equal!')
        self.add_x('two', 'same-size-different', b'differ')
        external, _, _ = self.local('two', 'external.jpg', b'equal!', external=True)
        comic, _, _ = self.local('two', 'whole.cbz', b'equal!', comic=True)
        self.local('two', 'comic-folder', comic=True, folder=True)
        telegram, entry, location = self.local('two', 'telegram.jpg', b'equal!')
        model = self.service._store.model
        content = model.content('telegram', 'channel', 'message')
        variant = model.variant(model.media(content, 'attachment', 'image'), 'original', 'jpg')
        model_location = model.location(variant, str(self.root / 'two'), str(telegram))
        with self.lock, self.db:
            self.db.execute('INSERT INTO telegram_saved VALUES (?,?,?,?,?,?,?)',
                            ('two', variant, entry, location, model_location, 1, 'unused'))
        self.call('start', {'library_ids': self.ids})
        result = self.wait()
        self.assertEqual(result['skipped'], {'incomplete': 1, 'unavailable': 1, 'folder_comic': 1})
        group, = result['groups']
        self.assertEqual(group['sha256'], hashlib.sha256(b'equal!').hexdigest())
        self.assertEqual(group['physical_copies'], 4)
        self.assertEqual(group['reclaimable_bytes'], 18)
        copies = {item['path']: item for item in group['copies']}
        self.assertEqual(set(copies), {str(x), str(external), str(comic), str(telegram)})
        self.assertTrue(copies[str(external)]['external'])
        self.assertEqual(copies[str(telegram)]['platforms'], ['telegram'])
        with patch.object(self.service._native, 'open_file', return_value=True) as opener:
            self.call('open_folder', {'path': str(x)})
            opener.assert_called_once_with(x.parent)
            self.assertFalse(self.service.call('duplicates_open_folder', {'path': str(x.parent)})['ok'])
            x.write_bytes(b'changed')
            self.assertFalse(self.service.call('duplicates_open_folder', {'path': str(x)})['ok'])

    def test_hard_link_is_only_one_copy_even_across_libraries(self):
        one = self.add_x('one', 'link', b'unique')
        alias = self.add_x('two', 'alias', None)
        os.link(one, alias)
        self.call('start', {'library_ids': self.ids})
        group, = self.wait()['groups']
        copy, = group['copies']
        self.assertEqual(group['physical_copies'], 1)
        self.assertEqual(group['reclaimable_bytes'], 0)
        self.assertEqual(copy['alias_count'], 1)
        self.assertEqual(copy['alias_paths'], [str(alias)])
        self.assertFalse(copy['recyclable'])
        self.assertEqual(copy['library_ids'], self.ids)

    def test_recycle_only_selected_copy_with_verified_survivor(self):
        one, _, _ = self.local('one', 'keep.mp4', b'copy')
        two = self.add_x('two', 'drop', b'copy')
        outside, _, _ = self.local('one', 'external.mp4', b'copy', external=True)
        self.call('start', {'library_ids': self.ids})
        group, = self.wait()['groups']
        copies = {copy['path']: copy for copy in group['copies']}
        self.assertTrue(copies[str(two)]['recyclable'])
        self.assertFalse(copies[str(outside)]['recyclable'])
        payload = {'group_id': group['id'], 'copy_ids': [copies[str(two)]['id']]}
        with patch.object(duplicates, 'recycle_file', side_effect=lambda path: path.unlink()) as recycle:
            all_ids = [copy['id'] for copy in copies.values()]
            self.assertFalse(self.service.call('duplicates_recycle',
                {**payload, 'copy_ids': all_ids})['ok'])
            self.assertFalse(self.service.call('duplicates_recycle',
                {**payload, 'copy_ids': [copies[str(outside)]['id']]})['ok'])
            one.write_bytes(b'new!')
            outside.write_bytes(b'new!')
            self.assertFalse(self.service.call('duplicates_recycle', payload)['ok'])
            self.assertTrue(two.is_file())
            recycle.assert_not_called()
            one.write_bytes(b'copy')
            with self.lock, self.db:
                self.db.execute('UPDATE local_locations SET sig=? WHERE path=?',
                                (json.dumps(file_signature(one)), str(one)))
            self.call('start', {'library_ids': self.ids})
            group, = self.wait()['groups']
            self.assertFalse(self.service.call('duplicates_recycle', payload)['ok'])
            selected = next(copy for copy in group['copies'] if copy['path'] == str(two))
            result = self.call('recycle', {'group_id': group['id'], 'copy_ids': [selected['id']]})
            self.assertEqual(result['recycled'], 1)
            self.assertEqual(result['report']['groups'], [])
            self.assertTrue(one.is_file())
            self.assertTrue(outside.is_file())
            self.assertFalse(two.exists())

    def test_new_cross_library_reference_blocks_recycle(self):
        target, entry, _ = self.local('one', 'target.jpg', b'copy')
        kept, _, _ = self.local('two', 'keep.mp4', b'copy')
        self.call('start', {'library_ids': self.ids})
        group, = self.wait()['groups']
        copy = next(copy for copy in group['copies'] if copy['path'] == str(target))
        with self.lock, self.db:
            self.db.execute('INSERT INTO local_memberships VALUES (?,?)', ('three', entry))
        with patch.object(duplicates, 'recycle_file') as recycle:
            self.assertFalse(self.service.call('duplicates_recycle',
                {'group_id': group['id'], 'copy_ids': [copy['id']]})['ok'])
            recycle.assert_not_called()
        self.assertTrue(target.is_file())
        self.assertTrue(kept.is_file())

    def test_keeper_replacement_immediately_before_recycle_is_rejected(self):
        kept = self.add_x('one', 'keep', b'copy')
        target = self.add_x('two', 'target', b'copy')
        self.call('start', {'library_ids': self.ids})
        group, = self.wait()['groups']
        copy = next(copy for copy in group['copies'] if copy['path'] == str(target))
        real_verify = duplicates.recycle_verified

        def replace_keeper(path, size, digest, recycle):
            def changed(target):
                kept.write_bytes(b'replaced')
                recycle(target)
            return real_verify(path, size, digest, changed)

        with (
            patch.object(duplicates, 'recycle_verified', side_effect=replace_keeper),
            patch.object(duplicates, 'recycle_file') as native,
        ):
            result = self.call('recycle', {'group_id': group['id'], 'copy_ids': [copy['id']]})
            self.assertEqual((result['recycled'], result['failed']), (0, 1))
            native.assert_not_called()
        self.assertTrue(target.is_file())

    def test_unfinished_job_cannot_be_a_keeper(self):
        keep = self.add_x('one', 'keep', b'copy')
        target = self.add_x('two', 'target', b'copy')
        self.call('start', {'library_ids': self.ids})
        group, = self.wait()['groups']
        selected = next(copy for copy in group['copies'] if copy['path'] == str(target))
        with self.lock, self.db:
            self.db.execute("UPDATE jobs SET state='downloading' WHERE local_path=?", (str(keep),))
        with patch.object(duplicates, 'recycle_file') as recycle:
            result = self.service.call('duplicates_recycle', {'group_id':group['id'], 'copy_ids':[selected['id']]})
            self.assertFalse(result['ok'])
            recycle.assert_not_called()

    def test_new_membership_during_verification_blocks_recycle(self):
        target, entry, _ = self.local('one', 'target.jpg', b'copy')
        self.local('two', 'keeper.jpg', b'copy')
        self.call('start', {'library_ids': self.ids})
        group, = self.wait()['groups']
        selected = next(copy for copy in group['copies'] if copy['path'] == str(target))
        verify = duplicates.recycle_verified

        def change_owner(path, size, digest, recycle):
            with self.lock, self.db:
                self.db.execute('INSERT INTO local_memberships VALUES (?,?)', ('three', entry))
            verify(path, size, digest, recycle)

        with patch.object(duplicates, 'recycle_verified', side_effect=change_owner), patch.object(duplicates, 'recycle_file') as recycle:
            result = self.call('recycle', {'group_id':group['id'], 'copy_ids':[selected['id']]})
            self.assertEqual(result['failed'], 1)
            recycle.assert_not_called()

    def test_replacement_at_failed_recycle_does_not_discard_redirect(self):
        keeper = self.add_x('one', 'keep', b'copy')
        target = self.add_x('two', 'target', b'copy')
        self.call('start', {'library_ids': self.ids})
        group, = self.wait()['groups']
        selected = next(copy for copy in group['copies'] if copy['path'] == str(target))

        def replace_source(path):
            path.write_bytes(b'another file')
            raise OSError('synthetic late failure')

        with patch.object(duplicates, 'recycle_file', side_effect=replace_source):
            result = self.call('recycle', {'group_id':group['id'], 'copy_ids':[selected['id']]})
            self.assertEqual(result['failed'], 1)
        job, = self.service._store.rows_for_tweets(['target'])
        self.assertEqual(self.service._store.duplicate_links.resolve('x', job['id'], target), keeper)

    def test_partial_recycling_removes_only_successful_copies_from_report(self):
        for name in ('keep', 'recycle', 'locked'):
            self.add_x('one', name, b'copy')
        self.call('start', {'library_ids': self.ids})
        group, = self.wait()['groups']
        selected = [copy['id'] for copy in group['copies'] if not copy['path'].endswith('keep.mp4')]

        def recycle(path):
            if path.name == 'locked.mp4':
                raise PermissionError('synthetic locked file')
            path.unlink()

        with patch.object(duplicates, 'recycle_file', side_effect=recycle):
            result = self.call('recycle', {'group_id':group['id'], 'copy_ids':selected})
        self.assertEqual((result['recycled'], result['failed']), (1, 1))
        locked = next(row for row in self.service._store.list() if row['local_path'].endswith('locked.mp4'))
        self.assertIsNone(self.service._store.duplicate_links.link('x',locked['id'],locked['local_path']))
        remaining, = result['report']['groups']
        self.assertEqual({Path(copy['path']).name for copy in remaining['copies']}, {'keep.mp4', 'locked.mp4'})
        self.assertEqual(remaining['physical_copies'], 2)
        self.assertEqual(result['report']['reclaimable_bytes'], 4)

    def test_preview_uses_scanned_copy_id_and_rechecks_path(self):
        from PIL import Image
        from io import BytesIO
        output = BytesIO()
        Image.new('RGB', (20, 12), (12, 56, 100)).save(output, 'PNG')
        first, _, _ = self.local('one', 'one.png', output.getvalue())
        self.local('two', 'two.png', output.getvalue())
        self.call('start', {'library_ids': self.ids})
        group, = self.wait()['groups']
        copy = next(copy for copy in group['copies'] if copy['path'] == str(first))
        payload = {'group_id': group['id'], 'copy_id': copy['id']}
        self.assertTrue(self.call('preview', payload).startswith('data:image/jpeg;base64,'))
        self.assertFalse(self.service.call('duplicates_preview', {**payload, 'copy_id': str(first)})['ok'])
        first.write_bytes(b'changed')
        self.assertFalse(self.service.call('duplicates_preview', payload)['ok'])

    def test_video_preview_is_scoped_loopback_ticket(self):
        from contextlib import closing
        from http.client import HTTPConnection
        from types import SimpleNamespace
        from urllib.parse import urlsplit

        first = self.add_x('one', 'first', b'0123456789')
        self.add_x('two', 'second', b'0123456789')
        self.call('start', {'library_ids': self.ids})
        group, = self.wait()['groups']
        copy = next(copy for copy in group['copies'] if copy['path'] == str(first))
        origin = 'http://127.0.0.1:12345'
        document = origin + '/index.html?desktop=1'
        self.service._window = SimpleNamespace(real_url=document, get_current_url=lambda: document)
        request = {'group_id': group['id'], 'copy_id': copy['id']}
        payload = self.call('play', request)
        self.assertNotIn(str(first), str(payload))
        url = urlsplit(payload['url'])

        def get(headers):
            with closing(HTTPConnection(url.hostname, url.port, timeout=4)) as connection:
                connection.request('GET', url.path, headers=headers)
                response = connection.getresponse()
                return response.status, response.read()

        self.assertEqual(get({'Origin':'http://invalid.test'})[0], 403)
        self.assertEqual(get({'Origin':origin, 'Range':'bytes=2-5'}), (206, b'2345'))
        self.assertTrue(self.service.call('video_close', {'token': payload['token']})['ok'])
        self.assertEqual(get({'Origin':origin})[0], 404)
        first.write_bytes(b'changed')
        self.assertFalse(self.service.call('duplicates_play', request)['ok'])

    def test_recycle_preserves_x_and_telegram_cards_and_scan_history(self):
        from local_video.discovery import Video
        from local_video.store import Store

        tag_bytes = b'identical video'
        x = self.add_x('one', '17', tag_bytes)
        keeper = self.add_x('two', '20', tag_bytes)
        tg, entry, location = self.local('one', 'telegram-copy.mp4', tag_bytes)
        store = self.service._store
        model = store.model
        content = model.content('telegram', 'peer', '100', 'channel', 'Keep the card')
        variant = model.variant(model.media(content, '100:1', 'video'), 'original', 'mp4')
        assigned = model.location(variant, str(self.root / 'one'), str(tg), bytes=len(tag_bytes))
        with self.lock, self.db:
            self.db.execute('UPDATE local_entries SET kind=?, bytes=? WHERE id=?', ('video', len(tag_bytes), entry))
            self.db.execute('INSERT INTO telegram_saved VALUES (?,?,?,?,?,?,?)',
                            ('one', variant, entry, location, assigned, 100, 'unused'))
            self.db.execute("UPDATE jobs SET tweet_text='Keep the X card',bytes=? WHERE local_path=?",
                            (len(tag_bytes),str(x)))
            job_id = self.db.execute('SELECT id FROM jobs WHERE local_path=?',(str(x),)).fetchone()[0]
        self.service._local.collection.set_tags(entry, ['keep-me'])
        self.call('start', {'library_ids': self.ids})
        group, = self.wait()['groups']
        selected = [copy['id'] for copy in group['copies'] if copy['path'] in (str(x),str(tg))]
        with patch.object(duplicates, 'recycle_file', side_effect=lambda path: path.unlink()):
            result = self.call('recycle', {'group_id':group['id'], 'copy_ids':selected})
        self.assertEqual(result['recycled'], 2)
        self.assertFalse(x.exists())
        self.assertFalse(tg.exists())
        self.assertEqual(self.service._playback._saved_path({'id':job_id})[0], keeper)
        self.assertEqual(self.service._playback._local_path({'id':entry,'location_id':location})[0], keeper)
        card = self.service._groups.telegram_card('one', content)
        self.assertEqual(card['body'], 'Keep the card')
        self.assertEqual(card['tags'], ['keep-me'])
        self.assertEqual(card['locations'][0]['state'], 'available')
        self.assertFalse(card['locations'][0]['manageable'])
        self.assertEqual(store.get_many([job_id])[0]['tweet_text'], 'Keep the X card')
        self.assertIsNone(self.service._local.collection.get_location(entry,location))
        self.assertEqual(self.service._telegram._archive.saved_media('one','peer'), {'100:1'})
        telegram = self.service._telegram
        scanned = {'state':'ready','items':{'synthetic':{'peer_id':'peer','message_id':'100','media_id':'1'}}}
        with (
            patch.object(telegram, '_get_scan', return_value=scanned),
            patch.object(telegram._transport, 'status', return_value={'authorized':True}),
        ):
            self.assertEqual(telegram.enqueue({'scan_id':'synthetic','ids':['synthetic'],'library_id':'one'}),0)
        self.assertFalse(telegram._queue.busy())
        video = Video('17', '17', 'author', 'https://video.twimg.com/test.mp4', 'https://x.com/author/status/17')
        self.assertEqual(store.enqueue(video, self.root/'one', 'best'), job_id)
        self.assertFalse(store.claim(job_id))
        self.assertEqual(store.get_many([job_id])[0]['state'], 'completed')
        self.call('start', {'library_ids':self.ids})
        self.assertEqual(self.wait()['skipped'].get('unavailable',0),0)
        reopened = Store(self.root / 'data' / 'queue.sqlite3')
        try:
            self.assertEqual(reopened.duplicate_links.resolve('x',job_id,x), keeper)
        finally:
            reopened.close()

    def test_recycling_a_previous_keeper_updates_incoming_references(self):
        old = self.add_x('one', 'first', b'duplicated bytes')
        keeper = self.add_x('two', 'second', b'duplicated bytes')
        final = self.add_x('three', 'final', b'duplicated bytes')
        store = self.service._store
        job_ids = {row['local_path']:row['id'] for row in store.list()}
        for selected, libraries in ((old,['one','two']), (keeper,['two','three'])):
            self.call('start', {'library_ids': libraries})
            group, = self.wait()['groups']
            copy = next(copy for copy in group['copies'] if copy['path'] == str(selected))
            with patch.object(duplicates, 'recycle_file', side_effect=lambda path: path.unlink()):
                self.assertEqual(self.call('recycle', {'group_id':group['id'],'copy_ids':[copy['id']]})['recycled'],1)
        self.assertEqual(self.service._playback._saved_path({'id':job_ids[str(old)]})[0],final)
        self.assertEqual(self.service._playback._saved_path({'id':job_ids[str(keeper)]})[0],final)
        final.write_bytes(b'keeper was replaced')
        with self.assertRaises(ValueError):
            self.service._playback._saved_path({'id':job_ids[str(old)]})

    def batch_request(self, plan, *entries):
        return {'plan_id':plan['plan_id'], 'keep_selections':[
            {'group_id':group['id'],'copy_ids':[copy['id'] for copy in copies]}
            for group, copies in entries
        ]}

    def test_batch_explicit_keeper_in_either_library_and_skip_unchecked_groups(self):
        first = self.add_x('one','a',b'same library')
        second = self.add_x('one','b',b'same library')
        one = self.add_x('one','c',b'cross library')
        two = self.add_x('two','d',b'cross library')
        self.call('start', {'library_ids':self.ids})
        self.wait()
        old = self.call('batch_plan')
        plan = self.call('batch_plan')
        self.assertEqual(plan['skipped'],0)
        same = next(group for group in plan['groups'] if group['library_ids'] == ['one'])
        cross = next(group for group in plan['groups'] if group['library_ids'] == ['one','two'])
        keep = next(copy for copy in cross['copies'] if copy['path'] == str(one))
        def apply(request):
            return self.service.call('duplicates_batch_apply',request)
        with patch.object(duplicates,'recycle_file',side_effect=lambda path:path.unlink()) as recycle:
            self.assertFalse(apply(self.batch_request(old,(cross,[keep])))['ok'])
            self.assertFalse(apply(self.batch_request(plan,(cross,[keep]),({'id':'unknown'},[keep])))['ok'])
            self.assertFalse(apply(self.batch_request(plan,(cross,[keep]),(cross,[keep])))['ok'])
            self.assertFalse(apply({'plan_id':plan['plan_id'],'group_ids':[cross['id']]})['ok'])
            recycle.assert_not_called()
            result = self.call('batch_apply',self.batch_request(plan,(same,[]),(cross,[keep])))
            self.assertEqual((result['recycled'],result['failed'],result['skipped']),(1,0,1))
            recycle.assert_called_once_with(two)
            self.assertTrue(one.exists() and first.exists() and second.exists())
            self.assertFalse(apply(self.batch_request(plan,(cross,[keep])))['ok'])

    def test_batch_keeps_multiple_marked_copies_and_repoints_to_same_library(self):
        remove = self.add_x('two','remove',b'one duplicate group')
        cross = self.add_x('one','cross',b'one duplicate group')
        same = self.add_x('two','same',b'one duplicate group')
        self.call('start', {'library_ids':self.ids})
        self.wait()
        plan = self.call('batch_plan')
        group, = plan['groups']
        copies = {Path(copy['path']):copy for copy in group['copies']}
        def apply(*keepers):
            return self.service.call('duplicates_batch_apply', self.batch_request(plan,(group,keepers)))
        with patch.object(duplicates,'recycle_file',side_effect=lambda path:path.unlink()) as recycle:
            self.assertFalse(apply(copies[cross],copies[cross])['ok'])
            self.assertFalse(apply({'id':'unknown'})['ok'])
            recycle.assert_not_called()
            result = apply(copies[cross],copies[same])
            self.assertTrue(result['ok'],result)
            self.assertEqual(result['data']['recycled'],1)
            recycle.assert_called_once_with(remove)
        self.assertTrue(cross.exists() and same.exists())
        job = next(row for row in self.service._store.list() if row['local_path'] == str(remove))
        self.assertEqual(self.service._playback._saved_path({'id':job['id']})[0],same)

    def test_batch_noop_when_no_copies_or_every_copy_is_marked(self):
        for name in ('a','b'):
            self.add_x('one',name,b'all remain')
        self.call('start',{'library_ids':self.ids})
        self.wait()
        with patch.object(duplicates,'recycle_file') as recycle:
            for select_all in (False,True):
                plan = self.call('batch_plan')
                group, = plan['groups']
                result = self.call('batch_apply',self.batch_request(plan,(group,group['copies'] if select_all else [])))
                self.assertEqual((result['recycled'],result['skipped']),(0,1))
            recycle.assert_not_called()

    def test_batch_repoints_two_previous_keepers_without_counting_old_paths_as_missing(self):
        old_a = self.add_x('one','old-a',b'shared duplicate')
        keeper_a = self.add_x('two','keeper-a',b'shared duplicate')
        with patch.object(duplicates,'recycle_file',side_effect=lambda path:path.unlink()):
            def keep(source, ids):
                self.call('start',{'library_ids':ids})
                group, = self.wait()['groups']
                old = next(copy for copy in group['copies'] if copy['path'] == str(source))
                self.assertEqual(self.call('recycle',{'group_id':group['id'],'copy_ids':[old['id']]})['recycled'],1)

            keep(old_a,['one','two'])
            old_b = self.add_x('three','old-b',b'shared duplicate')
            keeper_b = self.add_x('three','keeper-b',b'shared duplicate')
            keep(old_b,['three'])
            missing = self.add_x('one','missing',None)
            self.call('start',{'library_ids':['one','two','three']})
            report = self.wait()
            self.assertEqual(report['skipped'],{'unavailable':1})
            hidden, = self.call('skip_details',{'offset':0})['items']
            self.assertEqual((hidden['reason'],hidden['library_id'],hidden['platform']),('unavailable','one','x'))
            self.assertNotIn('path',hidden)
            self.assertEqual(self.call('skip_details',{'offset':0,'include_paths':True})['items'][0]['path'],str(missing))
            self.assertEqual(self.call('skip_details',{'offset':1})['items'],[])
            plan = self.call('batch_plan')
            group, = plan['groups']
            self.assertEqual(group['must_keep_ids'],[])
            retained = next(copy for copy in group['copies'] if copy['path'] == str(keeper_a))
            self.assertEqual(len(group['linked_copy_ids']),2)
            result = self.call('batch_apply',self.batch_request(plan,(group,[retained])))
            self.assertEqual(result['recycled'],1)
        self.assertFalse(keeper_b.exists())
        rows = self.service._store.list()
        for source in (old_a,old_b,keeper_b):
            job = next(row for row in rows if row['local_path'] == str(source))
            self.assertEqual(self.service._playback._saved_path({'id':job['id']})[0],keeper_a)

        keeper_a.unlink()
        self.call('start',{'library_ids':['one','two','three']})
        self.assertEqual(self.wait()['skipped'],{'unavailable':5})

    def test_batch_does_not_recycle_when_an_incoming_reference_changes_after_plan(self):
        original = self.add_x('one','old',b'dup')
        keeper = self.add_x('two','keep',b'dup')
        self.call('start',{'library_ids':self.ids})
        group, = self.wait()['groups']
        old = next(copy for copy in group['copies'] if copy['path'] == str(original))
        with patch.object(duplicates,'recycle_file',side_effect=lambda path:path.unlink()):
            self.assertEqual(self.call('recycle',{'group_id':group['id'],'copy_ids':[old['id']]})['recycled'],1)
        other = self.add_x('one','other',b'dup')
        self.call('start',{'library_ids':self.ids})
        self.wait()
        plan = self.call('batch_plan')
        group, = plan['groups']
        retained = next(copy for copy in group['copies'] if copy['path'] == str(other))
        self.assertEqual(group['must_keep_ids'],[])
        with self.lock, self.db:
            self.db.execute("UPDATE duplicate_links SET target_sig='[]' WHERE target_path=?",(str(keeper),))
        with patch.object(duplicates,'recycle_file') as recycle:
            result = self.call('batch_apply',self.batch_request(plan,(group,[retained])))
            self.assertEqual(result['recycled'],0)
            source = next(copy for copy in group['copies'] if copy['path'] == str(keeper))
            self.assertFalse(self.service.call('duplicates_recycle',
                {'group_id':group['id'],'copy_ids':[source['id']]})['ok'])
            recycle.assert_not_called()
        self.assertTrue(keeper.exists())
        changed, = self.call('batch_plan')['groups']
        self.assertEqual(changed['must_keep_ids'],[copy['id'] for copy in changed['copies'] if copy['path'] == str(keeper)])

    def test_batch_merges_shared_locations_without_losing_collections(self):
        removed, entry, loc = self.local('one','telegram.mp4',b'cross copy')
        kept, kept_entry, _ = self.local('two','local.mp4',b'cross copy')
        store = self.service._store
        model = store.model
        content = model.content('telegram','chat','1','source','preserved caption')
        variant = model.variant(model.media(content,'1:1','image'),'original','mp4')
        location = model.location(variant,str(self.root/'one'),str(removed))
        with self.lock,self.db:
            self.db.executemany('INSERT INTO local_memberships VALUES (?,?)',[('two',entry),('one',kept_entry)])
            self.db.execute('INSERT INTO telegram_saved VALUES (?,?,?,?,?,?,?)',
                            ('one',variant,entry,loc,location,1,'unused'))
        self.service._local.collection.set_tags(entry,['keep-tag'])
        self.call('start',{'library_ids':self.ids})
        self.wait()
        plan = self.call('batch_plan')
        group, = plan['groups']
        self.assertEqual(len(group['shared_copy_ids']),2)
        self.assertEqual(group['must_keep_ids'],[])
        retain = next(copy for copy in group['copies'] if copy['path']==str(kept))
        request = self.batch_request(plan,(group,[retain]))
        with patch.object(duplicates,'recycle_file',side_effect=PermissionError('synthetic')):
            self.assertEqual(self.call('batch_apply',request)['failed'],1)
        self.assertIsNone(store.duplicate_links.link('local',loc,removed))
        self.assertTrue(removed.exists())
        plan = self.call('batch_plan')
        with patch.object(duplicates,'recycle_file',side_effect=lambda path:path.unlink()):
            self.assertEqual(self.call('batch_apply',self.batch_request(plan,(group,[retain])))['recycled'],1)
        self.assertFalse(removed.exists())
        self.assertEqual(self.service._local.collection.get_location(entry,loc,follow_duplicates=True)['path'],str(kept))
        self.assertEqual(self.service._groups.telegram_card('one',content)['body'],'preserved caption')
        self.assertEqual(self.service._groups.telegram_card('one',content)['tags'],['keep-tag'])
        self.assertEqual({row[0] for row in self.db.execute('SELECT library FROM local_memberships WHERE entry=?',(entry,))},
                         {'one','two'})
        link = store.duplicate_links.link('local',loc,removed)
        self.assertEqual(link['source_root'],str(self.root/'one'))
        self.assertEqual(link['target_root'],str(self.root/'two'))

    def test_batch_shared_reference_change_skips_group(self):
        first, entry, _ = self.local('one','first.jpg',b'cross copy')
        keep, kept_entry, _ = self.local('two','second.jpg',b'cross copy')
        with self.lock,self.db:
            self.db.executemany('INSERT INTO local_memberships VALUES (?,?)',[('two',entry),('one',kept_entry)])
        self.call('start',{'library_ids':self.ids})
        self.wait()
        plan = self.call('batch_plan')
        group, = plan['groups']
        retain = next(copy for copy in group['copies'] if copy['path']==str(keep))
        with self.lock,self.db:
            self.db.execute('INSERT INTO local_memberships VALUES (?,?)',('three',entry))
        with patch.object(duplicates,'recycle_file') as recycle:
            self.assertEqual(self.call('batch_apply',self.batch_request(plan,(group,[retain])))['skipped'],1)
            recycle.assert_not_called()
        self.assertTrue(first.exists())

    def test_skip_details_identify_tasks_and_ignore_missing_media_without_download(self):
        missing = self.add_x('one','missing',None)
        self.add_x('one','pending',None,state='failed')
        with self.lock,self.db:
            self.db.execute("UPDATE jobs SET tweet_text='private caption' WHERE local_path=?",(str(missing),))
        store = self.service._store
        self.call('start',{'library_ids':self.ids})
        self.wait()
        rows = self.call('skip_details',{'include_paths':True})['items']
        incomplete = next(row for row in rows if row['reason']=='incomplete')
        unavailable = next(row for row in rows if row['reason']=='unavailable')
        self.assertIn('pending',incomplete['title'])
        self.assertEqual(incomplete['task_state'],'failed')
        self.assertEqual(unavailable['cause'],'file_missing')
        self.assertEqual(unavailable['body'],'private caption')
        self.assertFalse(self.service.call('duplicates_skip_ignore',{'id':unavailable['id'],'confirmed':False})['ok'])
        self.assertFalse(self.service.call('duplicates_skip_ignore',{'id':'forged','confirmed':True})['ok'])
        self.call('skip_ignore',{'id':unavailable['id'],'confirmed':True})
        self.call('start',{'library_ids':self.ids})
        self.assertEqual(self.wait()['skipped'],{'incomplete':1})
        row = store.rows_for_tweets(['missing'])[0]
        self.assertEqual((row['state'],row['local_path'],row['tweet_text']),('media_ignored','',''))
        from local_video.discovery import Video
        self.assertIsNone(store.enqueue(Video('missing','missing','author','unused','unused'),self.root/'one','best'))
        self.assertIsNotNone(store.enqueue(Video('missing','sibling','author','unused','unused'),self.root/'one','best'))

    def test_ignore_failed_job_preserves_file_that_reappeared(self):
        target = self.add_x('one', 'target', None, state='failed')
        self.call('start', {'library_ids': self.ids})
        self.wait()
        row, = self.call('skip_details')['items']
        target.write_bytes(b'copy')
        result = self.service.call('duplicates_skip_ignore', {'id':row['id'], 'confirmed':True})
        self.assertFalse(result['ok'])
        job, = self.service._store.rows_for_tweets(['target'])
        self.assertEqual((job['state'], job['local_path']), ('failed', str(target)))

    def test_telegram_failed_task_checks_actual_download_directory_before_ignore(self):
        root = self.root / 'one'
        target = root / 'Telegram' / 'job-file.jpg'
        target.parent.mkdir()
        with self.lock, self.db:
            self.db.execute("""INSERT INTO telegram_downloads
                (id, library_id, peer_id, message_id, media_id, payload, state, root, filename, total)
                VALUES ('job','one','peer','10','1','{}','failed',?,?,4)""", (str(root), target.name))
        self.call('start', {'library_ids': self.ids})
        self.wait()
        row, = self.call('skip_details', {'include_paths':True})['items']
        self.assertEqual(row['path'], str(target))
        target.write_bytes(b'copy')
        request = {'id':row['id'], 'confirmed':True}
        self.assertFalse(self.service.call('duplicates_skip_ignore', request)['ok'])
        self.assertEqual(self.db.execute('SELECT state FROM telegram_downloads').fetchone()[0], 'failed')
        target.unlink()
        self.call('skip_ignore', request)
        self.assertEqual(self.db.execute('SELECT state FROM telegram_downloads').fetchone()[0], 'media_ignored')

    def test_telegram_missing_ignore_removes_only_selected_archive_and_blocks_requeue(self):
        path, entry, loc = self.local('one','missing.jpg',b'missing data')
        other, other_entry, other_loc = self.local('one','sibling.jpg',b'existing data')
        store = self.service._store
        model = store.model
        content = model.content('telegram','peer','10','channel','has two media')
        with self.lock,self.db:
            for order,(candidate,e,l) in enumerate(((path,entry,loc),(other,other_entry,other_loc)),1):
                variant = model.variant(model.media(content,f'10:{order}','image'),'original','jpg')
                assigned = model.location(variant,str(self.root/'one'),str(candidate))
                self.db.execute('INSERT INTO telegram_saved VALUES (?,?,?,?,?,?,?)',('one',variant,e,l,assigned,order,''))
        path.unlink()
        self.call('start',{'library_ids':self.ids})
        self.wait()
        row, = self.call('skip_details',{'include_paths':True})['items']
        self.assertEqual((row['task_ref'],row['body']),('10:1','has two media'))
        self.call('skip_ignore',{'id':row['id'],'confirmed':True})
        self.assertEqual(self.service._telegram._archive.saved_media('one','peer'),{'10:1','10:2'})
        self.assertEqual([r[0] for r in self.db.execute('SELECT entry FROM telegram_saved')],[other_entry])
        card = self.service._groups.telegram_card('one',content)
        self.assertEqual(card['body'],'has two media')
        self.assertEqual(len(card['locations']),1)
        self.assertTrue(other.exists())
        other.unlink()
        self.call('start',{'library_ids':self.ids})
        self.wait()
        last, = self.call('skip_details',{'include_paths':True})['items']
        self.call('skip_ignore',{'id':last['id'],'confirmed':True})
        with self.assertRaises(ValueError):
            self.service._groups.telegram_card('one',content)
        self.assertEqual(self.db.execute('SELECT text FROM model_contents WHERE id=?',(content,)).fetchone()[0],'')
        self.assertEqual(self.service._telegram._archive.saved_media('one','peer'),{'10:1','10:2'})

    def test_batch_plan_pages_at_most_fifty_groups(self):
        for n in range(52):
            for suffix in ('a','b'):
                self.add_x('one',f'{n}-{suffix}',n.to_bytes(2,'big'))
        self.call('start',{'library_ids':self.ids})
        self.assertEqual(len(self.wait()['groups']),52)
        first = self.call('batch_plan')
        self.assertEqual(len(first['groups']),50)
        self.assertEqual(first['next_offset'],50)
        rest = self.call('batch_plan',{'offset':first['next_offset']})
        self.assertEqual(len(rest['groups']),2)
        self.assertIsNone(rest['next_offset'])
        self.assertFalse({row['id'] for row in first['groups']} & {row['id'] for row in rest['groups']})
        old, = first['groups'][:1]
        self.assertFalse(self.service.call('duplicates_batch_apply',
                         self.batch_request(rest,(old,[old['copies'][0]])))['ok'])

    def test_batch_rechecks_each_group_and_skips_changed_file(self):
        for pair in ('aa','bb'):
            for index in range(2):
                self.add_x('one',f'{pair}{index}',pair.encode('ascii'))
        self.call('start',{'library_ids':self.ids})
        self.wait()
        plan = self.call('batch_plan')
        changed, intact = plan['groups']
        changed_keep, changed_remove = changed['copies']
        intact_keep, intact_remove = intact['copies']
        Path(changed_keep['path']).write_bytes(b'now different')
        with patch.object(duplicates,'recycle_file',side_effect=lambda path:path.unlink()):
            result = self.call('batch_apply',self.batch_request(plan,(changed,[changed_keep]),(intact,[intact_keep])))
        self.assertEqual((result['recycled'],result['failed'],result['skipped']),(1,0,1))
        self.assertTrue(Path(changed_remove['path']).exists())
        self.assertTrue(Path(intact_keep['path']).exists())
        self.assertFalse(Path(intact_remove['path']).exists())
        next_plan = self.call('batch_plan')
        self.call('start',{'library_ids':self.ids})
        self.wait()
        self.assertFalse(self.service.call('duplicates_batch_apply',
                                          self.batch_request(next_plan,(changed,[changed_keep])))['ok'])

    def test_batch_expires_and_os_failure_stops_only_affected_group(self):
        for pair, count in (('aa',3),('bb',2)):
            for index in range(count):
                self.add_x('one',f'{pair}{index}',pair.encode('ascii'))
        self.call('start',{'library_ids':self.ids})
        self.wait()
        plan = self.call('batch_plan')
        triple, double = plan['groups']
        triple_keep, *triple_recycle = triple['copies']
        double_keep, double_recycle = double['copies']
        entries = ((triple,[triple_keep]),(double,[double_keep]))
        with patch.object(duplicates,'monotonic',return_value=monotonic()+duplicates._BATCH_TTL+1):
            self.assertFalse(self.service.call('duplicates_batch_apply',self.batch_request(plan,*entries))['ok'])
        plan = self.call('batch_plan')
        blocked = Path(triple_recycle[0]['path'])
        def recycle_path(path):
            if path == blocked:
                raise PermissionError('synthetic denied operation')
            path.unlink()
        with patch.object(duplicates,'recycle_file',side_effect=recycle_path) as recycle:
            result = self.call('batch_apply',self.batch_request(plan,*entries))
        self.assertEqual((result['recycled'],result['failed'],result['skipped']),(1,2,0))
        self.assertEqual([call.args[0] for call in recycle.call_args_list],
                         [blocked,Path(double_recycle['path'])])
        self.assertTrue(all(Path(copy['path']).exists() for copy in [triple_keep,*triple_recycle,double_keep]))

    def test_hash_cache_reuses_unchanged_only(self):
        candidate = self.add_x('one', 'one', b'like')
        self.add_x('two', 'two', b'like')
        with patch.object(duplicates, '_read_hash', wraps=duplicates._read_hash) as read:
            for _ in range(2):
                self.call('start', {'library_ids': self.ids})
                self.assertEqual(self.wait()['reclaimable_bytes'], 4)
            self.assertEqual(read.call_count, 2)
            stamp = candidate.stat().st_mtime_ns
            candidate.write_bytes(b'unlike'[:4])
            os.utime(candidate, ns=(stamp, stamp + 1_000_000))
            self.call('start', {'library_ids': self.ids})
            self.assertEqual(self.wait()['groups'], [])
            self.assertEqual(read.call_count, 3)

    def test_pending_layout_skips_only_the_affected_library(self):
        self.add_x('one', 'first', b'data')
        self.add_x('one', 'second', b'data')
        self.add_x('two', 'other', b'data')
        for item in self.service._libraries.items:
            if item['id'] == 'two':
                item['auto_flatten_pending'] = True
        self.call('start', {'library_ids': self.ids})
        result = self.wait()
        self.assertEqual(result['skipped'], {'migrating': 1})
        self.assertEqual(result['hash_total'], 2)
        self.assertEqual(len(result['groups']), 1)

    def test_migrating_library_is_not_hashed(self):
        self.add_x('one', 'first', b'data')
        self.add_x('two', 'other', b'data')
        with self.lock, self.db:
            self.db.execute("""INSERT INTO library_moves(id,token,source,destination,source_id,
                destination_id,phase,status,file_count,total_bytes,free_bytes)
                VALUES ('two','move',?,?,'two','destination','copy','paused',1,4,100)""",
                (str(self.root / 'two'), str(self.root / 'destination')))
        self.call('start', {'library_ids': self.ids})
        result = self.wait()
        self.assertEqual(result['skipped'], {'migrating': 1})
        self.assertEqual(result['hash_total'], 0)
        self.assertEqual(result['groups'], [])

    def test_replaced_file_during_hash_does_not_enter_report(self):
        replaced = self.add_x('one', 'first', b'data')
        self.add_x('two', 'other', b'data')
        real_read = duplicates._read_hash

        def replace_after_hash(path, expected, checkpoint):
            digest = real_read(path, expected, checkpoint)
            if path == replaced:
                path.write_bytes(b'different')
            return digest

        with patch.object(duplicates, '_read_hash', side_effect=replace_after_hash):
            self.call('start', {'library_ids': self.ids})
            result = self.wait()
        self.assertEqual(result['skipped'], {'changed': 1})
        self.assertEqual(result['groups'], [])

    def test_pause_resume_cancel_and_invalid_library(self):
        self.add_x('one', 'first', b'data')
        self.add_x('two', 'other', b'data')
        started, proceed = Event(), Event()
        self.addCleanup(proceed.set)
        self.assertFalse(self.service.call('duplicates_start', {'library_ids': ['bad']})['ok'])

        def slow(path, expected, checkpoint):
            started.set()
            if not proceed.wait(5):
                raise AssertionError('hash test did not release worker')
            return duplicates_read(path, expected, checkpoint)

        duplicates_read = duplicates._read_hash
        with patch.object(duplicates, '_read_hash', side_effect=slow):
            self.call('start', {'library_ids': self.ids})
            self.assertTrue(started.wait(5))
            self.assertEqual(self.call('pause')['state'], 'paused')
            self.assertEqual(self.call('resume')['state'], 'running')
            self.call('pause')
            self.call('cancel')
            proceed.set()
            self.assertEqual(self.wait('canceled')['groups'], [])


if __name__ == '__main__':
    unittest.main()
