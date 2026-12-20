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
                self.assertEqual(catalog.directories('shared', str(shared)), ['.'])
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
                    share.save_rating_account({'username':'reader','permission':'view','password':'fixture-reader-password'})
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
                                                 'POST',json.dumps({'username':'reader','password':'fixture-reader-password'}))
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
                                                 'POST',json.dumps({'username':'reader','password':'fixture-reader-password'}))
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

    def test_rating_requires_account_permission_and_current_feed_ticket(self):
        from urllib.parse import urlsplit

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            clip = root/'video.mp4'
            clip.write_bytes(b'fixture')
            access = MediaAccess((1,None,None),'video','Sample',source='x',author='Fixture author')
            from threading import Event
            warmed = Event()
            class Catalog:
                score = None
                def libraries(self):
                    return [{'id':'demo','name':'Demo','root':str(root)}]
                def page(self, *_):
                    warmed.set()
                    return [access],1,0
                def file(self, *_):
                    return clip,'video/mp4'
                def feed_scores(self):
                    return {'fixture': self.score}
                def describe_rating(self, *_):
                    return {'key':'fixture','rating':self.score}
                def set_rating(self, _library, _access, score):
                    self.score = score
                    return {'rating':score}
            catalog = Catalog()
            share = LanShare(catalog,addresses=lambda:['127.0.0.1'])
            try:
                started = share.start({'address':'127.0.0.1','port':0,'library_ids':['demo'],
                                       'password':'fixture-password'})
                self.assertTrue(warmed.wait(2), 'prepare the pool before any browser request')
                origin = started['url'].rstrip('/')
                port = urlsplit(origin).port
                def request(route, auth=None, payload=None, posted_origin=None):
                    with closing(http.client.HTTPConnection('127.0.0.1',port,timeout=4)) as conn:
                        headers = {'Cookie':auth} if auth else {}
                        if payload is not None:
                            headers.update({'Content-Type':'application/json','Origin':posted_origin or origin})
                        conn.request('GET' if payload is None else 'POST',route,
                                     None if payload is None else json.dumps(payload),headers)
                        reply = conn.getresponse()
                        body = reply.read()
                        return reply.status,dict(reply.getheaders()),body
                def login(username=None, password='fixture-password'):
                    code,headers,_ = request('/api/login',payload={'password':password, **({'username':username} if username else {})})
                    self.assertEqual(code,204)
                    return headers['Set-Cookie'].split(';')[0]
                def items(session, path='/api/random-videos'):
                    code,_,body = request(path,session)
                    self.assertEqual(code,200)
                    return json.loads(body)['items']
                for name,permission in (('owner','trash'),('rater','rate'),('viewer','view'),('limited','guest'),('reader','view')):
                    share.save_rating_account({'username':name,'permission':permission,'password':f'{name}-password'})
                owner,guest,rater,viewer,limited = (login('owner','owner-password'),login('reader','reader-password'),login('rater','rater-password'),
                                                   login('viewer','viewer-password'),login('limited','limited-password'))
                video, = items(owner)
                self.assertEqual((video['source'], video['author']), ('x', 'Fixture author'))
                regular, = items(owner,'/api/items?library=demo')
                ticket = video['url'].split('/')[-1]
                def rate(session, score, video_ticket=ticket, **kwargs):
                    return request('/api/rating',session,{'ticket':video_ticket,'score':score},**kwargs)[0]
                # A removed rating identity must not become an unrated, visible video.
                from unittest.mock import patch
                with patch.object(catalog, 'describe_rating', side_effect=ValueError('removed')):
                    self.assertEqual(request(video['url'],owner)[0],404)
                    self.assertEqual(items(owner),[])
                    self.assertEqual(items(owner, '/api/items?library=demo'),[])
                    self.assertEqual(request('/api/rating',owner,{'ticket':ticket})[0],404)

                # Account deletion while a slow page is being assembled also revokes its metadata.
                share.save_rating_account({'username':'temp','permission':'view','password':'temp-password'})
                temp = login('temp','temp-password')
                def revoke(*args):
                    share.delete_rating_account({'username':'temp'})
                    return [access],1,0
                with patch.object(catalog, 'page', side_effect=revoke):
                    code,_,body = request('/api/items?library=demo',temp)
                    self.assertEqual((code,body),(401,b''))
                self.assertEqual(rate(guest,4),403)
                self.assertEqual(rate(viewer,4),403)
                self.assertEqual(rate(owner,True),400)
                self.assertEqual(rate(owner,4,regular['url'].split('/')[-1]),404)
                self.assertEqual(rate(owner,4,posted_origin='http://other'),403)
                self.assertEqual(rate(owner,4),200)
                self.assertEqual(items(owner)[0]['rating'],4)
                self.assertEqual(items(owner, '/api/random-videos?exclude='+video['id']), [],
                                 'explicit exclusions remain effective after a score update')
                self.assertNotIn('rating',items(guest)[0])
                limited_item, = items(limited)
                self.assertNotIn('rating',limited_item)
                self.assertNotIn('source',limited_item)
                self.assertNotIn('author',limited_item)
                self.assertEqual(limited_item['title'], '视频')
                self.assertEqual(request(limited_item['url'],limited)[0],200)
                for route in ('/api/items?library=demo','/api/libraries','/api/overview','/api/library-cover?library=demo'):
                    self.assertEqual(request(route,limited)[0],403)
                limited_ticket = limited_item['url'].split('/')[-1]
                self.assertEqual(rate(limited,4,limited_ticket),403)
                self.assertEqual(request('/api/rating',limited,{'ticket':limited_ticket})[0],403)
                self.assertEqual(request(limited_item['url']+'/thumb',limited)[0],403)
                rater_url = items(rater)[0]['url']
                self.assertEqual(rate(rater,5,rater_url.split('/')[-1]),200)
                self.assertEqual(rate(rater,0,rater_url.split('/')[-1]),403)
                guest_url = items(guest)[0]['url']
                self.assertEqual(rate(guest,5,guest_url.split('/')[-1]),403)
                self.assertEqual(rate(owner,0),200)
                self.assertEqual(items(owner),[])
                self.assertEqual(items(guest),[])
                self.assertEqual(request(guest_url,guest)[0],404)
                guest_ticket = guest_url.split('/')[-1]
                self.assertEqual(json.loads(request('/api/rating',guest,{'ticket':guest_ticket})[2]),
                                 {'permission':'view','excluded':True})
                self.assertEqual(request(regular['url'],owner)[0],404)
                self.assertEqual(items(owner,'/api/items?library=demo'),[])
                share.delete_rating_account({'username':'owner'})
                self.assertEqual(rate(owner,3),401)
                self.assertEqual(request('/api/random-videos?limit=13',guest)[0],400)
                share.stop()
                catalog.score = 5
                warmed.clear()
                started = share.start({'address':'127.0.0.1','port':0,'library_ids':['demo'],
                                       'password':'fixture-password'})
                self.assertTrue(warmed.wait(2))
                origin = started['url'].rstrip('/')
                port = urlsplit(origin).port
                new_guest = login('reader','reader-password')
                self.assertEqual(items(new_guest, '/api/random-videos?limit=5&exclude='+video['id']),
                                 [], 'an explicit exclusion takes priority over a high score')
            finally:
                share.stop()

    def test_owner_account_persists_and_password_rotation_revokes_authority(self):
        from urllib.parse import urlsplit

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            profile = root/'lan-share-password.json'
            class Catalog:
                def libraries(self):
                    return [{'id':'demo','name':'Demo','root':str(root)}]
            def fresh():
                return LanShare(Catalog(),addresses=lambda:['127.0.0.1'],password_path=profile)
            share = fresh()
            def http_request(route, auth=None, payload=None):
                origin = share.status()['url'].rstrip('/')
                with closing(http.client.HTTPConnection('127.0.0.1',urlsplit(origin).port,timeout=4)) as conn:
                    headers = {'Cookie':auth} if auth else {}
                    if payload is not None:
                        headers.update({'Content-Type':'application/json','Origin':origin})
                    conn.request('GET' if payload is None else 'POST',route,
                                 None if payload is None else json.dumps(payload),headers)
                    response = conn.getresponse()
                    return response.status,dict(response.getheaders()),response.read()
            def start():
                share.start({'address':'127.0.0.1','port':0,'library_ids':['demo'],'password':'fixture-password'})
            def login(username, password):
                creds = {'password':password}
                if username:
                    creds['username'] = username
                code,headers,_ = http_request('/api/login',payload=creds)
                self.assertEqual(code,204)
                return headers['Set-Cookie'].split(';')[0]
            def is_owner(auth):
                status,_,response = http_request('/api/rating-session',auth)
                self.assertEqual(status,200)
                return json.loads(response)['permission'] == 'trash'
            try:
                start()
                self.assertEqual(share.rating_accounts(),[])
                self.assertEqual(share.save_rating_account({'username':'FixtureOwner','password':'separate-owner-password',
                                                           'permission':'trash'}),
                                 [{'username':'fixtureowner','permission':'trash'}])
                self.assertNotIn('separate-owner-password',''.join(path.read_text(encoding='utf8') for path in root.iterdir()))
                self.assertEqual(http_request('/api/login',payload={'username':'FixtureOwner','password':'fixture-password'})[0],401)
                self.assertEqual(http_request('/api/login',payload={'username':'unknown','password':'fixture-password'})[0],401)
                self.assertEqual(http_request('/api/login',payload={'password':'fixture-password'})[0],401)
                owner = login('FixtureOwner','separate-owner-password')
                self.assertTrue(is_owner(owner))
                share.save_rating_account({'username':'FixtureOwner','password':'owner-password-changed','permission':'trash'})
                self.assertEqual(http_request('/api/rating-session',owner)[0],401)
                share.stop()
                share = fresh()
                start()
                self.assertEqual(http_request('/api/rating-session',owner)[0],401)
                self.assertEqual(share.rating_accounts(),[{'username':'fixtureowner','permission':'trash'}])
                self.assertEqual(http_request('/api/login',payload={'username':'FixtureOwner','password':'separate-owner-password'})[0],401)
                owner = login('FixtureOwner','owner-password-changed')
                self.assertTrue(is_owner(owner))
                self.assertEqual(share.save_rating_account({'username':'fixtureowner','permission':'rate'}),
                                 [{'username':'fixtureowner','permission':'rate'}])
                self.assertEqual(http_request('/api/rating-session',owner)[0],401)
                rated = login('FIXTUREOWNER','owner-password-changed')
                self.assertEqual(json.loads(http_request('/api/rating-session',rated)[2]),{'permission':'rate'})
                self.assertEqual(http_request('/api/rating-pair',payload={'code':'12345678'})[0],404)
                self.assertEqual(share.delete_rating_account({'username':'fixtureowner'}),[])
                self.assertEqual(http_request('/api/rating-session',rated)[0],401)
            finally:
                share.stop()

    def test_real_owner_zero_moves_only_selected_attachment(self):
        from urllib.parse import urlsplit
        from local_video.desktop_service import DesktopService
        from local_video.discovery import Video

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            library, trash = root/'fixture', root/'trash'
            library.mkdir()
            trash.mkdir()
            service = DesktopService(root/'data', root)
            try:
                store = service._store
                service._libraries.items = [{'id':'fixture','name':'Fixture','path':str(library)}]
                store.video_ratings.configure(trash)
                paths = {}
                for media in ('1','2'):
                    clip = Video('19',media,'fixture','https://video.twimg.com/test.mp4','https://x.com/fixture/status/19')
                    job = store.enqueue(clip,library,'best')
                    path = library/f'19-{media}.mp4'
                    path.write_bytes(media.encode('ascii'))
                    paths[media.encode('ascii')] = path
                    store.set_state(job,'completed',bytes=1)
                    with store.lock,store.db:
                        store.db.execute('UPDATE jobs SET local_path=? WHERE id=?',(str(path),job))
                        store.resources.record(job)
                share = LanShare(service._lan_share.catalog, addresses=lambda:['127.0.0.1'])
                try:
                    state = share.start({'address':'127.0.0.1','port':0,'library_ids':['fixture'],
                                         'password':'fixture-password'})
                    origin = state['url'].rstrip('/')
                    auth = {}
                    def request(route, payload=None):
                        with closing(http.client.HTTPConnection('127.0.0.1',urlsplit(origin).port,timeout=4)) as conn:
                            headers = dict(auth)
                            if payload is not None:
                                headers.update({'Content-Type':'application/json','Origin':origin})
                            conn.request('POST' if payload is not None else 'GET',route,
                                         json.dumps(payload) if payload is not None else None,headers)
                            reply = conn.getresponse()
                            return reply.status,dict(reply.getheaders()),reply.read()
                    share.save_rating_account({'username':'owner','password':'owner-password','permission':'trash'})
                    share.save_rating_account({'username':'separate','password':'other-password','permission':'view'})
                    status,headers,_ = request('/api/login',{'username':'owner','password':'owner-password'})
                    self.assertEqual(status,204)
                    auth['Cookie'] = headers['Set-Cookie'].split(';')[0]
                    items = json.loads(request('/api/random-videos')[2])['items']
                    self.assertEqual(len(items),2)
                    first_batch = json.loads(request('/api/random-videos?queue=1&limit=1')[2])['items']
                    second_batch = json.loads(request('/api/random-videos?queue=1&limit=1')[2])['items']
                    self.assertNotEqual(first_batch[0]['id'],second_batch[0]['id'])
                    ticket = first_batch[0]['url'].split('/')[-1]
                    self.assertEqual(request('/api/view',{'ticket':ticket,'watched':False})[0],204)
                    self.assertEqual(request('/api/view',{'ticket':ticket,'watched':True})[0],204)
                    self.assertEqual(request('/api/view',{'release':True})[0],204)
                    self.assertEqual(json.loads(request('/api/random-videos?queue=1')[2])['items'][0]['id'],second_batch[0]['id'])
                    self.assertEqual(request('/api/view',{'clear':True})[0],204)
                    old_cards = json.loads(request('/api/items?library=fixture&view=cards')[2])['cards']
                    card, = old_cards
                    self.assertEqual(len(card['media']),2)
                    resume = {'ticket':card['media'][0]['url'].split('/')[-1]}
                    status,_,body = request('/api/resume',resume)
                    self.assertEqual(status,200)
                    self.assertIsNone(json.loads(body)['position'])
                    save = dict(resume,position=14,revision='')
                    self.assertEqual(request('/api/resume',save)[0],200)
                    self.assertEqual(request('/api/resume',save)[0],409)
                    self.assertEqual(json.loads(request('/api/resume',resume)[2])['position'],14)
                    owner_cookie = auth.pop('Cookie')
                    _,headers,_ = request('/api/login',{'username':'separate','password':'other-password'})
                    auth['Cookie'] = headers['Set-Cookie'].split(';')[0]
                    self.assertEqual(request('/api/resume',resume)[0],404)
                    other = json.loads(request('/api/items?library=fixture&view=cards')[2])['cards'][0]['media'][0]
                    other_resume = {'ticket':other['url'].split('/')[-1]}
                    self.assertIsNone(json.loads(request('/api/resume',other_resume)[2])['position'])
                    auth['Cookie'] = owner_cookie
                    self.assertEqual(request('/api/view',{'clear':True})[0],204)
                    self.assertIsNone(json.loads(request('/api/resume',resume)[2])['position'])
                    selected,sibling = items
                    self.assertEqual((selected['source'], selected['author']), (card['source'], card['author']))
                    original = request(selected['url'])[2]
                    other = request(sibling['url'])[2]
                    ticket = selected['url'].split('/')[-1]
                    code,_,body = request('/api/rating',{'ticket':ticket,'score':0})
                    self.assertEqual(code,200)
                    undo = json.loads(body)['undo']
                    self.assertFalse(paths[original].exists())
                    self.assertEqual(paths[other].read_bytes(),other)
                    self.assertEqual([item.read_bytes() for item in trash.iterdir()],[original])
                    self.assertEqual(request(selected['url'])[0],404)
                    self.assertEqual(request(sibling['url'])[2],other)
                    self.assertTrue(json.loads(request('/api/rating',{'ticket':ticket})[2])['excluded'])
                    live, = json.loads(request('/api/items?library=fixture&view=cards')[2])['cards']
                    self.assertEqual([item['id'] for item in live['media']],[sibling['id']])
                    owner = auth.pop('Cookie')
                    _,headers,_ = request('/api/login',{'username':'owner','password':'owner-password'})
                    auth['Cookie'] = headers['Set-Cookie'].split(';')[0]
                    self.assertEqual(request('/api/rating',{'undo':undo})[0],403)
                    auth['Cookie'] = owner
                    self.assertEqual(request('/api/rating',{'undo':undo})[0],204)
                    self.assertEqual(paths[original].read_bytes(),original)
                    self.assertEqual(request('/api/rating',{'undo':undo})[0],403)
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
        from local_video.services.lan_share import CORE_ASSETS

        class Catalog:
            def libraries(self):
                return [{'id':'fixture','name':'Fixture'}]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def write_bundle(marker):
                for path, _ in CORE_ASSETS.values():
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
                    for route, (path, _) in CORE_ASSETS.items():
                        self.assertEqual(fetch(old,route),f'old:{path}')
                    old.stop()
                    fresh = LanShare(Catalog(),addresses=lambda:['127.0.0.1'])
                    try:
                        fresh.start(config)
                        for route, (path, _) in CORE_ASSETS.items():
                            self.assertEqual(fetch(fresh,route),f'new:{path}')
                    finally:
                        fresh.stop()
                finally:
                    old.stop()

    def test_desktop_access_log_reads_bounded_newest_rows_across_rotation(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / 'lan-access.log'
            share = LanShare(object(), access_log_path=log)
            self.assertEqual(share.recent_access_log(), [])
            rotated = log.with_name(log.name + '.1')
            rotated.write_bytes(b'oversized\n' + b'X' * 500 + b'\n'
                                b'2026-12-10T20:30:00+08:00\t192.0.2.1\n'
                                b'2026-12-10T20:31:00+08:00\t192.0.2.2\n')
            log.write_bytes(b'not recorded data\tpassword\n'
                            b'2026-12-10T20:32:00+08:00\t192.0.2.3\n'
                            b'2026-12-10T20:33:00+08:00\t192.0.2.4\textra\n'
                            b'2026-12-10T20:34:00+08:00\t192.0.2.5')
            with patch('local_video.services.lan_share.ACCESS_LOG_MAX_BYTES', 150), \
                 patch('local_video.services.lan_share.ACCESS_LOG_MAX_ROWS', 2):
                self.assertEqual(share.recent_access_log(), [
                    {'timestamp':'2026-12-10T20:32:00+08:00', 'ip':'192.0.2.3'},
                    {'timestamp':'2026-12-10T20:31:00+08:00', 'ip':'192.0.2.2'},
                ])

    def test_only_home_page_visits_log_the_connection_ip_across_restarts(self):
        from datetime import datetime

        class Catalog:
            def libraries(self):
                return [{'id':'demo', 'name':'Demo'}]

        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / 'lan-access.log'
            config = {'address':'127.0.0.1', 'port':0, 'library_ids':['demo']}

            def visit(method, path, headers=None):
                with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=4)) as conn:
                    conn.request(method, path, headers=headers or {})
                    reply = conn.getresponse()
                    reply.read()
                    return reply.status

            for expected in (1, 2):
                share = LanShare(Catalog(), addresses=lambda:['127.0.0.1'], access_log_path=log)
                try:
                    port = int(share.start(config)['url'].split(':')[-1].rstrip('/'))
                    self.assertEqual(visit('HEAD','/'), 200)
                    self.assertEqual(visit('GET','/share.css'), 200)
                    self.assertEqual(visit('GET','/api/libraries'), 401)
                    self.assertEqual(visit('GET','/lan-access.log'), 404)
                    self.assertEqual(visit('GET','/',{'Host':'invalid.test'}), 403)
                    self.assertEqual(visit('GET','/',{'X-Forwarded-For':'192.0.2.34',
                                                       'Cookie':'not-written=fixture'}), 200)
                    lines = log.read_text(encoding='utf8').splitlines()
                    self.assertEqual(len(lines), expected)
                    for line in lines:
                        timestamp, ip = line.split('\t')
                        self.assertIsNotNone(datetime.fromisoformat(timestamp).utcoffset())
                        self.assertEqual(ip, '127.0.0.1')
                    if expected == 2:
                        with patch('local_video.services.lan_share.ACCESS_LOG_MAX_BYTES', log.stat().st_size):
                            self.assertEqual(visit('GET','/'), 200)
                        rotated = log.with_name(log.name + '.1')
                        self.assertEqual(rotated.read_text(encoding='utf8').splitlines(), lines)
                        self.assertEqual(len(log.read_text(encoding='utf8').splitlines()), 1)
                finally:
                    share.stop()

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
            share.save_rating_account({'username':'reader','permission':'view','password':'fixture-reader-password'})
            status = share.start({'address':'127.0.0.1','port':0,'library_ids':['public-demo']})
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
            code, headers, _ = request('POST','/api/login',{'Content-Type':'application/json','Origin':status['url'].rstrip('/')},json.dumps({'username':'reader','password':'fixture-reader-password'}))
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
