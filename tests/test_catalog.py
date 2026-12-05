import tempfile
import unittest
from pathlib import Path

from local_video.discovery import Video, media_from_message
from local_video.store import Store


class CatalogTests(unittest.TestCase):
    def test_confirmed_author_identity_upgrade_retains_preferences_without_merging_other_messages(self):
        self.add(state='completed')
        self.add(tid='2',state='completed')
        cat=self.store.catalog
        cat.author_preferences('a',self.root/'a',['handle:alice'],starred=True,in_other=True)
        with self.store.lock,self.store.db:
            cat.upsert('1','alice',author_id='42')
        rows=cat.authors_page(self.root/'a',library_id='a',group='all')['authors']
        self.assertEqual({r['key'] for r in rows},{'id:42','handle:alice'})
        self.assertTrue(all(r['starred'] and r['in_other'] for r in rows))

    def test_author_organization_scope_sort_group_paging_and_undo(self):
        for tid, author in [('1','11'),('2','22'),('3','33')]:
            self.add(tid=tid, state='completed', author_id=author)
        self.add(mid='2', state='completed', author_id='11')
        cat=self.store.catalog
        old=cat.author_preferences('a',self.root/'a',['id:22'],starred=True)
        page=cat.authors_page(self.root/'a',library_id='a',group='root',limit=1)
        self.assertEqual(page['authors'][0]['key'],'id:22')
        self.assertTrue(page['authors'][0]['starred'])
        self.assertEqual(cat.authors_page(self.root/'a',library_id='b',group='root',limit=1)['authors'][0]['key'],'id:11')
        cat.author_preferences('a',self.root/'a',['id:22','id:33'],in_other=True)
        root=cat.authors_page(self.root/'a',library_id='a',group='root',limit=1)
        self.assertEqual(root['total'],2)
        self.assertTrue(root['authors'][0]['is_group'])
        self.assertEqual(root['authors'][0]['member_count'],2)
        self.assertEqual(root['authors'][0]['media_count'],2)
        self.assertEqual(cat.authors_page(self.root/'a',library_id='a',group='root',offset=1,limit=1)['authors'][0]['key'],'id:11')
        other=cat.authors_page(self.root/'a',library_id='a',group='other')
        self.assertEqual([a['key'] for a in other['authors']],['id:22','id:33'])
        self.assertTrue(other['authors'][0]['starred'])
        cat.set_tags('2',['selected'])
        filtered=cat.authors_page(self.root/'a',library_id='a',group='root',tags=['selected'])
        self.assertEqual(filtered['authors'][0]['member_count'],1)
        cat.author_preferences('a',self.root/'a',['id:22'],restore=old)
        self.assertFalse(cat.authors_page(self.root/'a',library_id='a',group='all')['authors'][1]['in_other'])
        self.assertEqual(cat.authors_page(self.root/'a',library_id='a',group='root',offset=999)['offset'],0)
        self.assertEqual(cat.library_counts(self.root/'a'),{'message_count':3,'media_count':4})

    def test_author_preferences_invalid_batch_is_atomic_and_persistent(self):
        self.add(state='completed',author_id='42')
        cat=self.store.catalog
        with self.assertRaises(ValueError):cat.author_preferences('a',self.root/'a',['id:42','nonexistent'],starred=True)
        self.assertFalse(cat.authors_page(self.root/'a',library_id='a')['authors'][0]['starred'])
        with self.assertRaises(ValueError):cat.author_preferences('a',self.root/'a',['id:42'],starred='true')
        cat.author_preferences('a',self.root/'a',['id:42'],in_other=True)
        restarted=Store(self.root/'queue.db')
        self.addCleanup(restarted.close)
        self.assertTrue(restarted.catalog.authors_page(self.root/'a',library_id='a',group='root')['authors'][0]['is_group'])

    def test_saved_collection_only_completed_including_ignored_and_author_scope(self):
        self.add(state='completed', author_id='42', display_name='推主显示名字')
        self.add(mid='2')
        self.add(tid='2', state='completed', author_id='99', display_name='Other')
        self.store.ignore_tweets(['1'])
        result = self.store.catalog.page(output=self.root / 'a', saved_only=True, author_key='id:42')
        self.assertEqual(result['total'], 1)
        self.assertTrue(result['tasks'][0]['ignored'])
        self.assertEqual(len(result['tasks'][0]['media']), 1)
        self.assertEqual(result['tasks'][0]['media'][0]['state'], 'completed')
        self.assertEqual(self.store.catalog.page()['total'], 1)
        self.assertEqual(self.store.catalog.page(output=self.root / 'a', saved_only=True, query='显示名字')['total'], 1)

    def test_authors_sorted_deduplicated_scoped_filtered_and_paginated(self):
        self.add(state='completed', author_id='42', display_name='Alice Example')
        self.add(state='completed', quality='720p', author_id='42')
        self.add(mid='2', state='completed')
        self.add(tid='2', state='completed', author_id='99', display_name='Same handle different ID')
        self.add(tid='3', lib='b', state='completed', author_id='42')
        self.add(tid='4', author_id='77')
        self.store.ignore_tweets(['1'])
        self.store.catalog.set_tags('1', ['旅行'])
        page = self.store.catalog.authors_page(self.root / 'a', limit=1)
        self.assertEqual(page['total'], 2)
        self.assertEqual([(a['key'], a['media_count'], a['message_count']) for a in page['authors']], [('id:42', 2, 1)])
        self.assertNotIn('avatar_url', repr(page))
        self.assertEqual(self.store.catalog.authors_page(self.root / 'a', offset=1)['authors'][0]['key'], 'id:99')
        self.assertEqual(self.store.catalog.authors_page(self.root / 'a', query='Example')['total'], 1)
        self.assertEqual(self.store.catalog.authors_page(self.root / 'a', tags=['旅行'])['total'], 1)
        self.assertEqual(self.store.catalog.authors_page(self.root / 'a', untagged=True)['authors'][0]['key'], 'id:99')
        self.assertEqual(self.store.catalog.authors_page(self.root / 'b')['authors'][0]['media_count'], 1)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()
        self.store = Store(self.root / 'queue.db')
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.store.close)

    def add(self, tid='1', mid='1', lib='a', state='pending', quality='best', **meta):
        job = self.store.enqueue(Video(tid, mid, 'alice', 'https://video.twimg.com/a.mp4', 'https://x.com/alice/status/' + tid, **meta), self.root / lib, quality)
        self.store.set_state(job, state)
        return job

    def test_ignore_failed_attachment_survives_rescan_and_keeps_siblings(self):
        failed = self.add(mid='3', state='failed')
        variant = self.add(mid='3', quality='small', state='failed')
        saved = self.add(mid='1', state='completed')
        sibling = self.add(mid='2', state='failed')
        self.store.ignore_failed_media(failed)
        self.assertFalse(self.store.is_ignored('1'))
        self.assertEqual([r['id'] for r in self.store.catalog.failed_downloads()], [sibling])
        self.assertEqual({m['id'] for m in self.store.catalog.page(filter='failed')['tasks'][0]['media']}, {saved, sibling})
        self.assertFalse(self.store.claim(variant, force=True))
        self.assertEqual(self.store.runnable_ids(force_id=failed), [])
        with self.assertRaises(ValueError):
            self.store.ignore_failed_media(saved)
        with self.assertRaises(ValueError):
            self.store.ignore_failed_media(failed)
        reopened = Store(self.root/'queue.db')
        self.addCleanup(reopened.close)
        video = Video('1', '3', 'alice', 'https://video.twimg.com/a.mp4', 'https://x.com/alice/status/1')
        self.assertIsNone(reopened.enqueue(video, self.root/'a', 'other'))
        self.assertIsNotNone(reopened.enqueue(video, self.root/'b', 'other'))
        self.assertEqual(reopened.runnable_ids(self.root/'a'), [sibling])
        reopened.ignore_failed_media(sibling)
        self.assertEqual(reopened.catalog.page(output=self.root/'a')['counts']['pending'], 0)
        self.assertEqual(reopened.catalog.page(output=self.root/'a')['counts']['completed'], 1)

    def test_tags_shared_across_libraries_and_scoped_partial_completion(self):
        self.add(state='completed'); self.add(mid='2'); self.add(lib='b')
        self.store.catalog.set_tags('1', ['#旅行', 'ＲｅＦ'])
        a = self.store.catalog.page(output=self.root / 'a', filter='completed')
        self.assertEqual(a['total'], 1)
        self.assertEqual(a['counts']['pending'], 1)
        self.assertEqual(len(a['tasks'][0]['media']), 2)
        self.assertEqual(set(a['tasks'][0]['tags']), {'旅行', 'ReF'})
        self.assertEqual(self.store.catalog.page(filter='completed')['total'], 0)
        self.assertEqual(self.store.catalog.page(output=self.root / 'b', filter='completed')['total'], 0)
        self.assertEqual(self.store.catalog.tags(self.root / 'b'), [{'name': 'ReF', 'count': 1}, {'name': '旅行', 'count': 1}])

    def test_query_tags_and_untagged_pagination_ignore(self):
        for tid in ('1', '2', '3'):
            self.add(tid=tid, tweet_text='beautiful beach')
        self.store.catalog.set_tags('1', ['Travel', '参考'])
        self.store.catalog.set_tags('2', ['travel'])
        page = self.store.catalog.page(query='beach #ＴＲＡＶＥＬ #参考')
        self.assertEqual([t['id'] for t in page['tasks']], ['1'])
        self.assertEqual(self.store.catalog.page(untagged=True)['tasks'][0]['id'], '3')
        page = self.store.catalog.page(limit=1, offset=1)
        self.assertEqual((page['total'], page['offset'], page['tasks'][0]['id']), (3, 1, '2'))
        self.store.ignore_tweets(['2'])
        self.assertEqual(self.store.catalog.page()['total'], 2)
        self.assertEqual(self.store.catalog.page(filter='ignored')['total'], 1)

    def test_rename_collision_delete_and_validation_are_atomic(self):
        self.add(); self.add(tid='2')
        self.store.catalog.set_tags('1', ['Foo', 'bar'])
        self.store.catalog.set_tags('2', ['foo'])
        self.store.catalog.rename_tag('#FOO', 'BAR')
        self.assertEqual(self.store.catalog.tags(), [{'name': 'bar', 'count': 2}])
        for invalid in ([''], ['a b'], ['💥'], ['a' * 33], [str(i) for i in range(21)]):
            with self.assertRaises(ValueError): self.store.catalog.set_tags('1', invalid)
        self.assertEqual(self.store.catalog.page(query='#bar')['total'], 2)
        self.store.catalog.delete_tag('ＢＡＲ')
        self.assertEqual(self.store.catalog.page(untagged=True)['total'], 2)

    def test_author_metadata_enrichment_and_public_whitelist(self):
        media = media_from_message((3, 'https://video.twimg.com/a.mp4', {'type': 'video', 'tweet_id': '1', 'author': {'id': 42, 'name': 'alice', 'nick': 'Alice 姓', 'profile_image': 'https://pbs.twimg.com/profile_images/42/a.jpg'}}))
        job = self.store.enqueue(media, self.root / 'a', 'best')
        task = self.store.catalog.page()['tasks'][0]
        self.assertEqual(task['display_name'], 'Alice 姓')
        self.assertTrue(task['avatar_available'])
        self.assertNotIn('avatar_url', repr(task))
        self.assertNotIn('https://', repr(task))
        self.assertEqual(self.store.catalog.author('1')['author_id'], '42')
        self.store.update_metadata(job, Video('1', '1', 'alice', '', '', display_name='New name'))
        self.assertEqual(self.store.catalog.page()['tasks'][0]['display_name'], 'New name')
        self.assertTrue(self.store.catalog.author('1')['avatar_url'])

    def test_library_counts_unique_media_and_backfill_restart(self):
        self.add(state='completed'); self.add(state='completed', quality='720p')
        self.add(mid='2'); self.add(tid='2', lib='b', state='completed')
        self.assertEqual(self.store.catalog.library_counts(self.root / 'a'), {'message_count': 1, 'media_count': 1})
        self.store.catalog.set_tags('1', ['save'])
        with self.store.lock, self.store.db:
            self.store.db.execute('DELETE FROM catalog_messages')
        from local_video.catalog import Catalog
        self.store.catalog = Catalog(self.store.db, self.store.lock)
        self.assertEqual(self.store.catalog.page()['total'], 2)
        self.assertEqual(self.store.catalog.page(query='#save')['total'], 1)
        self.assertEqual(len(self.store.list()), 4)

    def test_scoped_search_never_matches_other_library_sibling(self):
        self.add(tweet_text='local words')
        self.add(lib='b', tweet_text='secret elsewhere', state='completed')
        self.assertEqual(self.store.catalog.page(query='secret', output=self.root / 'a')['total'], 0)
        self.assertEqual(self.store.catalog.page(output=self.root / 'a', filter='completed')['total'], 0)
        self.assertEqual(self.store.catalog.library_counts(self.root / 'a'), {'message_count': 0, 'media_count': 0})

    def test_tag_transaction_rollback_and_bounded_filter_input(self):
        self.add()
        self.store.catalog.set_tags('1', ['original'])
        with self.store.db:
            self.store.db.execute("CREATE TRIGGER fail_tag BEFORE INSERT ON catalog_message_tags WHEN NEW.tag='bad' BEGIN SELECT RAISE(ABORT,'fixture'); END")
        import sqlite3
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.catalog.set_tags('1', ['new', 'bad'])
        self.assertEqual(self.store.catalog.page()['tasks'][0]['tags'], ['original'])
        with self.assertRaises(ValueError):
            self.store.catalog.page(tags=[str(i) for i in range(21)])

    def test_backfill_more_than_batch_preserves_jobs_and_restart_tags(self):
        # Simulate legacy jobs arriving without the new projection hooks.
        self.add()
        with self.store.db:
            self.store.db.executemany('''INSERT INTO jobs(tweet_id,media_id,author,url,source,output,quality,state,local_path)
                VALUES(?,'1','legacy','https://video.twimg.com/a.mp4','fixture',?,'best','completed','preserve-path')''',
                [(str(i), str(self.root / 'old')) for i in range(100, 1101)])
        from local_video.catalog import Catalog
        self.store.catalog = Catalog(self.store.db, self.store.lock)
        self.store.catalog.set_tags('100', ['Persist'])
        self.store.catalog = Catalog(self.store.db, self.store.lock)
        self.assertEqual(self.store.catalog.page()['total'], 1002)
        self.assertEqual(self.store.catalog.page(query='#persist')['tasks'][0]['id'], '100')
        self.assertEqual(self.store.catalog.library_counts(self.root / 'old'), {'message_count': 1001, 'media_count': 1001})
        self.assertEqual(self.store.tweet_rows('100')[0]['local_path'], 'preserve-path')

    def test_untrusted_avatar_is_discarded_without_changing_media_path(self):
        media = media_from_message((3, 'https://video.twimg.com/a.mp4', {'type': 'video', 'tweet_id': '1', 'user': {'id': 4, 'name': 'alice', 'nick': 'Display', 'profile_image': 'https://evil.example/avatar.jpg'}}))
        self.assertEqual(media.avatar_url, '')
        self.assertEqual(media.relative_path, 'alice/1/1_1.mp4')

    def test_page_query_count_is_constant_for_one_and_fifty_messages(self):
        for i in range(50):
            self.add(tid=str(i + 1), author_id='42', display_name='Alice')
            self.store.catalog.set_tags(str(i + 1), ['test'])
        counts = []
        for limit in (1, 50):
            statements = []
            self.store.db.set_trace_callback(statements.append)
            try:
                result = self.store.catalog.page(limit=limit)
            finally:
                self.store.db.set_trace_callback(None)
            self.assertEqual(len(result['tasks']), limit)
            self.assertTrue(all(t['tags'] == ['test'] and t['display_name'] == 'Alice' for t in result['tasks']))
            counts.append(len(statements))
        self.assertEqual(counts[0], counts[1])
        self.assertLessEqual(counts[1], 5)

    def test_legacy_backup_precedes_schema_changes_and_is_not_replaced(self):
        from contextlib import closing
        import sqlite3
        path = self.root / 'legacy.db'
        with closing(sqlite3.connect(path)) as db, db:
            db.execute('''CREATE TABLE jobs (
                id INTEGER PRIMARY KEY,tweet_id TEXT,media_id TEXT,author TEXT,url TEXT,source TEXT,
                width INTEGER,height INTEGER,output TEXT,quality TEXT,state TEXT,error TEXT DEFAULT '',
                bytes INTEGER DEFAULT 0,sha256 TEXT DEFAULT '',updated REAL,
                UNIQUE(tweet_id,media_id,output,quality))''')
            db.execute("INSERT INTO jobs(tweet_id,media_id,author,url,source,output,quality,state) VALUES('1','1','a','url','source','old/path','best','completed')")
        store = Store(path)
        store.close()
        backup = path.with_name(path.name + '.pre-catalog-v1.bak')
        self.assertTrue(backup.is_file())
        before = backup.read_bytes()
        with closing(sqlite3.connect(backup)) as db:
            self.assertEqual(db.execute('SELECT output FROM jobs').fetchone()[0], 'old/path')
            self.assertNotIn('verification', [r[1] for r in db.execute('PRAGMA table_info(jobs)')])
            self.assertFalse(db.execute("SELECT 1 FROM sqlite_master WHERE name='catalog_migrations'").fetchone())
        store = Store(path)
        store.close()
        self.assertEqual(before, backup.read_bytes())
        self.assertFalse((self.root / 'queue.db.pre-catalog-v1.bak').exists())

    def test_deferred_catalog_only_backfills_when_ensured_once(self):
        self.add()
        with self.store.db:
            self.store.db.execute('DELETE FROM catalog_messages')
        path = self.root / 'queue.db'
        other = Store(path, defer_catalog=True)
        self.addCleanup(other.close)
        self.assertIsNone(other.db.execute('SELECT 1 FROM catalog_messages').fetchone())
        other.catalog.ensure_ready()
        self.assertEqual(other.catalog.page()['total'], 1)
        statements = []
        other.db.set_trace_callback(statements.append)
        try:
            other.catalog.ensure_ready()
        finally:
            other.db.set_trace_callback(None)
        self.assertEqual(statements, [])

    def test_deferred_migration_failure_retries_from_last_committed_batch(self):
        import sqlite3
        from local_video.catalog import Catalog
        self.add()
        with self.store.db:
            self.store.db.executemany('''INSERT INTO jobs(tweet_id,media_id,author,url,source,output,quality)
                VALUES(?,'1','legacy','url','source','untouched/path','best')''',
                [(str(i),) for i in range(100, 1101)])
            self.store.db.execute("CREATE TRIGGER fail_migration BEFORE INSERT ON catalog_messages WHEN NEW.message_id='700' BEGIN SELECT RAISE(ABORT,'fixture'); END")
        catalog = Catalog(self.store.db, self.store.lock, defer=True)
        with self.assertRaises(sqlite3.IntegrityError):
            catalog.ensure_ready()
        self.assertEqual(self.store.db.execute("SELECT cursor FROM catalog_migrations WHERE name='jobs-v1'").fetchone()[0], 500)
        with self.store.db:
            self.store.db.execute('DROP TRIGGER fail_migration')
        catalog.ensure_ready()
        self.assertEqual(self.store.db.execute('SELECT COUNT(*) FROM catalog_messages').fetchone()[0], 1002)
        self.assertEqual(catalog.library_counts('untouched/path'), {'message_count': 0, 'media_count': 0})

    def test_failed_backup_publishes_no_partial_file_and_closes_database(self):
        from contextlib import closing
        import sqlite3
        from unittest.mock import patch
        path = self.root / 'backup-failure.db'
        with closing(sqlite3.connect(path)) as db, db:
            db.execute('CREATE TABLE jobs(id INTEGER PRIMARY KEY)')
            db.execute('INSERT INTO jobs VALUES(1)')
        with patch('local_video.store.os.link', side_effect=OSError('fixture backup failure')):
            with self.assertRaisesRegex(OSError, 'fixture backup failure'):
                Store(path)
        self.assertFalse(list(self.root.glob(path.name + '.pre-catalog-v1.bak*')))
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual([r[1] for r in db.execute('PRAGMA table_info(jobs)')], ['id'])
        # Windows will reject this move if a failed Store retained an open handle.
        path.rename(path.with_suffix('.closed'))
