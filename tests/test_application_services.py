import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from local_video.services.settings import SettingsService
from local_video.services.runtime import WorkerRuntime
from local_video.services.downloads import DownloadService
from local_video.discovery import Video
from local_video.runner import Runner
from local_video.store import Store


class ApplicationServiceTests(unittest.TestCase):
    def test_app_icon_defaults_validates_and_survives_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / 'settings.json'
            vault = Mock()
            vault.load.return_value = {}
            path.write_text('{"theme":"dark"}', encoding='utf8')
            settings = SettingsService(path, root, vault)
            self.assertEqual(settings.public()['app_icon'], 'gray-pixel')
            for icon in ('gray-illustration', 'black-white-pixel', 'black-white-illustration', 'gray-pixel'):
                saved = settings.save({'app_icon': icon})
                self.assertEqual(saved['app_icon'], icon)
                self.assertEqual(SettingsService(path, root, vault).public()['app_icon'], icon)
            with self.assertRaises(ValueError):
                settings.save({'app_icon': '../external'})
            self.assertEqual(settings.public()['app_icon'], 'gray-pixel')
            path.write_text('{"app_icon":["unknown"]}', encoding='utf8')
            self.assertEqual(SettingsService(path, root, vault).public()['app_icon'], 'gray-pixel')

    def test_updates_publish_snapshots_without_mutating_existing_readers(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault=Mock();vault.load.return_value={}
            settings=SettingsService(Path(tmp)/'settings.json',Path(tmp),vault)
            previous_values=settings.values
            previous_credentials=settings.credentials
            settings.save({'theme':'dark'})
            settings.update_credentials({'auth_token':'synthetic-secret'})
            self.assertEqual(previous_values['theme'],'light')
            self.assertEqual(previous_credentials,{})
            self.assertEqual(settings.values['theme'],'dark')
            self.assertEqual(settings.credentials['auth_token'],'synthetic-secret')

    def test_settings_are_headless_and_credentials_never_enter_public_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            vault=Mock();vault.load.return_value={}
            settings=SettingsService(root/'settings.json',root,vault)
            settings.update_credentials({'auth_token':'synthetic-secret','proxy':''})
            settings.save({'theme':'dark','confirm_removal':False})
            self.assertEqual(settings.public()['theme'],'dark')
            self.assertFalse(settings.public()['confirm_removal'])
            self.assertNotIn('synthetic-secret',json.dumps(settings.public()))
            self.assertNotIn('auth_token',(root/'settings.json').read_text())
            vault.save.assert_called_once_with({'auth_token':'synthetic-secret','proxy':''})
            with self.assertRaises(ValueError):settings.save({'connections':True})
            with self.assertRaises(ValueError):settings.update_credentials({'unexpected':'value'})

    def test_failed_vault_read_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault=Mock();vault.load.side_effect=OSError('synthetic-secret')
            settings=SettingsService(Path(tmp)/'settings.json',Path(tmp),vault)
            self.assertTrue(settings.credential_error)
            self.assertNotIn('synthetic-secret',settings.credential_error)
            self.assertEqual(settings.credentials,{})
            vault.save.assert_not_called()

    def test_x_accounts_migrate_protected_credentials_and_survive_switch_and_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'settings.json'
            path.write_text('{"username": "original"}', encoding='utf8')
            vault = Mock()
            vault.load.return_value = {'auth_token': 'original-cookie', 'ct0': 'original-csrf'}
            vault.save.side_effect = lambda data: setattr(vault.load, 'return_value', data)
            settings = SettingsService(path, path.parent, vault)
            settings.save_x_account({'username': 'second', 'auth_token': 'second-cookie', 'ct0': 'second-csrf'})
            profiles = settings.x_accounts()
            second = profiles['accounts'][1]['id']
            self.assertEqual(profiles['active'], 'legacy')
            self.assertEqual(settings.x_snapshot(second)[2]['auth_token'], 'second-cookie')
            settings.select_x_account(second)
            settings = SettingsService(path, path.parent, vault)
            self.assertEqual(settings.public()['username'], 'second')
            self.assertEqual(settings.x_snapshot('legacy')[2]['auth_token'], 'original-cookie')
            self.assertNotIn('cookie', json.dumps(settings.x_accounts()))
            self.assertNotIn('second-cookie', path.read_text(encoding='utf8'))
            self.assertNotIn('original-cookie', settings.redact('original-cookie'))
            with self.assertRaises(ValueError):
                settings.save_x_account({'username': '@SECOND', 'auth_token': 'duplicate'})

    def test_download_worker_keeps_original_runner_and_settings_snapshot(self):
        captured=[]
        class Thread:
            def __init__(self,target,**kw):captured.append(target)
            def start(self):pass
            def is_alive(self):return False
        runtime=WorkerRuntime(thread_factory=Thread)
        store=Mock();settings=Mock();libraries=Mock()
        settings.values={'username':'fixture','quality':'best'}
        settings.credentials={'auth_token':'synthetic-token','proxy':''}
        settings.x_snapshot.side_effect=lambda identifier: ('legacy', {}, dict(settings.credentials), settings.values['username'])
        libraries.manager.get.return_value={'id':'a','path':'F:\\Synthetic'}
        libraries.errors={}
        first=Mock();factory=Mock(return_value=first)
        service=DownloadService(store,settings,libraries,runtime,runner_factory=factory)
        service.start({'mode':'continue','library_id':'a'})
        settings.values['quality']='480p';settings.credentials['auth_token']='new-token'
        runtime.runner=Mock()
        captured[0]()
        first.run.assert_called_once()
        runtime.runner.run.assert_not_called()
        self.assertEqual(factory.call_args.args[1]['quality'],'best')
        self.assertEqual(factory.call_args.args[2]['auth_token'],'synthetic-token')

    def test_x_scan_dedup_and_retry_use_the_originating_account(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = Store(root / 'queue.sqlite3')
            try:
                accounts = {'one': {'auth_token':'one-secret'}, 'two': {'auth_token':'two-secret'}}
                settings = {'output':str(root), 'quality':'best', '_x_accounts':accounts}
                source = 'https://x.com/alternate/status/123'
                video = Video('123', '1', 'fixture', 'https://video.twimg.com/sample.mp4', source)
                runner = Runner(store, {**settings, '_x_account_id':'two'}, accounts['two'], lambda event: None)
                with patch('local_video.runner.discover', return_value=[video]) as discover:
                    runner.run(source, scan_only=True)
                    self.assertEqual(discover.call_args.args[1]['auth_token'], 'two-secret')
                [job] = store.list()
                retry = Runner(store, {**settings, '_x_account_id':'one'}, accounts['one'], lambda event: None)
                self.assertEqual(job['x_account_id'], 'two')
                self.assertEqual(retry._credentials_for(job)['auth_token'], 'two-secret')
                identifier = store.enqueue(video, root, 'best', x_account_id='one')
                self.assertEqual(identifier, job['id'])
                self.assertEqual(len(store.list()), 1)
                self.assertEqual(store.list()[0]['x_account_id'], 'two')
            finally:
                store.close()


if __name__=='__main__':unittest.main()
