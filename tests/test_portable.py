# SPDX-License-Identifier: LicenseRef-MITNC-1.0
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from local_video.desktop_service import DesktopService


class PortableTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.file = root/'export.json'
        self.app = DesktopService(root/'data',root/'home')
        self.addCleanup(self.app._close)
        self.app._native.choose_metadata = lambda save: self.file
        self.lib = self.app._libraries.get()['id']
        self.db = self.app._store.db
        self.key = self.app._video_ratings._key('local',self.lib,1)
        with self.db as db:
            for i in range(1,101):
                kind = 'comic' if i == 3 else 'video'
                db.execute("""INSERT INTO local_entries(id,kind,digest,title,extension,bytes,added,pages)
                    VALUES(?,?,?,'private-title','mp4',1,0,?)""",(i,kind,f'{i:064x}','[{"id":"a"},{"id":"b"}]'))
                db.execute("INSERT INTO local_memberships VALUES (?,?)",(self.lib,i))
                db.execute("INSERT INTO local_tags VALUES (?,'tag','Tag')",(i,))
            db.execute("INSERT INTO video_ratings VALUES (?,4)",(self.key,))
            db.execute("UPDATE local_entries SET page=1,read_at=123 WHERE id=3")
            db.execute("INSERT INTO local_groups VALUES(1,?,'Group',2,'private-body')",(self.lib,))
            self.app._groups.save_members(self.lib,1,[2,1])
            db.execute("INSERT INTO local_memberships VALUES ('other',99)")
            for path in ('private-path','duplicate-path'):
                db.execute("""INSERT INTO local_locations(entry,path,path_key,root,directory,managed,owner,sig)
                              VALUES(1,?,?,'',0,0,?,'[]')""",(path,path,self.lib))

    def run_command(self, action, **options):
        result = self.app.call('metadata_'+action,dict(library_id=self.lib,**options))
        self.assertTrue(result['ok'],result.get('error'))
        return result['data']

    def test_roundtrip(self):
        self.assertEqual(100,self.run_command('export')['count'])
        raw = self.file.read_text('utf8')
        for text in ('private-', 'duplicate-', 'page', 'other', self.lib):
            self.assertNotIn(text,raw)
        self.file.unlink()
        self.run_command('export',progress=True)
        with self.db as db:
            for table in ('video_ratings','local_tags','local_groups','local_group_items'):
                db.execute('DELETE FROM '+table)
            db.execute("UPDATE local_locations SET path='new-'||path,path_key='new-'||path_key")
            db.execute("UPDATE local_entries SET page=0,read_at=NULL")
            db.execute("UPDATE local_entries SET digest='different' WHERE id=100")
        before = db.total_changes
        plan = self.run_command('preview',progress=True)
        self.assertEqual((99,1,1,1),(plan['matched'],plan['missing'],plan['conflicts'],plan['groups']))
        self.assertEqual(before,db.total_changes)
        self.run_command('apply',token=plan['token'])
        self.assertEqual(98,db.execute('SELECT COUNT(*) FROM local_tags').fetchone()[0])
        self.assertEqual(4,db.execute('SELECT score FROM video_ratings').fetchone()[0])
        self.assertEqual(1,db.execute('SELECT page FROM local_entries WHERE id=3').fetchone()[0])
        self.assertEqual([2,1],[r[0] for r in db.execute('SELECT entry FROM local_group_items ORDER BY position')])
        self.assertFalse(self.app.call('metadata_apply',dict(library_id=self.lib,token=plan['token']))['ok'])
        self.assertEqual(0,self.run_command('preview',progress=True)['changes'])

    def test_rollback(self):
        self.run_command('export')
        with self.db as db:
            for table in ('local_tags','local_groups','local_group_items','video_ratings'):
                db.execute('DELETE FROM '+table)
            db.execute("""CREATE TEMP TRIGGER stop_restore BEFORE INSERT ON local_groups
                          BEGIN SELECT RAISE(ABORT,'interrupted'); END""")
        plan = self.run_command('preview')
        self.assertFalse(self.app.call('metadata_apply',dict(library_id=self.lib,token=plan['token']))['ok'])
        for table in ('local_tags','local_groups','local_group_items','video_ratings'):
            self.assertEqual(0,db.execute('SELECT COUNT(*) FROM '+table).fetchone()[0])

    def test_stale_and_invalid(self):
        self.run_command('export')
        self.assertFalse(self.app.call('metadata_export',dict(library_id=self.lib))['ok'])
        with self.db as db:
            db.execute('DELETE FROM video_ratings')
        plan = self.run_command('preview')
        with db:
            db.execute('INSERT INTO video_ratings VALUES (?,2)',(self.key,))
        self.assertFalse(self.app.call('metadata_apply',dict(library_id=self.lib,token=plan['token']))['ok'])
        self.assertEqual(2,db.execute('SELECT score FROM video_ratings').fetchone()[0])
        bad = json.loads(self.file.read_text('utf8'))
        bad['items'][0]['score'] = 0
        self.file.write_text(json.dumps(bad),'utf8')
        self.assertFalse(self.app.call('metadata_preview',dict(library_id=self.lib))['ok'])
