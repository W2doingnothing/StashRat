import tempfile
import unittest
from pathlib import Path
from local_video.store import Store
from local_video.discovery import Video
from local_video.local_collection import LocalCollection


class ResourceTests(unittest.TestCase):
    def test_large_library_twenty_consecutive_pages(self):
        LocalCollection(self.store)
        libraries = {'fixture': str(self.root / 'fixture')}
        with self.store.db as db:
            db.executemany('''INSERT INTO local_entries(id,kind,digest,title,extension,bytes,added)
                VALUES (?,'video',?,?,'mp4',5,?)''', ((i, i, i, i) for i in range(1, 10001)))
            db.execute("INSERT INTO local_memberships SELECT 'fixture',id FROM local_entries")
        keys = []
        for offset in range(0, 2000, 100):
            page = self.store.resources.page(libraries.values(), libraries=libraries, limit=100, offset=offset)
            self.assertEqual(page['total'], 10000)
            keys.extend(row['key'] for row in page['resources'])
        self.assertEqual(keys, [f'local:{i}' for i in range(10000, 8000, -1)])

    def test_local_page_batches_details_and_preserves_membership_order(self):
        LocalCollection(self.store)
        db = self.store.db
        libraries = {k: str(self.root/k) for k in ('b', 'a')}
        with db:
            db.executemany("""INSERT INTO local_entries(id,kind,digest,title,extension,bytes,added)
                VALUES (?,'video',?,?,'mp4',5,?)""", [(i,i,i,i) for i in range(1,104)])
            for lib in ('b', 'a', 'other'):
                db.execute('INSERT INTO local_memberships SELECT ?,id FROM local_entries', (lib,))
            db.execute("INSERT INTO local_tags SELECT id,'z','Z' FROM local_entries")
            db.execute("INSERT INTO local_tags SELECT id,'a','A' FROM local_entries")
            db.executemany("""INSERT INTO local_locations(entry,path,path_key,root,directory,managed,owner,sig)
                VALUES (103,?,?,'',0,0,?,'')""", [('b.mp4','b','b'), ('a.mp4','a','a')])
        statements = []
        db.set_trace_callback(statements.append)
        try:
            page = self.store.resources.page(libraries.values(), libraries=libraries, limit=100)
        finally:
            db.set_trace_callback(None)
        self.assertLessEqual(len(statements), 5)
        self.assertEqual([r['key'] for r in page['resources']], [f'local:{i}' for i in range(103,3,-1)])
        self.assertTrue(all(r['tags'] == ['A','Z'] for r in page['resources']))
        self.assertEqual([(r['library_id'],r['filename']) for r in page['resources'][0]['locations']],
                         [('a','a.mp4'), ('b','b.mp4')])
        last = self.store.resources.page(libraries.values(), libraries=libraries, limit=100, offset=200)
        self.assertEqual((last['total'], last['offset'], len(last['resources'])), (103,100,3))
        self.assertEqual(last['resources'][0]['locations'][0]['state'], 'missing')

    def test_share_page_visibility_scales_with_cards(self):
        LocalCollection(self.store)
        db = self.store.db
        root = str((self.root/'a').resolve())
        with db:
            source = db.execute("""INSERT INTO model_sources(platform,scope,kind,label)
                                   VALUES ('telegram','test','test','')""").lastrowid
            db.execute("""WITH RECURSIVE nums(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM nums WHERE i<400)
                INSERT INTO model_contents(id,source_id,native_id) SELECT i,?,i FROM nums""", (source,))
            db.execute("INSERT INTO model_media SELECT id,id,id,'video' FROM model_contents")
            db.execute("INSERT INTO model_variants SELECT id,id,'best','mp4',0,0 FROM model_media")
            db.execute("""INSERT INTO model_locations(id,variant_id,output,state)
                          SELECT id,id,?,'completed' FROM model_variants""", (root,))
            db.execute("INSERT INTO model_saved(media_id,added_at) SELECT id,id FROM model_media")
            db.execute("INSERT INTO telegram_saved SELECT 'a',id,id,id,id,1,'' FROM model_locations")
            db.execute("INSERT INTO local_tags SELECT id,'tag','Tag' FROM model_media")
            db.execute("INSERT INTO duplicate_links VALUES ('local',400,'',?,'','other','','')", (root,))
        # Limit VM work, independent of wall-clock speed. A full library scan
        # for each card takes millions of instructions on this fixture.
        ticks = []
        db.set_progress_handler(lambda: ticks.append(1), 1000)
        try:
            page = self.store.resources.page([root], libraries={'a':root}, share_cards=True, share_titles_only=True)
        finally:
            db.set_progress_handler(None, 0)
        self.assertLess(len(ticks), 500)
        self.assertEqual(page['total'], 399)
        self.assertEqual(page['resources'][0]['key'], 'content:399')
        statements = []
        db.set_trace_callback(statements.append)
        try:
            desktop = self.store.resources.page([root], libraries={'a':root}, local_tags=True)
        finally:
            db.set_trace_callback(None)
        self.assertEqual(desktop['total'], 400)
        self.assertTrue(all(r['tags'] == ['Tag'] for r in desktop['resources']))
        self.assertEqual(sum('FROM local_tags' in sql for sql in statements), 1)

    def test_page_loads_tags_in_one_query(self):
        for i in range(5):
            self.add(tid=str(i))
            self.store.catalog.set_tags(str(i),['旅行'])
        statements=[]
        self.store.db.set_trace_callback(statements.append)
        try:page=self.store.resources.page([self.root/'a'])
        finally:self.store.db.set_trace_callback(None)
        self.assertTrue(all(r['tags']==['旅行'] for r in page['resources']))
        self.assertEqual(sum('JOIN catalog_tags' in sql for sql in statements),1)

    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        self.store=Store(self.root/'queue.db');self.addCleanup(self.store.close)

    def add(self,tid='1',mid='1',lib='a',quality='best',state='completed'):
        job=self.store.enqueue(Video(tid,mid,'alice','https://video.twimg.com/a.mp4?secret=hidden','https://x.com/alice/status/'+tid,tweet_text='标题 '+tid),self.root/lib,quality)
        self.store.set_state(job,state)
        return job

    def test_unique_resources_locations_scope_and_stable_recent(self):
        first=self.add();self.add(quality='720p');self.add(lib='b')
        second=self.add(tid='2');self.add(tid='3',state='pending');self.add(tid='4',lib='unconfigured')
        self.store.ignore_tweets(['1'])
        resources=self.store.resources
        page=resources.page([self.root/'a',self.root/'b'])
        self.assertEqual(page['total'],2)
        self.assertEqual([r['message_id'] for r in page['resources']],['2','1'])
        self.assertEqual(len(page['resources'][1]['locations']),3)
        self.assertNotIn('secret',repr(page));self.assertNotIn('video.twimg',repr(page))
        self.store.set_state(first,'completed')
        self.assertEqual(resources.page([self.root/'a'])['resources'][0]['message_id'],'2')
        self.store.catalog.set_tags('1',['旅行'])
        self.assertEqual(resources.page([self.root/'a'],tags=['旅行'])['total'],1)
        self.assertEqual(resources.page([self.root/'a'],query='标题 2')['total'],1)
        self.assertEqual(resources.page([self.root/'a'],offset=1,limit=1)['resources'][0]['message_id'],'1')
        self.assertEqual(resources.summary([self.root/'a'])['video_count'],2)
        self.assertEqual(resources.page([])['total'],0)

    def test_filename_search_including_unmoved_completed_files(self):
        self.add(tid='123',mid='456')
        page=self.store.resources.page([self.root/'a'],query='123_456.mp4')
        self.assertEqual(page['total'],1)
        self.assertEqual(page['resources'][0]['locations'][0]['filename'],'123_456.mp4')

    def test_legacy_backfill_is_undated_and_new_additions_sort_first(self):
        self.add();self.add(tid='2')
        with self.store.db:
            self.store.db.execute('DELETE FROM resource_entries')
            self.store.db.execute("DELETE FROM catalog_migrations WHERE name='resources-v1'")
        from local_video.resources import Resources
        projection=Resources(self.store.db,self.store.lock)
        page=projection.page([self.root/'a'])
        self.assertTrue(all(r['added_at'] is None for r in page['resources']))
        self.add(tid='3')
        self.assertEqual(projection.page([self.root/'a'])['resources'][0]['message_id'],'3')
        other=Store(self.root/'queue.db');self.addCleanup(other.close)
        self.assertEqual([r['message_id'] for r in other.resources.page([self.root/'a'])['resources']],['3','2','1'])
