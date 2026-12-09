# SPDX-License-Identifier: GPL-2.0-only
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
        self.assertEqual(copy['library_ids'], self.ids)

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
