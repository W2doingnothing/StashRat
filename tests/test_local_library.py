import io
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from zipfile import ZipFile

from PIL import Image

from local_video.desktop_service import DesktopService
from local_video.transfer import Paused


class LocalLibraryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.service = self.new_service()
        self.addCleanup(lambda: self.service._close())
        (self.root/'library').mkdir()
        (self.root/'other').mkdir()
        self.library = self.service._libraries.add('图片和漫画', self.root/'library')['id']
        self.other = self.service._libraries.add('副库', self.root/'other')['id']

    def new_service(self):
        return DesktopService(self.root/'data', self.root/'home')

    def call(self, action, **payload):
        response = self.service.call(action,payload)
        self.assertTrue(response['ok'],response)
        return response['data']

    def wait(self, job, stage):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            status = self.call('local_import_status',id=job)
            if status['stage'] not in ('importing','scanning'):
                self.assertEqual(status['stage'],stage,status)
                return status
            time.sleep(.02)
        self.fail('本地入库任务未完成')

    def preview(self, paths, kind='media', storage='reference', library=None):
        self.service._native.choose_local_import = Mock(return_value=tuple(paths))
        selection = self.call('local_pick',kind=kind,selection='files')['id']
        job = self.call('local_scan',selection=selection,library_id=library or self.library,
                        kind=kind,storage=storage)['id']
        return self.wait(job,'preview')

    def entries(self, library=None, **filters):
        return self.call('local_library',library_id=library or self.library,**filters)['items']

    def start(self, preview):
        self.call('local_import_start',id=preview['id'])
        self.wait(preview['id'],'completed')

    def test_reference_dedup_relocation_tags_and_cross_library_links(self):
        source = self.root/'picture.png'
        Image.new('RGB',(8,12)).save(source)
        preview = self.preview([source])
        self.assertEqual(preview['copy_bytes'],0)
        self.start(preview)
        item = self.entries()[0]
        key = item['id']
        self.assertEqual((item['title'],item['body']),('picture',''))
        self.call('local_media_edit',library_id=self.library,id=key,title='收藏标题',body='可检索正文')
        self.assertEqual(self.entries(query='可检索正文')[0]['title'],'收藏标题')
        self.call('local_media_tags',id=key,tags=['图片'])
        self.call('local_media_link',id=key,library_id=self.other,linked=True)
        self.assertEqual([i['id'] for i in self.entries(self.other,tags=['图片'])],[key])
        snapshot = self.call('snapshot',library_id=self.other,collection=True)
        self.assertEqual(snapshot['tag_options'],[{'name':'图片','count':1}])
        self.call('tag_rename',old='图片',new='封面')
        renamed = source.with_name('renamed.png')
        source.rename(renamed)
        self.assertEqual(self.entries()[0]['locations'][0]['state'],'missing')
        self.service._native.choose_local_import.return_value = (renamed,)
        self.call('local_media_relocate',id=key,location_id=item['locations'][0]['id'])
        self.assertTrue(self.call('local_media_preview',id=key).startswith('data:image/jpeg;base64,'))
        preview = self.preview([renamed])
        self.assertEqual(preview['duplicate'],1)
        self.start(preview)
        self.assertEqual([i['id'] for i in self.entries(tags=['封面'])],[key])
        self.call('local_media_remove',id=key,library_id=self.library)
        self.assertFalse(self.entries())
        self.assertTrue(renamed.is_file())
        self.assertTrue(self.service._close())
        self.service = self.new_service()
        saved = self.entries(self.other)[0]
        self.assertEqual((saved['id'],saved['title'],saved['body']),(key,'收藏标题','可检索正文'))

    def test_verified_copy_cancellation_and_retry(self):
        source = self.root/'copy.png'
        Image.new('RGB',(8,8)).save(source)
        preview = self.preview([source],storage='copy')
        self.assertEqual(preview['copy_bytes'],source.stat().st_size)
        invoked = threading.Event()

        def interrupted_copy(_source, _kind, _pages, staging, cancel):
            staging.write_bytes(b'incomplete')
            invoked.set()
            cancel.wait(5)
            raise Paused('已取消')

        with patch('local_video.services.local_library.copy_into',side_effect=interrupted_copy):
            self.call('local_import_start',id=preview['id'])
            self.assertTrue(invoked.wait(5))
            self.call('local_import_cancel',id=preview['id'])
            self.wait(preview['id'],'cancelled')
        library_root = self.root/'library'
        self.assertFalse(list(library_root.rglob('.incoming-*')))
        self.assertFalse(self.entries())
        self.call('local_import_retry',id=preview['id'])
        self.wait(preview['id'],'completed')
        copies = list(library_root.rglob('*.png'))
        self.assertEqual(len(copies),1)
        self.assertEqual(copies[0].read_bytes(),source.read_bytes())
        preview = self.preview([source],storage='copy')
        self.assertEqual(preview['copy_bytes'],0)
        self.start(preview)
        self.assertEqual(len(self.entries()),1)
        item = self.entries()[0]
        key, location = item['id'], item['locations'][0]['id']
        self.call('local_media_link',id=key,library_id=self.other,linked=True)
        blocked = self.service.call('local_media_remove',dict(id=key,library_id=self.library,
                                    location_id=location,recycle=True))
        self.assertFalse(blocked['ok'])
        self.call('library_remove',id=self.other)
        with patch('local_video.services.local_library.recycle_file',side_effect=lambda path: path.unlink()) as recycle:
            self.call('local_media_remove',id=key,library_id=self.library,location_id=location,recycle=True)
            recycle.assert_called_once_with(copies[0])
        self.assertTrue(source.is_file())
        self.assertFalse(copies[0].is_file())

    def test_directory_search_uses_one_copy_and_counts_one_card(self):
        left, right = (self.root/'library'/name for name in ('Alpha','Beta'))
        for directory in (left,right):
            directory.mkdir()
            image = directory/'shared.png'
            Image.new('RGB',(8,12)).save(image)
            self.start(self.preview([image]))
        params = dict(library_id=self.library, search_field='path')
        item = self.call('library_cards',**params,query='Alpha')['items'][0]['entry']
        self.assertEqual(len(item['locations']),2)
        self.assertEqual(self.call('library_cards',**params,query='Alpha Beta')['total'],0)
        self.assertEqual(self.call('library_cards',**params,folder=str(left),query='Beta')['total'],0)
        self.call('local_media_tags',id=item['id'],tags=['图片'])
        self.assertEqual(self.call('library_cards',**params,folder=str(right),tags=['图片'])['total'],1)
        rows = self.call('library_directories',library_id=self.library)
        self.assertEqual(next(row['count'] for row in rows if Path(row['path']) == left.parent),1)

    def test_folder_filter_scopes_titles_paths_and_archive_parents(self):
        base = self.root / 'library' / 'Series A'
        nested = base / 'volume'
        sibling = self.root / 'library' / 'Series AB'
        for index, path in enumerate([base, nested, sibling]):
            path.mkdir()
            with ZipFile(path / f'book{index}.cbz','w') as archive:
                buffer = io.BytesIO()
                Image.new('RGB',(10,12),(index,0,0)).save(buffer,'PNG')
                archive.writestr('1.png',buffer.getvalue())
        self.start(self.preview([base/'book0.cbz',nested/'book1.cbz',sibling/'book2.cbz'],kind='comic'))
        def search(**filters):
            return self.call('library_cards',library_id=self.library,**filters)['total']
        catalog = self.service._lan_share.catalog
        root = str(self.root/'library')
        self.assertEqual(catalog.directories(self.library,root), ['.', 'Series A','Series A/volume','Series AB'])
        for recursive, expected in [(True,2),(False,1)]:
            cards, _ = catalog.browse_cards(self.library,'comic','',0,root,folder='Series A',recursive=recursive)
            self.assertEqual(len(cards),expected)
        for bad in ('../other','X:/private','/private','folder\\outside','//pc/share'):
            with self.assertRaises(ValueError):
                catalog.folder_filter(root,bad)
        self.assertEqual(search(folder=str(base)),2)
        self.assertEqual(search(folder=str(base), recursive=False),1)
        self.assertEqual(search(search_field='path',query='"'+(nested/'book1.cbz').as_posix().upper()+'"'),1)
        self.assertEqual(search(search_field='path',query='volume book1'),1)
        self.assertEqual(search(search_field='name',query='volume'),0)
        self.assertEqual(search(search_field='body',query='book1'),0)
        self.assertEqual(search(search_field='name',query='book1',folder=str(sibling)),0)
        self.assertEqual(len(self.entries(folder=str(base))),2)
        rows = self.call('library_directories',library_id=self.library)
        row = next(r for r in rows if Path(r['path']) == base)
        self.assertEqual((row['direct'],row['count']),(1,2))
        self.assertEqual(self.call('library_directories',library_id=self.other),[])
        self.assertEqual(Path(self.entries(folder=str(nested))[0]['locations'][0]['path']),nested/'book1.cbz')

    def test_sort_whole_library_and_lan_before_paging(self):
        import os
        from local_video.library_sort import CardSort
        root = self.root/'library'
        for title, count in [('第10卷',3),('第2卷',1),('第3卷',2)]:
            path = root/(title+'.cbz')
            with ZipFile(path,'w') as archive:
                for page in range(count):
                    buffer = io.BytesIO()
                    Image.new('RGB',(12,12),(count,page,0)).save(buffer,'PNG')
                    archive.writestr(str(page)+'.png',buffer.getvalue())
            os.utime(path,(100000+count,100000+count))
            self.start(self.preview([path],kind='comic'))
        self.service._sort_index.fill()
        catalog = self.service._lan_share.catalog
        def get(field,direction='desc',offset=0):
            args = dict(library_id=self.library,sort=field,direction=direction,offset=offset,limit=1)
            mixed = self.call('library_cards',**args)['items'][0]['entry']
            single = self.call('local_library',**args)['items'][0]
            self.assertEqual(mixed['id'],single['id'])
            shared = catalog.browse_cards(self.library,'comic','',offset,str(root),sorting=CardSort(field,direction))[0][0]
            if field!='read':
                self.assertEqual(mixed['title'],shared.media[0].title)
            return mixed
        self.assertEqual(get('name','asc')['title'],'第2卷')
        self.assertEqual(get('name','asc',1)['title'],'第3卷')
        self.assertEqual(get('pages')['sort_info']['value'],3)
        self.assertEqual(get('modified','asc')['title'],'第2卷')
        self.assertEqual(get('size')['title'],'第10卷')
        first = root/'第2卷.cbz'
        os.utime(first,(100009,100009))
        self.service._sort_index.invalidate([first])
        self.service._sort_index.fill()
        # LAN refuses the changed signature until revalidated.
        self.assertEqual(self.call('library_cards',library_id=self.library,sort='modified')['items'][0]['entry']['title'],'第2卷')
        self.assertNotIn('第2卷',[c.media[0].title for c in catalog.browse_cards(
            self.library,'comic','',0,str(root),sorting=CardSort('modified'))[0]])
        os.utime(first,(100001,100001))
        self.service._sort_index.invalidate([first])
        self.service._sort_index.fill()
        self.assertTrue(self.service._sort_index.close())
        book = get('pages','asc',1)
        self.call('local_comic_update',id=book['id'],page=1)
        self.assertEqual(get('read')['title'],'第3卷')
        shared = catalog.browse_cards(self.library,'comic','',0,str(root),sorting=CardSort('read'))[0]
        self.assertTrue(all(c.sort_info['value'] is None for c in shared))
        recent = shared[-1].media[0].public_id
        ordered = catalog.browse_cards(self.library,'comic','',0,str(root),sorting=CardSort('read'),
                                       history={recent:1234})[0]
        self.assertEqual(ordered[0].media[0].public_id,recent)
        self.call('library_set_sort',library_id=self.library,sort='pages',direction='asc')
        info = next(lib for lib in self.call('bootstrap')['libraries'] if lib['id']==self.library)
        self.assertEqual(info['sorting'],dict(sort='pages',direction='asc'))
        self.assertFalse(self.service.call('library_cards',dict(library_id=self.library,sort='sql'))['ok'])

    def test_cbz_order_cover_and_reading_position_survive_restart(self):
        comic = self.root/'漫画.cbz'
        broken = self.root/'bad.cbz'
        broken.write_bytes(b'invalid')
        buffer = io.BytesIO()
        Image.new('RGB',(8,12)).save(buffer,'PNG')
        with ZipFile(comic,'w') as archive:
            for name in ('10.png','2.png','1.png'):
                archive.writestr(name,buffer.getvalue())
        preview = self.preview([broken,comic],kind='comic',storage='copy')
        self.assertEqual(preview['failed'],1)
        self.assertEqual(len(preview['items']),1)
        self.start(preview)
        key = self.entries()[0]['id']
        state = self.call('local_comic_get',id=key)
        self.assertEqual(state['title'],'漫画')
        self.assertEqual([p['name'] for p in state['pages']],['1.png','2.png','10.png'])
        order = [p['id'] for p in reversed(state['pages'])]
        self.call('local_comic_update',id=key,order=order,cover=order[1],spread=True,rtl=True)
        self.call('local_comic_update',id=key,page=1)
        before_restart = self.call('local_media_preview',id=key)
        self.assertTrue(self.service._close())
        self.service = self.new_service()
        with patch('local_video.services.local_library.read_page', side_effect=AssertionError('archive reopened')):
            self.assertEqual(self.call('local_media_preview',id=key), before_restart)
        self.call('local_comic_update',id=key,cover=order[0])
        from local_video.local_import_files import read_page
        with patch('local_video.services.local_library.read_page', wraps=read_page) as read:
            self.assertTrue(self.call('local_media_preview',id=key))
            self.assertEqual(read.call_args.args[1],order[0])
        self.call('local_comic_update',id=key,cover=order[1])
        state = self.call('local_comic_get',id=key)
        self.assertEqual([p['id'] for p in state['pages']],order)
        self.assertEqual((state['page'],state['spread'],state['rtl'],state['cover']),(1,True,True,order[1]))
        self.assertTrue(self.call('local_comic_page',id=key,page_id=order[1]).startswith('data:image/jpeg;base64,'))
