import http.client
import json
from pathlib import Path
import tempfile
import unittest
from local_video.services.lan_share import LanShare, MediaAccess

class LanShareTest(unittest.TestCase):
    def test_default_off_and_streaming(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'sample.mp4'
            path.write_bytes(b'0123456789')
            class Catalog:
                def libraries(self):
                    return [{'id': 'public-demo', 'name': 'Demo'}]
                def page(self, library, kind, query, offset, root):
                    access = MediaAccess('demo-book', 'comic', 'Demo book') if kind == 'comic' else MediaAccess('sample', 'video', 'Demo video')
                    return ([access], 1, 0)
                def summary(self, selected):
                    return {'image_count':0, 'video_count':1, 'comic_count':1}
                def comic_manifest(self, library, access, root):
                    return ['second.png', 'first.png']
                def comic_image(self, library, access, root, page):
                    return ('page:' + page).encode()
                def file(self, library, access, root):
                    return path, 'video/mp4'
            share = LanShare(Catalog(), addresses=lambda: ['127.0.0.1'])
            self.addCleanup(share.stop)
            self.assertFalse(share.status()['running'])
            with self.assertRaises(ValueError):
                share.start({'address':'0.0.0.0','port':0,'library_ids':['public-demo'],'password':'fixture-password'})
            status = share.start({'address':'127.0.0.1','port':0,'library_ids':['public-demo'],'password':'fixture-password'})
            self.assertTrue(status['running'])
            port = int(status['url'].split(':')[-1].rstrip('/'))
            def request(method, route, headers=None, body=None):
                c = http.client.HTTPConnection('127.0.0.1', port, timeout=4)
                try:
                    c.request(method, route, body, headers or {})
                    r = c.getresponse()
                    return r.status, dict(r.getheaders()), r.read()
                finally:
                    c.close()
            self.assertEqual(request('GET','/api/libraries')[0], 401)
            self.assertEqual(request('GET','/')[0], 200)
            self.assertEqual(request('GET','/api/desktop')[0], 404)
            self.assertEqual(request('GET','/api/libraries',{'Host':'different.invalid'})[0], 403)
            self.assertEqual(request('POST','/api/login',{'Content-Type':'application/json','Origin':status['url'].rstrip('/')},json.dumps({'password':'bad'}))[0], 401)
            code, headers, _ = request('POST','/api/login',{'Content-Type':'application/json','Origin':status['url'].rstrip('/')},json.dumps({'password':'fixture-password'}))
            self.assertEqual(code, 204)
            auth = {'Cookie':headers['Set-Cookie'].split(';')[0]}
            self.assertEqual(json.loads(request('GET','/api/libraries',auth)[2]),[{'id':'public-demo','name':'Demo'}])
            self.assertEqual(request('GET','/api/items?library=excluded',auth)[0], 404)
            items = json.loads(request('GET','/api/items?library=public-demo&kind=video&q=Demo',auth)[2])
            url = items['items'][0]['url']
            self.assertNotIn(str(path), str(items))
            self.assertEqual(request('GET',url)[0], 401)
            self.assertEqual(request('GET',url,{**auth,'Range':'bytes=2-5'})[2], b'2345')
            self.assertEqual(request('GET',url,{**auth,'Range':'bytes=2-5'})[0], 206)
            self.assertEqual(request('GET',url,{**auth,'Range':'bytes=99-'})[0], 416)
            self.assertEqual(request('GET',url+'?download=1',auth)[0], 404)
            self.assertEqual(request('GET','/api/overview')[0],401)
            summary = json.loads(request('GET','/api/overview',auth)[2])
            self.assertEqual(summary['stats']['video_count'],1)
            self.assertEqual(summary['recent'][0]['title'],'Demo video')
            random_items = json.loads(request('GET','/api/random-videos',auth)[2])['items']
            self.assertEqual(len(random_items),1)
            self.assertEqual(random_items[0]['id'],items['items'][0]['id'])
            self.assertEqual(json.loads(request('GET','/api/random-videos?exclude='+random_items[0]['id'],auth)[2])['items'],[])
            comic = json.loads(request('GET','/api/items?library=public-demo&kind=comic',auth)[2])['items'][0]
            book = json.loads(request('GET',comic['url'],auth)[2])
            self.assertEqual(book['id'],comic['id'])
            self.assertEqual(request('GET',book['pages'][0]['url'])[0],401)
            self.assertEqual(request('GET',book['pages'][0]['url'],auth)[2],b'page:second.png')
            self.assertNotIn('second.png',str(book))
            self.assertEqual(request('GET',comic['url']+'/9999',auth)[0],404)
            share.stop()
            self.assertFalse(share.status()['running'])


    def test_real_catalog_hides_other_libraries_and_unregistered_paths(self):
        from local_video.desktop_service import DesktopService
        from local_video.local_collection import file_signature, path_key
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            service = DesktopService(root/'data', root)
            try:
                self.assertFalse(service.call('lan_share_status', {})['data']['running'])
                manager = service._libraries
                manager.items = [dict(id=name, name=name.title(), path=str(root/name))
                                 for name in ('shared','other')]
                db = service._store.db
                for path, library, title in (
                    (root/'shared'/'photo.jpg','shared','杏花'),
                    (root/'other'/'private.jpg','other','不能分享'),
                    (root/'external.jpg','shared','库外引用'),
                ):
                    path.parent.mkdir(exist_ok=True)
                    path.write_bytes(b'synthetic')
                    with service._store.lock, db:
                        entry = db.execute(
                            "INSERT INTO local_entries(kind,digest,title,extension,bytes,added) VALUES ('image',?,?,'jpg',9,1)",
                            (path.name,title)).lastrowid
                        db.execute("""INSERT INTO local_locations(entry,path,path_key,root,directory,managed,owner,sig)
                                      VALUES (?,?,?,?,0,1,?,?)""",
                                   (entry,str(path),path_key(path),str(path.parent),library,json.dumps(file_signature(path))))
                        db.execute('INSERT INTO local_memberships VALUES (?,?)',(library,entry))
                catalog = service._lan_share.catalog
                from PIL import Image
                from local_video.local_import_files import comic_pages
                book = root/'shared'/'book'
                book.mkdir()
                for index in (1,2):
                    Image.new('RGB',(16,12),(20*index,60,80)).save(book/f'{index}.png')
                pages = comic_pages(book)
                with service._store.lock, db:
                    entry = db.execute(
                        "INSERT INTO local_entries(kind,digest,title,extension,bytes,added,pages,page_order,cover) "
                        "VALUES ('comic','demo-book','示例漫画','',30,2,?,?,?)",
                        (json.dumps(pages),json.dumps(['2.png','1.png']),'1.png')).lastrowid
                    db.execute("INSERT INTO local_locations(entry,path,path_key,root,directory,managed,owner,sig) "
                               "VALUES (?,?,?,?,1,1,?,?)",
                               (entry,str(book),path_key(book),str(book.parent),'shared','[]'))
                    db.execute('INSERT INTO local_memberships VALUES (?,?)',('shared',entry))
                comic, = catalog.page('shared','comic','',0,str(root/'shared'))[0]
                self.assertEqual(catalog.comic_manifest('shared',comic,str(root/'shared')), ['2.png','1.png'])
                self.assertIsNone(catalog.comic_image('shared',comic,str(root/'other'),'2.png'))
                self.assertTrue(catalog.comic_image('shared',comic,str(root/'shared'),'2.png').startswith(bytes.fromhex('ffd8')))
                self.assertEqual(catalog.random_page('shared',str(root/'shared')),[])
                items, _, _ = catalog.page('shared','image','',0,str(root/'shared'))
                self.assertEqual([i.title for i in items], ['杏花'])
                self.assertEqual(catalog.file('shared',items[0],str(root/'shared'))[0],root/'shared'/'photo.jpg')
                self.assertEqual(catalog.page('shared','all','杏',0,str(root/'shared'))[1],1)
                self.assertEqual(catalog.page('shared','all','photo.jpg',0,str(root/'shared'))[1],0)
                self.assertIsNone(catalog.file('shared',items[0],str(root/'other')))
            finally:
                service._close()
