import io
from hashlib import sha256
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock, patch
from zipfile import ZipFile

from PIL import Image

from local_video.desktop_service import DesktopService
from local_video.discovery import Video
from local_video.local_import_files import fingerprint


class LibraryRootScanTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.folder = self.root / 'library'
        self.folder.mkdir()
        self.service = DesktopService(self.root / 'data', self.root / 'home')
        self.addCleanup(self.service._close)
        self.local = self.service._local
        self.library = self.service._libraries.add('测试库', self.folder)['id']

    def wait(self, job, stage):
        end = time.monotonic() + 5
        while time.monotonic() < end:
            result = self.local.status({'id': job})
            if result['stage'] not in ('scanning', 'importing'):
                self.assertEqual(result['stage'], stage, result)
                return result
            time.sleep(.02)
        self.fail(f'任务等待超时: {job}')

    def png(self, path, color):
        path.parent.mkdir(parents=True, exist_ok=True)
        Image.new('RGB', (16, 17), color).save(path)

    def scan(self, **kwargs):
        job = self.local.scan_library({'library_id': self.library, **kwargs})['id']
        return job, self.wait(job, 'preview')

    def entries(self):
        return self.local.page({'library_id': self.library})['items']

    def confirm(self, job):
        self.local.start({'id': job})
        return self.wait(job, 'completed')

    def test_incremental_scan_skips_existing_and_reoffers_unconfirmed_media(self):
        old = self.folder / 'nested' / 'already.png'
        self.png(old, 'red')
        self.confirm(self.scan()[0])
        new = self.folder / 'nested' / 'new.png'
        self.png(new, 'blue')
        with patch('local_video.services.local_library.fingerprint', wraps=fingerprint) as hashed:
            job, preview = self.scan()
            self.assertEqual([row['title'] for row in preview['items']], ['new'])
            self.assertEqual([call.args[0] for call in hashed.call_args_list], [new])
        self.local.cancel({'id': job})
        self.local.scan_inventories.clear()
        job, preview = self.scan()
        self.assertEqual([row['title'] for row in preview['items']], ['new'])
        self.confirm(job)
        self.assertEqual(self.scan()[1]['items'], [])
        self.assertEqual(self.scan(reconcile=True)[1]['missing'], 0)

    def test_drive_root_requires_an_explicit_subfolder(self):
        volume = Path(self.folder.anchor)
        self.png(self.folder / 'picked.png', 'red')
        library = self.service._libraries.get(self.library)
        with patch.object(self.service._libraries, 'get', return_value={**library, 'path': str(volume)}), \
                patch.object(self.service._native, 'choose_folder', side_effect=[None, str(volume), str(self.folder)]):
            self.assertIsNone(self.local.scan_library({'library_id': self.library}))
            with self.assertRaisesRegex(ValueError, '子文件夹'):
                self.local.scan_library({'library_id': self.library})
            _, preview = self.scan()
            self.assertEqual([row['title'] for row in preview['items']], ['picked'])

    def test_incremental_comic_append_retains_order_cover_and_entry(self):
        self.service._libraries.update(self.library, scan_mode='comic')
        book = self.folder / 'book'
        self.png(book / 'chapter 1' / '1.png', 'red')
        self.png(book / 'chapter 1' / '2.png', 'blue')
        self.confirm(self.scan()[0])
        identifier = self.entries()[0]['id']
        order = ['chapter 1/2.png', 'chapter 1/1.png']
        self.local.comic_update({'id': identifier, 'order': order, 'cover': order[1], 'page': 1})
        self.assertEqual(self.scan()[1]['items'], [])
        self.png(book / 'chapter 1' / '3.png', 'green')
        job, preview = self.scan()
        self.assertEqual([row['update_pages'] for row in preview['items']], [1])
        self.confirm(job)
        self.assertEqual([item['id'] for item in self.entries()], [identifier])
        state = self.local.comic_get({'id': identifier})
        self.assertEqual([page['id'] for page in state['pages']], [*order, 'chapter 1/3.png'])
        self.assertEqual((state['cover'], state['page']), (order[1], 1))

    def test_disabling_comic_progress_preserves_last_saved_position(self):
        self.service._libraries.update(self.library, scan_mode='comic')
        book = self.folder / 'book'
        for page, color in enumerate(('red', 'blue', 'green')):
            self.png(book / f'{page}.png', color)
        self.confirm(self.scan()[0])
        identifier = self.entries()[0]['id']
        update = lambda page: self.service.call('local_comic_update', {'id': identifier, 'page': page})['data']
        self.assertEqual(update(2)['page'], 2)
        self.assertTrue(self.service.call('settings', {'comic_remember_progress': False})['ok'])
        self.assertEqual(update(1)['page'], 2)
        self.assertFalse(self.service.call('local_comic_get', {'id': identifier})['data']['remember_progress'])
        self.assertTrue(self.service.call('settings', {'comic_remember_progress': True})['ok'])
        self.assertEqual(self.service.call('local_comic_get', {'id': identifier})['data']['page'], 2)

    def test_tag_picker_combines_libraries_and_records_successful_additions(self):
        self.png(self.folder / 'picked.png', 'red')
        self.confirm(self.scan()[0])
        identifier = self.entries()[0]['id']
        other = self.service._libraries.get()
        self.service._store.enqueue(Video('123', '1', 'fixture', 'https://video.twimg.com/sample.mp4',
                                          'https://x.com/fixture/status/123'), other['path'], 'best')
        self.assertTrue(self.service.call('tags_set', {'id': '123', 'tags': ['Archive']})['ok'])
        self.assertTrue(self.service.call('local_media_tags', {'id': identifier, 'tags': ['旅行']})['ok'])
        self.assertTrue(self.service.call('tags_set', {'id': '123', 'tags': ['#Archive']})['ok'])
        data = self.service.call('tag_picker', {'library_id': self.library})['data']
        self.assertEqual(data['recent'][:2], ['旅行', 'archive'])
        self.assertEqual({row['name']: row['count'] for row in data['tags']}, {'Archive': 0, '旅行': 1})
        self.assertTrue(self.service.call('tag_rename', {'old': 'Archive', 'new': '素材'})['ok'])
        self.assertTrue(self.service.call('tag_delete', {'name': '旅行'})['ok'])
        data = self.service.call('tag_picker', {'library_id': other['id']})['data']
        self.assertEqual(data['recent'], ['素材'])
        self.assertEqual(data['tags'], [{'normalized': '素材', 'name': '素材', 'count': 1}])

    def test_recursive_originals_relocation_file_operations_and_scan_exclusions(self):
        source = self.folder / 'sub' / 'picture.png'
        self.png(source, 'red')
        self.png(self.folder / 'X2LT本地' / 'old-copy.png', 'black')
        job, status = self.scan()
        self.assertEqual(status['total'], 1)
        self.assertEqual(self.entries(), [])
        self.confirm(job)
        entry = self.entries()[0]
        self.assertTrue(entry['locations'][0]['manageable'])
        self.assertTrue(entry['locations'][0]['recyclable'])
        identifier = entry['id']
        location = entry['locations'][0]['id']
        self.local.tags({'id': identifier, 'tags': ['保留']})

        renamed = source.with_name('moved.png')
        source.rename(renamed)
        job, status = self.scan(reconcile=True)
        self.assertEqual(status['already'], 1)
        self.assertEqual(status['missing'], 1)
        self.confirm(job)
        entry = self.entries()[0]
        self.assertEqual(entry['tags'], ['保留'])
        self.assertEqual(entry['locations'][0]['id'], location)
        self.assertEqual(entry['locations'][0]['label'], 'moved.png')

        request = dict(id=identifier, library_id=self.library, location_id=location)
        with self.assertRaises(ValueError):
            self.local.manage_file({**request, 'name': '..\\out.png'})
        with self.assertRaises(ValueError):
            self.local.manage_file({**request, 'name': 'moved.jpg'})
        self.local.manage_file({**request, 'name': 'renamed.png'})
        dest = self.folder / 'dest'
        dest.mkdir()
        self.service._native.choose_folder = Mock(return_value=str(dest))
        self.local.manage_file({**request, 'move': True})
        moved = dest / 'renamed.png'
        self.assertTrue(moved.is_file())
        self.local.remove(request)
        self.assertTrue(moved.is_file())
        self.assertEqual(self.entries(), [])
        self.assertEqual(self.local.scan_exclusions({'library_id': self.library})[0]['id'], identifier)
        self.assertEqual(self.scan()[1]['excluded'], 1)
        self.local.scan_restore({'id': identifier, 'library_id': self.library})
        self.assertEqual(self.entries(), [])
        self.confirm(self.scan()[0])
        self.assertEqual(self.entries()[0]['id'], identifier)

        with patch('local_video.services.local_library.recycle_file', side_effect=lambda path: path.unlink()) as recycle:
            self.local.remove({**request, 'recycle': True})
            recycle.assert_called_once_with(moved)
        self.assertEqual(self.entries(), [])

    def test_comic_scan_groups_chapters_and_indexes_nested_archives_and_optional_loose(self):
        self.service._libraries.update(self.library, scan_mode='comic')
        book = self.folder / '分类' / '书'
        self.png(book / '章 10' / '1.png', 'red')
        self.png(book / '章 2' / '1.png', 'blue')
        self.png(self.folder / '分类' / '另一本' / '1.png', 'green')
        self.png(self.folder / 'loose.png', 'purple')
        image = io.BytesIO()
        Image.new('RGB', (2, 3), 'yellow').save(image, 'PNG')
        with ZipFile(book / 'extra.cbz', 'w') as archive:
            archive.writestr('1.png', image.getvalue())
        job, status = self.scan()
        self.assertEqual({i['title'] for i in status['items']}, {'书', '另一本', 'extra'})
        self.confirm(job)
        comic = next(item for item in self.entries() if item['title'] == '书')
        book_id, book_location = comic['id'], comic['locations'][0]['id']
        self.assertFalse(comic['locations'][0]['recyclable'])
        pages = self.local.comic_state(self.local.collection.entry(book_id))['pages']
        self.assertEqual([page['id'] for page in pages], ['章 2/1.png', '章 10/1.png'])
        self.local.manage_file(dict(id=book_id, library_id=self.library, location_id=book_location, name='新书'))
        self.assertTrue((self.folder / '分类' / '新书' / 'extra.cbz').is_file())
        self.assertTrue(next(item for item in self.entries() if item['title'] == 'extra')['locations'][0]['manageable'])
        loose_job, preview = self.scan(include_loose=True)
        self.assertEqual({i['title'] for i in preview['items']}, {'library'})
        self.confirm(loose_job)
        loose = next(item for item in self.entries() if item['title'] == 'library')
        self.assertFalse(loose['locations'][0]['manageable'])
        params = dict(library_id=self.library, folder=str(self.folder), recursive=False)
        result = self.service._queries.library_cards(params)
        self.assertEqual([row['entry']['id'] for row in result['items']], [loose['id']])
        catalog = self.service._lan_share.catalog
        self.assertEqual(catalog.directories(self.library, str(self.folder)), ['.', '分类', '分类/新书'])
        books, _ = catalog.browse_cards(self.library, 'comic', '', 0, str(self.folder),
                                        folder='分类', recursive=False)
        self.assertEqual(len(books),2)
        self.assertEqual(self.service._queries.library_cards({**params, 'folder':str(book)})['total'],0)
        self.assertEqual(self.service._queries.library_cards({**params, 'folder':str(book.parent/'新书')})['total'],1)

    def test_library_scan_skips_platform_location_from_another_output(self):
        protected = self.folder / 'transferred' / 'saved.png'
        self.png(protected, 'green')
        model = self.local.collection.store.model
        media = model.media(model.content('x', '', '123'), '456', 'image')
        variant = model.variant(media, 'original', 'png')
        data = protected.read_bytes()
        model.location(variant,self.root/'previous-library',protected,bytes=len(data),sha256=sha256(data).hexdigest())
        job, result = self.scan()
        self.assertEqual(result['excluded'], 1)
        self.assertEqual(result['items'], [])
        self.service._libraries.update(self.library,scan_mode='comic')
        with self.assertRaisesRegex(ValueError,'模式已更改'):
            self.local.start({'id':job})

    def test_media_mode_does_not_allow_recycling_or_moving_a_comic_page(self):
        self.service._libraries.update(self.library, scan_mode='comic')
        page = self.folder / 'book' / 'chapter 1' / '1.png'
        self.png(page, 'purple')
        self.confirm(self.scan()[0])
        comic = self.entries()[0]
        self.local.link({'library_id': self.service._libraries.default_id, 'id': comic['id'], 'linked': True})
        self.local.remove({'library_id': self.library, 'id': comic['id']})

        self.service._libraries.update(self.library, scan_mode='media')
        self.confirm(self.scan()[0])
        image = self.entries()[0]
        request = dict(id=image['id'],library_id=self.library,location_id=image['locations'][0]['id'])
        with self.assertRaisesRegex(ValueError,'漫画'):
            self.local.manage_file({**request, 'name': 'other.png'})
        with self.assertRaisesRegex(ValueError,'漫画'):
            self.local.remove({**request, 'recycle': True})
        self.assertTrue(page.is_file())
        self.assertTrue(self.local.comic_page({'id':comic['id'],'page_id':'chapter 1/1.png'}).startswith('data:'))
