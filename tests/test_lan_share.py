from contextlib import closing
import http.client
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from local_video.services.lan_share import LanShare, MediaAccess, ShareHandler

class LanShareTest(unittest.TestCase):
    def test_browse_page_skips_missing_media_without_duplicates(self):
        from types import SimpleNamespace
        from local_video.services.lan_share import ShareCatalog
        data = list(range(51))
        def resources_page(_roots, *, offset, limit, **_):
            entries = [dict(locations=[dict(id=i)], media_type='video',
                            title=str(i), key=str(i), added_at=1)
                       for i in data[offset:offset+limit]]
            return dict(resources=entries, total=len(data), offset=offset)
        catalog = ShareCatalog.__new__(ShareCatalog)
        catalog.manager = SimpleNamespace(get=lambda _id: {'path':'fixture'})
        catalog.store = SimpleNamespace(catalog=SimpleNamespace(ensure_ready=lambda: None),
            resources=SimpleNamespace(page=resources_page))
        catalog.file = lambda _lib, media, _root: ('available.mp4','video/mp4') if media.identity[0] >= 24 else None
        items, next_offset = catalog.browse_page('lib', 'video', '', 0, 'fixture')
        self.assertEqual([item.title for item in items], [str(i) for i in range(24, 48)])
        self.assertEqual(next_offset, 48)
        items, next_offset = catalog.browse_page('lib', 'video', '', next_offset, 'fixture')
        self.assertEqual([item.title for item in items], ['48', '49', '50'])
        self.assertIsNone(next_offset)
        catalog.file = lambda *_: None
        self.assertEqual(catalog.browse_page('lib', 'video', '', 0, 'fixture'), ([], None))

    def test_message_cards_group_before_pagination_and_keep_library_scope(self):
        from local_video.desktop_service import DesktopService
        from local_video.services.lan_share import PAGE_SIZE

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            shared, private = root / 'shared', root / 'private'
            for directory in (shared, private):
                directory.mkdir()
            service = DesktopService(root / 'data', root)
            try:
                service._libraries.items = [dict(id=p.name, name=p.name, path=str(p))
                                            for p in (shared, private)]
                model = service._store.model

                def attach(content, name, kind='image', directory=shared, available=True):
                    extension = 'jpg' if kind == 'image' else 'mp4'
                    path = directory / f'{name}.{extension}'
                    if available:
                        path.write_bytes(b'synthetic')
                    media = model.media(content, name, kind)
                    variant = model.variant(media, 'original', extension)
                    model.location(variant, directory, path)

                tweet = model.content('x', '', '10', 'fixture-author', 'Original post\nSecond line')
                attach(tweet, 'one')
                for n in range(PAGE_SIZE):
                    content = model.content('x', '', str(100+n), 'fixture-author', f'Standalone {n}')
                    attach(content, f'post-{n}')
                telegram = model.content('telegram', 'one-peer', 'post:10', 'channel', 'Album message')
                other = model.content('telegram', 'other-peer', 'post:10', 'other channel', 'Other message')
                attach(telegram, 'tg-first')
                attach(telegram, 'tg-second', 'video')
                attach(other, 'tg-unrelated')
                attach(tweet, 'broken', available=False)
                attach(tweet, 'private', directory=private)
                attach(tweet, 'two', 'video')

                catalog = service._lan_share.catalog
                cards, following = catalog.browse_cards('shared', 'all', '', 0, str(shared))
                self.assertEqual(len(cards), PAGE_SIZE)
                card = cards[0]
                self.assertEqual((card.source, card.body), ('x', 'Original post\nSecond line'))
                self.assertEqual([item.kind for item in card.media], ['image', 'video'])
                self.assertEqual([c.body for c in cards[1:3]], ['Other message', 'Album message'])
                self.assertEqual([item.kind for item in cards[2].media], ['image', 'video'])
                later, end = catalog.browse_cards('shared', 'all', '', following, str(shared))
                self.assertIsNone(end)
                self.assertEqual(len(cards + later), PAGE_SIZE + 3)
                self.assertEqual(len({c.public_id for c in cards + later}), PAGE_SIZE + 3)
                filtered, end = catalog.browse_cards('shared', 'video', 'Second line', 0, str(shared))
                self.assertIsNone(end)
                self.assertEqual([c.public_id for c in filtered], [card.public_id])
                self.assertEqual([item.kind for item in filtered[0].media], ['video'])
            finally:
                service._close()

    def test_recycled_cross_root_hides_whole_card_and_revokes_old_grants(self):
        from io import BytesIO
        from urllib.parse import urlsplit
        from zipfile import ZipFile
        from PIL import Image
        from local_video.local_import_files import comic_pages
        from local_video.desktop_service import DesktopService
        from local_video.local_collection import file_signature, path_key

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            one, two = root/'one', root/'two'
            for directory in (one, two):
                directory.mkdir()
            service = DesktopService(root/'data', root)
            try:
                service._libraries.items = [dict(id=p.name, name=p.name, path=str(p)) for p in (one, two)]
                store = service._store
                db, model = store.db, store.model
                def tweet(body, attachment, kind):
                    ext = 'jpg' if kind == 'image' else 'mp4'
                    path = one/f'{attachment}.{ext}'
                    path.write_bytes(b'synthetic')
                    with store.lock, db:
                        job = db.execute(
                            "INSERT INTO jobs(tweet_id,media_id,author,url,source,output,quality,state,local_path,"
                            "media_type,extension,tweet_text) VALUES(?,?, 'author','unused','unused',?,'original',"
                            "'completed',?,?,?,?)",
                            (body,attachment,str(one),str(path),kind,ext,body)).lastrowid
                        store.resources.record(job)
                    return job,path

                def local_file(directory, name, kind='image', payload=b'synthetic'):
                    ext = {'image':'jpg','video':'mp4','comic':'cbz'}[kind]
                    path = directory/f'{name}.{ext}'
                    path.write_bytes(payload)
                    with store.lock, db:
                        entry = db.execute("INSERT INTO local_entries(kind,digest,title,extension,bytes,added) "
                                           "VALUES(?,?,?,?,9,3)", (kind,name,name,ext)).lastrowid
                        location = db.execute(
                            "INSERT INTO local_locations(entry,path,path_key,root,directory,managed,owner,sig) "
                            "VALUES(?,?,?,?,0,1,?,?)",
                            (entry,str(path),path_key(path),str(directory),directory.name,
                             json.dumps(file_signature(path)))).lastrowid
                        if kind == 'comic':
                            db.execute('UPDATE local_entries SET pages=? WHERE id=?',
                                       (json.dumps(comic_pages(path)),entry))
                        db.execute('INSERT INTO local_memberships VALUES (?,?)',(directory.name,entry))
                    return path,entry,location

                def telegram(body, attachment, kind, order, post='fixture-post'):
                    path, entry, location = local_file(one, attachment, kind)
                    content = model.content('telegram','fixture-channel',post,'fixture-author',body)
                    variant = model.variant(model.media(content,str(order),kind),'original',path.suffix[1:])
                    model_location = model.location(variant,one,path)
                    with store.lock, db:
                        db.execute('INSERT INTO telegram_saved VALUES (?,?,?,?,?,?,?)',
                                   ('one',variant,entry,location,model_location,order,'unused'))
                    return path, location

                cross_job,cross_path = tweet('Hidden X card','original-x','image')
                tweet('Hidden X card','sibling-x','video')
                cross_tg,cross_tg_id = telegram('Hidden Telegram card','original-tg','image',0)
                telegram('Hidden Telegram card','sibling-tg','video',1)
                cross_local,_,cross_local_id = local_file(one,'Hidden local card')
                same_job,same_path = tweet('Same root card','same-root-old','video')
                own_target,_,_ = local_file(two,'Keeper under two')
                same_target,_,_ = local_file(one,'Keeper under one','video')

                same_local,_,same_local_id = local_file(one,'Same local card','video')
                same_tg,same_tg_id = telegram('Same Telegram card','same-tg','video',0,'same-post')
                image,archive = BytesIO(),BytesIO()
                Image.new('RGB',(8,8), 'red').save(image,format='PNG')
                with ZipFile(archive,'w') as cbz:
                    cbz.writestr('001.png',image.getvalue())
                same_book,_,same_book_id = local_file(one,'Same comic card','comic',archive.getvalue())
                book_target,_,_ = local_file(one,'Keeper comic','comic',archive.getvalue())

                # The real redirect store and resolver run against synthetic
                # paths only. Removing the fixture stands in for system recycling.
                links = store.duplicate_links
                with patch.object(links,'resolve',wraps=links.resolve) as resolver:
                    catalog = service._lan_share.catalog
                    share = LanShare(catalog,addresses=lambda:['127.0.0.1'])
                    try:
                        state = share.start({'address':'127.0.0.1','port':0,'library_ids':['one','two'],
                                             'password':'fixture-password'})
                        port = urlsplit(state['url']).port
                        def request(route, headers=None, method='GET', body=None):
                            with closing(http.client.HTTPConnection('127.0.0.1',port,timeout=4)) as conn:
                                conn.request(method,route,body,headers or {})
                                reply = conn.getresponse()
                                return reply.status,dict(reply.getheaders()),reply.read()
                        code,headers,_ = request('/api/login',{'Content-Type':'application/json','Origin':state['url'].rstrip('/')},
                                                 'POST',json.dumps({'password':'fixture-password'}))
                        self.assertEqual(code,204)
                        auth = {'Cookie':headers['Set-Cookie'].split(';')[0]}
                        def get(route):
                            code,_,body = request(route,auth)
                            self.assertEqual(code,200)
                            return json.loads(body)
                        prefix = '/api/items?library=one&view=cards'
                        prior = get(prefix)['cards']
                        old_tickets = [item['url'] for card in prior if card['body'].startswith('Hidden')
                                       for item in card['media']]
                        self.assertEqual(len(old_tickets),4)
                        old_same_root, = [card['media'][0]['url'] for card in prior
                                          if card['body']=='Same root card']
                        def card_url(cards, title):
                            card, = [card for card in cards if card['body']==title or
                                     any(item['title']==title for item in card['media'])]
                            return card['media'][0]['url']
                        titles = ('Same local card','Same Telegram card','Same comic card')
                        old_local,old_tg,old_book = [card_url(prior,title) for title in titles]
                        old_page = get(old_book)['pages'][0]['url']
                        expected_page = request(old_page,auth)[2]
                        self.assertTrue(expected_page.startswith(bytes.fromhex('ffd8')))
                        for ticket in [*old_tickets,old_same_root,old_local,old_tg]:
                            self.assertEqual(request(ticket,auth)[0],200)

                        for typ, identifier, path,target in (
                            ('x',cross_job,cross_path,own_target), ('local',cross_tg_id,cross_tg,own_target),
                            ('local',cross_local_id,cross_local,own_target), ('x',same_job,same_path,same_target),
                            ('local',same_local_id,same_local,same_target), ('local',same_tg_id,same_tg,same_target),
                            ('local',same_book_id,same_book,book_target),
                        ):
                            with links.before_recycling(typ,identifier,path,one,file_signature(path),
                                                        target,target.parent,file_signature(target)):
                                path.unlink()

                        for ticket in old_tickets:
                            self.assertEqual(request(ticket,auth)[0],404)
                            self.assertEqual(request(ticket+'/thumb',auth)[0],404)
                        for suffix in ('', '&kind=video', '&kind=video&q=Hidden'):
                            visible = get(prefix+suffix)['cards']
                            self.assertNotIn('Hidden',json.dumps(visible))
                        self.assertNotIn('Hidden',json.dumps(get('/api/items?library=one')['items']))
                        self.assertNotIn('Hidden',json.dumps(get('/api/overview')['recent']))
                        self.assertNotIn('Hidden',json.dumps(get('/api/random-videos')['items']))
                        libraries = get('/api/libraries?view=cards')
                        self.assertEqual(libraries[0]['counts']['image_count'],0)
                        self.assertEqual(libraries[0]['counts']['video_count'],4)
                        original, = [card for card in get(prefix)['cards'] if card['body']=='Same root card']
                        self.assertEqual(request(original['media'][0]['url'],auth)[2],b'synthetic')
                        self.assertEqual(request(old_same_root,auth)[2],b'synthetic')
                        updated = get(prefix)['cards']
                        new_local,new_tg,new_book = [card_url(updated,title) for title in titles]
                        for ticket in (old_local,old_tg,new_local,new_tg):
                            self.assertEqual(request(ticket,auth)[2],b'synthetic')
                        for ticket in (old_book,new_book):
                            self.assertEqual(request(get(ticket)['pages'][0]['url'],auth)[2],expected_page)
                        self.assertEqual(request(old_page,auth)[2],expected_page)
                        only_keeper, = get('/api/items?library=two&view=cards')['cards']
                        self.assertEqual(only_keeper['media'][0]['title'],'Keeper under two')
                        share.stop()
                        state = share.start({'address':'127.0.0.1','port':0,'library_ids':['one'],
                                             'password':'fixture-password'})
                        port = urlsplit(state['url']).port
                        code,headers,_ = request('/api/login',{'Content-Type':'application/json','Origin':state['url'].rstrip('/')},
                                                 'POST',json.dumps({'password':'fixture-password'}))
                        self.assertEqual(code,204)
                        auth = {'Cookie':headers['Set-Cookie'].split(';')[0]}
                        self.assertEqual(request('/api/items?library=two&view=cards',auth)[0],404)
                        self.assertNotIn('Keeper under two',json.dumps(get('/api/overview')))
                        self.assertNotIn('Hidden',json.dumps(get(prefix)))
                        self.assertTrue(resolver.call_args_list)
                        self.assertEqual({call.args for call in resolver.call_args_list}, {
                            ('x',same_job,same_path), ('local',same_local_id,same_local),
                            ('local',same_tg_id,same_tg), ('local',same_book_id,same_book),
                        })
                    finally:
                        share.stop()
            finally:
                service._close()

    def test_comic_checks_session_after_render(self):
        handler = object.__new__(ShareHandler)
        handler.server = Mock()
        handler.reply = Mock()
        handler.server.catalog.comic_manifest.return_value = ['first']
        handler.server.catalog.comic_image.return_value = b'page'
        handler.session_active = Mock(side_effect=[True, False])
        handler.serve_comic(('fixture', MediaAccess('book', 'comic', 'Test')), 'fixture', 'ticket', '0', {})
        handler.reply.assert_called_once_with(404)

    def test_running_desktop_keeps_matching_web_bundle_until_restart(self):
        class Catalog:
            def libraries(self):
                return [{'id':'fixture','name':'Fixture'}]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def write_bundle(marker):
                for path in ('index.html','share.js','share.css'):
                    (root/path).write_text(f'{marker}:{path}',encoding='utf-8')
            def fetch(share, route):
                parsed = share.status()['url'].split(':')[-1].rstrip('/')
                with closing(http.client.HTTPConnection('127.0.0.1', int(parsed), timeout=4)) as client:
                    client.request('GET',route)
                    reply = client.getresponse()
                    self.assertEqual(reply.status,200)
                    return reply.read().decode()
            config = {'address':'127.0.0.1','port':0,'library_ids':['fixture'],
                      'password':'fixture-password'}
            with patch('local_video.services.lan_share.WEB_ROOT', root):
                write_bundle('old')
                old = LanShare(Catalog(),addresses=lambda:['127.0.0.1'])
                try:
                    # Rebuilding while desktop is open must not give its old
                    # Python process new HTML, whether sharing was already on or not.
                    write_bundle('new')
                    old.start(config)
                    for route,path in (('/','index.html'),('/share.js','share.js'),('/share.css','share.css')):
                        self.assertEqual(fetch(old,route),f'old:{path}')
                    old.stop()
                    fresh = LanShare(Catalog(),addresses=lambda:['127.0.0.1'])
                    try:
                        fresh.start(config)
                        self.assertEqual(fetch(fresh,'/share.js'),'new:share.js')
                    finally:
                        fresh.stop()
                finally:
                    old.stop()

    def test_default_off_and_streaming(self):
        with tempfile.TemporaryDirectory() as tmp:
            # Match the real catalog: return a canonical path even if TEMP is a junction.
            path = Path(tmp).resolve(strict=True) / 'sample.mp4'
            path.write_bytes(b'0123456789')
            class Catalog:
                def libraries(self):
                    return [{'id': 'public-demo', 'name': 'Demo'}]
                def page(self, library, kind, query, offset, root):
                    access = MediaAccess('demo-book', 'comic', 'Demo book') if kind == 'comic' else MediaAccess('sample', 'video', 'Demo video')
                    return ([access], 1, 0)
                def summary(self, selected):
                    return {'image_count':0, 'video_count':1, 'comic_count':1}
                def video_thumbnail(self, library, access, root):
                    return bytes.fromhex('ffd8ffd9') if access.identity == 'sample' else None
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
            with self.assertRaisesRegex(ValueError, '端口受浏览器限制'):
                share.start({'address':'127.0.0.1','port':6000,'library_ids':['public-demo'],
                             'password':'fixture-password'})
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
            thumb = items['items'][0]['cover']
            self.assertEqual(request('GET',thumb)[0],401)
            code, headers, data = request('GET',thumb,auth)
            self.assertEqual((code,headers['Content-Type'],data),(200,'image/jpeg',bytes.fromhex('ffd8ffd9')))
            self.assertEqual(request('GET',thumb+'?download=1',auth)[0],404)

            self.assertEqual(request('GET',url)[0], 401)
            code, headers, data = request('GET',url,{**auth,'Range':'bytes=2-5'})
            self.assertEqual((code, headers.get('Content-Range'), data), (206, 'bytes 2-5/10', b'2345'))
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
                clip = root/'shared'/'fixture.mp4'
                clip.write_bytes(b'synthetic video bytes')
                with service._store.lock, db:
                    vid = db.execute(
                        "INSERT INTO local_entries(kind,digest,title,extension,bytes,added) "
                        "VALUES ('video','demo-video','Test clip','mp4',21,3)").lastrowid
                    db.execute("INSERT INTO local_locations(entry,path,path_key,root,directory,managed,owner,sig) "
                               "VALUES (?,?,?,?,0,1,?,?)",
                               (vid,str(clip),path_key(clip),str(clip.parent),'shared',json.dumps(file_signature(clip))))
                    db.execute('INSERT INTO local_memberships VALUES (?,?)',('shared',vid))
                access, = catalog.random_page('shared',str(root/'shared'))
                with patch('local_video.services.lan_share.windows_thumbnail',
                           return_value=Image.new('RGB',(32,24))) as capture:
                    first = catalog.video_thumbnail('shared',access,str(root/'shared'))
                    second = catalog.video_thumbnail('shared',access,str(root/'shared'))
                    self.assertTrue(first.startswith(bytes.fromhex('ffd8')))
                    self.assertTrue(second.startswith(bytes.fromhex('ffd8')))
                    self.assertIsNone(catalog.video_thumbnail('shared',access,str(root/'other')))
                    clip.write_bytes(b'changed')
                    self.assertIsNone(catalog.video_thumbnail('shared',access,str(root/'shared')))
                    capture.assert_called_once_with(clip,(480,480))
                items, _, _ = catalog.page('shared','image','',0,str(root/'shared'))
                self.assertEqual([i.title for i in items], ['杏花'])
                self.assertEqual(catalog.file('shared',items[0],str(root/'shared'))[0],root/'shared'/'photo.jpg')
                self.assertEqual(catalog.page('shared','all','杏',0,str(root/'shared'))[1],1)
                self.assertEqual(catalog.page('shared','all','photo.jpg',0,str(root/'shared'))[1],0)
                self.assertIsNone(catalog.file('shared',items[0],str(root/'other')))
            finally:
                service._close()
