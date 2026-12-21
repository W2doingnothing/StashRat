# SPDX-License-Identifier: LicenseRef-MITNC-1.0
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest

from local_video.desktop_service import DesktopService
from local_video.local_import_files import fingerprint
from local_video.services.random_feed import RandomFeed


class FileSyncTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        base = Path(folder.name).resolve()
        self.root = base/'Test library'
        self.root.mkdir()
        self.service = DesktopService(base/'data',base/'home')
        self.addCleanup(self.service._close)
        self.sync = self.service._file_sync
        self.library = self.service._libraries.add('test',self.root)['id']
        self.collection = self.service._local.collection
        self.path = self.root/'original.mp4'
        self.path.write_bytes(b'test-content')
        self.entry = self.collection.add(dict(kind='video',title='test',bytes=self.path.stat().st_size,
            extension='mp4',pages=[]),fingerprint(self.path,'video',[]),self.path,self.root,self.library,True,True)
        self.collection.set_tags(self.entry,['tag'])
        self.sync.check()

    def test_status_selection_spans_pages_and_is_scoped(self):
        self.sync.issues = {('local',i):dict(state='missing',library=self.library,label=str(i),
                             entry=i,location=i,selectable=True) for i in range(1,226)}
        self.sync.issues['other'] = dict(library='other',state='offline',label='external')
        request = dict(library_id=self.library,state='missing',limit=25,select=True)
        page = self.service.call('file_status',request)
        self.assertTrue(page['ok'],page.get('error'))
        self.assertEqual(page['data']['total'],225)
        self.assertEqual(len(page['data']['items']),25)
        selected = page['data']['selection']
        self.assertEqual(len(set(selected)),225)
        self.sync.issues[('local',226)] = dict(state='missing',library=self.library,label='new',
                                             location=226,selectable=True)
        tail = self.service.call('file_status',dict(request,offset=225))['data']
        self.assertEqual([item['location'] for item in tail['items']],[226])
        self.assertNotIn(226,selected)
        self.assertEqual(tail['counts']['missing'],226)
        self.assertTrue(self.service.call('file_status',dict(offset=9999,limit=25))['data']['items'])

    def batch(self, action, **args):
        result = self.service.call('file_batch',dict(action=action,**args))
        self.assertTrue(result['ok'],result)
        batches = self.service._file_batches
        if batches.worker:
            batches.worker.join(10)
            self.assertFalse(batches.worker.is_alive())
        return self.service.call('file_batch_status')['data']

    def plan(self, kind='locate'):
        self.sync.check()
        loc = self.collection.location_rows(self.entry)[0]['id']
        return self.batch('preview',kind=kind,library_id=self.library,locations=[loc])

    def test_batch_location_matches_digest_and_revalidates(self):
        folder = self.root/'folder'
        folder.mkdir()
        self.service._native.choose_folder = lambda: str(folder)
        data = self.path.read_bytes()
        self.path.unlink()
        (folder/self.path.name).write_bytes(b'fake-content')
        target = folder/'renamed.mp4'
        target.write_bytes(data)
        # A new file on Windows may reuse the removed file ID. Simulate a new volume.
        with self.collection.db as db:
            db.execute("UPDATE local_locations SET sig='[1,2,3,4]' WHERE entry=?",(self.entry,))
        plan = self.plan()
        self.assertEqual(plan['stage'],'ready',plan)
        row, = plan['items']
        self.assertEqual([c['label'] for c in row['choices']],['renamed.mp4'])
        self.assertIsNone(self.collection.get_location(self.entry))
        chosen = {str(row['id']):0}
        target.write_bytes(b'fake-content')
        failed = self.batch('apply',token=plan['token'],choices=chosen)
        self.assertEqual(failed['done'],0)
        target.write_bytes(data)
        plan = self.plan()
        result = self.batch('apply',token=plan['token'],choices=chosen)
        self.assertEqual(result['done'],1,result)
        self.assertEqual(Path(self.collection.get_location(self.entry)['path']),target)
        self.assertFalse(self.service.call('file_batch',dict(action='apply',token=plan['token'],choices=chosen))['ok'])
        restored = self.batch('undo',token=result['token'])
        self.assertEqual(restored['done'],1,restored)
        self.assertEqual(Path(self.collection.location_rows(self.entry)[0]['path']),self.path)
        self.assertEqual(target.read_bytes(),data)

    def test_batch_multiple_external_choices_require_consent(self):
        folder=self.root.parent/'outside'
        folder.mkdir()
        self.service._native.choose_folder=lambda:str(folder)
        for name in ('a.mp4','b.mp4'):
            (folder/name).write_bytes(self.path.read_bytes())
        self.path.unlink()
        plan=self.plan()
        row,=plan['items']
        self.assertEqual(len(row['choices']),2)
        options=dict(token=plan['token'],choices={str(row['id']):1})
        self.assertFalse(self.service.call('file_batch',dict(action='apply',**options))['ok'])
        result=self.batch('apply',external=True,**options)
        self.assertEqual(result['done'],1,result)
        location=self.collection.get_location(self.entry)
        self.assertFalse(location['managed'])
        self.assertEqual(Path(location['path']).name,'b.mp4')

    def test_cleanup_requires_consent_restores_group_and_survives_restart(self):
        other = self.root/'kept.mp4'
        other.write_bytes(b'another video')
        c = self.collection
        entry = c.add(dict(kind='video',title='kept',bytes=13,extension='mp4',pages=[]),
                      fingerprint(other,'video',[]),other,self.root,self.library,True,True)
        with c.lock,c.db:
            gid = c.db.execute('INSERT INTO local_groups(library,title,cover) VALUES(?,?,?)',
                               (self.library,'pair',self.entry)).lastrowid
            self.service._groups.save_members(self.library,gid,[entry,self.entry])
        self.path.unlink()
        preview = self.plan('clean')
        item = preview['items'][0]
        self.assertEqual(item['group']['title'],'pair')
        self.assertFalse(c.excluded(self.library,self.entry))
        args = dict(token=preview['token'],choices={str(item['id']):0})
        self.assertFalse(self.service.call('file_batch',dict(action='apply',**args))['ok'])
        self.assertEqual(self.batch('apply',confirmed=True,**args)['done'],1)
        self.assertTrue(c.excluded(self.library,self.entry))
        self.assertEqual(self.service._groups.members(gid),[])
        self.assertEqual(other.read_bytes(),b'another video')
        self.service._file_batches.previous()
        self.assertEqual(self.batch('undo',token=args['token'])['done'],1)
        self.assertFalse(c.excluded(self.library,self.entry))
        self.assertEqual(self.service._groups.members(gid),[entry,self.entry])
        self.assertEqual(self.service._groups.group(self.library,gid)['cover'],self.entry)
        self.sync.check()
        self.assertTrue(self.sync.status()['items'][0]['removable'])

    def test_cleanup_rechecks_returned_file_and_new_copy(self):
        data = self.path.read_bytes()
        self.path.unlink()
        for target in [self.path,self.root/'copy.mp4']:
            preview = self.plan('clean')
            item = preview['items'][0]
            self.assertTrue(item['choices'])
            target.write_bytes(data)
            result = self.batch('apply',confirmed=True,token=preview['token'],choices={str(item['id']):0})
            self.assertEqual(result['done'],0)
            self.assertTrue(result['items'][0]['reason'])
            self.assertFalse(self.collection.excluded(self.library,self.entry))
            self.assertEqual(target.read_bytes(),data)
            target.unlink()

    def test_cleanup_rechecks_rating_and_root(self):
        loc = self.collection.location_rows(self.entry)[0]['id']
        self.path.unlink()
        preview = self.plan('clean')
        self.service._video_ratings.set_score(self.library,None,self.entry,loc,3)
        result = self.batch('apply',token=preview['token'],choices={str(loc):0},confirmed=True)
        self.assertEqual(result['done'],0)
        preview = self.plan('clean')
        self.root.rename(self.root.with_name('offline'))
        result = self.batch('apply',token=preview['token'],choices={str(loc):0},confirmed=True)
        self.assertEqual(result['done'],0)
        self.assertFalse(self.collection.excluded(self.library,self.entry))

    def auto_config(self,action='enable',**kwargs):
        result = self.service.call('file_auto_configure',dict(action=action,library_id=self.library,**kwargs))
        self.assertTrue(result['ok'],result)
        return result['data']

    def picture(self,name,color='red'):
        from PIL import Image
        path = self.root/name
        Image.new('RGB',(5,5),color).save(path)
        return path

    def registered(self,path):
        return self.collection.one('SELECT * FROM local_locations WHERE path=?',(str(path),))

    def test_auto_import_baseline_restart_slow_copy_and_duplicate(self):
        existing = self.picture('old.png')
        self.assertFalse(self.sync.status(dict(library_id=self.library))['auto']['enabled'])
        self.auto_config()
        self.sync.auto.tick(set(),True,100)
        path = self.picture('new.png')
        self.sync.auto.tick({path},False,101)
        self.picture('new.png','blue')
        self.sync.auto.tick(set(),False,110)
        self.sync.auto.tick({path},False,115)
        self.assertIsNone(self.registered(path))
        self.sync.auto.tick(set(),False,121)
        self.assertTrue(self.registered(path)['scanned'])
        again = self.picture('duplicate.png','blue')
        missed = self.picture('offline.png','green')
        from local_video.services.auto_import import AutoImport
        auto = AutoImport(self.sync)
        auto.tick(set(),True,130)
        auto.tick(set(),False,142)
        self.assertIsNone(self.registered(existing))
        self.assertIsNone(self.registered(again))
        self.assertIsNotNone(self.registered(missed))
        self.assertEqual(len(self.collection.rows('SELECT * FROM local_memberships')),3)

    def test_auto_import_shared_consent_pause_and_disable(self):
        from types import SimpleNamespace
        self.addCleanup(setattr,self.service._lan_share,'_profile',self.service._lan_share._profile)
        self.service._lan_share._profile = lambda:(None,SimpleNamespace(libraries={self.library:str(self.root)}))
        self.auto_config()
        auto = self.sync.auto
        auto.tick(set(),True,100)
        path = self.picture('new.png')
        auto.tick({path},False,101)
        auto.tick(set(),False,112)
        self.assertIsNone(self.registered(path))
        self.auto_config('sharing',share=True)
        self.auto_config('pause')
        auto.tick(set(),True,120)
        self.assertIsNone(self.registered(path))
        self.auto_config('resume')
        auto.tick(set(),True,121)
        auto.tick(set(),False,135)
        self.assertTrue(self.registered(path))
        another = self.picture('stop.png','yellow')
        auto.tick({another},False,140)
        self.auto_config('disable')
        auto.tick(set(),True,160)
        self.assertIsNone(self.registered(another))

    def test_auto_import_folder_trash_skip_and_invalid(self):
        folder = self.root/'watch'
        folder.mkdir()
        self.service._native.choose_folder = lambda:str(folder)
        data = self.path.read_bytes()
        self.trash_video()
        self.auto_config(subfolder=True)
        auto = self.sync.auto
        auto.tick(set(),True,100)
        copy = folder/'renamed.mp4'
        copy.write_bytes(data)
        outside = self.picture('elsewhere.png')
        bad = folder/'bad.png'
        bad.write_bytes(b'broken')
        good = self.picture('watch/safe.png')
        auto.tick({bad,good,copy,outside},False,101)
        auto.tick(set(),False,115)
        self.assertTrue(self.registered(good))
        for path in [copy,bad,outside]:
            self.assertIsNone(self.registered(path))
        self.assertEqual(self.sync.status(dict(library_id=self.library))['auto']['failed'],1)
        self.collection.exclude(self.library,self.registered(good)['entry'])
        duplicate = self.picture('watch/again.png')
        auto.tick({duplicate},False,120)
        auto.tick(set(),False,135)
        self.assertIsNone(self.registered(duplicate))

    def test_auto_import_root_identity_and_conflicting_work(self):
        self.auto_config()
        auto = self.sync.auto
        auto.tick(set(),True,1)
        path = self.picture('offline.png')
        auto.tick({path},False,2)
        self.service._file_batches.state = dict(stage='applying')
        auto.tick(set(),False,15)
        self.assertIsNone(self.registered(path))
        self.service._file_batches.state = {}
        moved = self.root.with_name('unplugged')
        self.root.rename(moved)
        self.root.mkdir()
        replacement = self.picture('offline.png','green')
        auto.tick(set(),True,30)
        auto.tick(set(),False,50)
        self.assertIsNone(self.registered(replacement))
        self.root.rename(self.root.with_name('replacement'))
        moved.rename(self.root)
        auto.tick(set(),True,60)
        auto.tick(set(),False,75)
        self.assertTrue(self.registered(path))

    def trash_video(self):
        trash = self.root.parent/'trash'
        trash.mkdir()
        rating = self.service._video_ratings
        rating.configure(trash)
        location = self.collection.location_rows(self.entry)[0]['id']
        rating.set_score(self.library,None,self.entry,location,4)
        result = rating.set_score(self.library,None,self.entry,location,0)
        self.sync.check()
        return result['trash_id'],location

    def test_trash_cannot_be_forgotten_or_relinked(self):
        identifier,loc = self.trash_video()
        self.assertFalse(self.path.exists())
        self.assertNotIn('missing',[item['state'] for item in self.sync.status()['items']])
        self.assertEqual(self.sync.status()['trash'],1)
        params = dict(id=self.entry,location_id=loc)
        self.assertFalse(self.service.call('file_forget',dict(params,library_id=self.library))['ok'])
        self.service._native.choose_local_import = lambda *a,**k: self.fail('protected')
        self.assertFalse(self.service.call('local_media_relocate',params)['ok'])
        self.assertTrue(self.collection.trash_protected(loc))
        self.service._video_ratings.restore(identifier)
        self.sync.check()
        self.assertEqual(self.service.call('library_cards',dict(library_id=self.library))['data']['total'],1)
        self.assertEqual(self.service._video_ratings.describe(self.library,None,self.entry,loc)['rating'],4)

    def test_trash_old_exclusion_needs_explicit_relink(self):
        identifier,_ = self.trash_video()
        self.collection.exclude(self.library,self.entry)
        self.assertTrue(self.service._video_ratings.status()['items'][0]['excluded'])
        self.assertTrue(self.service.call('video_trash_restore',dict(id=identifier,relink=True))['ok'])
        self.assertFalse(self.collection.excluded(self.library,self.entry))
        self.sync.check()
        self.assertEqual(self.service.call('library_cards',dict(library_id=self.library))['data']['total'],1)

    def test_external_rename_delete_restore_and_same_size_replacement(self):
        feed = RandomFeed(self.service._store,self.service._libraries,[self.library])
        current = feed.step('current')
        feed.play(current['revision'],lambda _: {})
        feed.observe(False)
        feed.observe(True)
        dest = self.root/'sub'/'new.mp4'
        dest.parent.mkdir()
        self.path.rename(dest)
        self.sync.check({self.path,dest})
        self.assertEqual(Path(self.collection.get_location(self.entry)['path']),dest)
        self.assertTrue(self.service._store.watch.snapshot('desktop',feed._scope)[0][feed._keys[0]][1])
        dest.unlink()
        self.sync.check({dest})
        self.assertIsNone(feed.step('next'))
        self.assertIn('missing',[r['state'] for r in self.sync.status()['items']])
        self.assertEqual(self.service.call('library_cards',dict(library_id=self.library))['data']['total'],0)
        dest.write_bytes(b'fake-content')
        self.sync.check({dest})
        self.assertIsNone(self.collection.get_location(self.entry))
        self.assertIn('changed',[r['state'] for r in self.sync.status()['items']])
        dest.write_bytes(b'test-content')
        self.sync.check({dest})
        self.assertIsNotNone(self.collection.get_location(self.entry))
        self.assertEqual(self.service.call('library_cards',dict(library_id=self.library))['data']['total'],1)
        self.assertEqual(self.service._local.page(dict(library_id=self.library))['items'][0]['tags'],['tag'])

    def test_startup_rename_offline_and_reconnect(self):
        dest = self.root/'renamed.mp4'
        self.path.rename(dest)
        self.sync.check()
        self.assertEqual(Path(self.collection.get_location(self.entry)['path']),dest)
        offline = self.root.with_name('offline')
        self.root.rename(offline)
        self.sync.check()
        self.assertIn(self.library,self.service._store.offline_libraries)
        self.assertNotIn('missing',[r['state'] for r in self.sync.status()['items']])
        self.root.mkdir()
        self.sync.check()
        self.assertIn('root_changed',[r['state'] for r in self.sync.status()['items']])
        self.root.rmdir()
        offline.rename(self.root)
        self.sync.check()
        self.assertNotIn(self.library,self.service._store.offline_libraries)
        self.assertIsNotNone(self.collection.get_location(self.entry))

    def test_only_a_still_missing_scanned_record_can_be_removed(self):
        location = self.collection.location_rows(self.entry)[0]['id']
        args = dict(id=self.entry,location_id=location,library_id=self.library)
        self.path.unlink()
        self.sync.check({self.path})
        self.path.write_bytes(b'test-content')
        self.assertFalse(self.service.call('file_forget',args)['ok'])
        self.assertTrue(self.path.exists())
        self.path.unlink()
        self.assertTrue(self.service.call('file_forget',args)['ok'])
        self.assertTrue(self.collection.excluded(self.library,self.entry))

    def test_moved_download_keeps_completion_and_verified_content(self):
        from local_video.discovery import Video
        src = self.root/'clip.mp4'
        src.write_bytes(b'x-video')
        store = self.service._store
        job = store.enqueue(Video('567','1','test','https://video.twimg.com/test.mp4',
                                  'https://x.com/test/status/567'),str(self.root),'best')
        store.set_state(job,'completed',bytes=7,sha256=fingerprint(src,'video',[]))
        with store.lock,store.db:
            store.db.execute('UPDATE jobs SET local_path=? WHERE id=?',(str(src),job))
        self.sync.check()
        target = self.root/'another.mp4'
        src.rename(target)
        self.sync.check({src,target})
        row = store.get_many([job])[0]
        self.assertEqual(row['state'],'completed')
        self.assertEqual(Path(row['local_path']),target)
        target.write_bytes(b'changed')
        self.sync.check({target})
        self.assertIn(('x',job),store.unavailable_media)

    def test_move_outside_library_stays_missing(self):
        dest = self.root.parent/'private.mp4'
        self.path.rename(dest)
        self.sync.check({self.path,dest})
        self.assertIsNone(self.collection.get_location(self.entry))
        self.assertTrue(dest.exists())

    @unittest.skipUnless(os.name=='nt','Windows directory notifications')
    def test_real_notifications_and_shutdown(self):
        self.sync.worker.start()
        def until(check):
            end = time.monotonic()+8
            while time.monotonic()<end:
                if check():
                    return
                time.sleep(.05)
            self.fail('notification timeout')
        until(lambda: self.root in self.sync.watchers and self.sync.watchers[self.root].ready.is_set())
        dest = self.root/'live.mp4'
        self.path.rename(dest)
        until(lambda: Path(self.collection.location_rows(self.entry)[0]['path'])==dest)
        dest.unlink()
        until(lambda: ('local',self.entry) in self.service._store.unavailable_media)
        self.assertTrue(self.sync.close())
        for watcher in self.sync.watchers.values():
            watcher.join(timeout=2)
            self.assertFalse(watcher.is_alive())
