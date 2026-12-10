from contextlib import ExitStack
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch
from urllib.parse import urlsplit

from local_video.desktop import main, start_saved_lan_if_enabled, should_start_in_tray
from local_video.desktop_service import DesktopService
from local_video.runner import InstanceAlreadyRunning
from local_video.services import windows_integration as windows


class WindowsLoginTests(unittest.TestCase):
    def test_registration_is_distinct_from_manual_and_replacement(self):
        with patch.object(windows, "startup_arguments", return_value=["E:/a b/StashRat.exe"]):
            self.assertEqual(windows.startup_command(), '"E:/a b/StashRat.exe" --windows-login')

    def test_only_login_or_explicit_tray_preference_starts_hidden(self):
        self.assertFalse(should_start_in_tray(True, False, False))
        self.assertTrue(should_start_in_tray(True, True, False))
        self.assertTrue(should_start_in_tray(True, False, True))
        self.assertFalse(should_start_in_tray(True, True, True, restart_request=True))
        self.assertFalse(should_start_in_tray(True, True, True, show_main_window=True))
        self.assertFalse(should_start_in_tray(False, True, True))

    def test_existing_login_launch_does_not_raise_window(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict("sys.modules", {"webview": Mock()}), \
                patch("local_video.desktop.os", SimpleNamespace(name="nt", environ=os.environ)), \
                patch("local_video.desktop.InstanceLock", side_effect=InstanceAlreadyRunning) as lock, \
                patch("local_video.desktop.activate_existing_window") as activate:
            self.assertEqual(main(tmp, windows_login=True), 0)
            activate.assert_not_called()
            self.assertEqual(main(tmp), 0)
            activate.assert_called_once_with(Path(tmp), restart=False)
            self.assertEqual(lock.call_count, 2)

    def test_registry_upgrade_changes_only_existing_matching_legacy_registration(self):
        registry = MagicMock(KEY_QUERY_VALUE=1, KEY_SET_VALUE=2, REG_SZ=1)
        with patch.dict("sys.modules", {"winreg": registry}), \
                patch.object(windows, "startup_arguments", return_value=["E:/a b/StashRat.exe"]):
            key = registry.OpenKey.return_value.__enter__.return_value
            registry.QueryValueEx.side_effect = FileNotFoundError
            windows.refresh_startup_command()
            registry.SetValueEx.assert_not_called()
            registry.QueryValueEx.side_effect = None
            registry.QueryValueEx.return_value = ('"D:/different/StashRat.exe"', registry.REG_SZ)
            windows.refresh_startup_command()
            registry.SetValueEx.assert_not_called()
            registry.QueryValueEx.return_value = ('"E:/a b/StashRat.exe"', registry.REG_SZ)
            windows.refresh_startup_command()
            registry.SetValueEx.assert_called_once_with(key, "StashRat", 0, registry.REG_SZ, windows.startup_command())


class SavedLanStartupTests(unittest.TestCase):
    def test_switch_defaults_off_rejects_non_boolean_and_uses_only_saved_profile(self):
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as services:
            root = Path(tmp).resolve()
            paths = [root/'original',root/'moved',root/'another']
            for path in paths:
                path.mkdir()
            def service():
                s = DesktopService(root/'data', root)
                s._libraries.items = [dict(id='fixture',name='Fixture',path=str(paths[0])),
                                      dict(id='other',name='Other',path=str(paths[2]))]
                s._lan_share.addresses = lambda: ['127.0.0.1']
                services.callback(s._close)
                return s
            def status(s):
                return s.call('lan_share_status', {})['data']
            s = service()
            self.assertFalse(s._settings['lan_share_on_start'])
            self.assertFalse(s.call('settings', {'lan_share_on_start':'true'})['ok'])
            self.assertTrue(s.call('settings', {'lan_share_on_start':True})['ok'])
            self.assertFalse(start_saved_lan_if_enabled(s), 'opt-in without saved profile skips startup')
            self.assertFalse(status(s)['running'])
            synthetic = s.call('lan_share_start', dict(address='127.0.0.1',port=0,library_ids=['fixture'],
                                                       password='synthetic-startup-password'))
            self.assertTrue(synthetic['ok'], synthetic)
            expected = dict(address='127.0.0.1',port=urlsplit(synthetic['data']['url']).port,library_ids=['fixture'])
            profile = root/'data'/'lan-share-password.json'
            saved_verifier = profile.read_bytes()
            s._close()

            s = service()
            self.assertTrue(s._settings['lan_share_on_start'])
            self.assertTrue(start_saved_lan_if_enabled(s))
            self.assertEqual(status(s)['saved_config'], expected)
            self.assertEqual(status(s)['url'], f"http://127.0.0.1:{expected['port']}/")
            self.assertEqual(status(s)['library_ids'], ['fixture'])
            self.assertEqual(profile.read_bytes(), saved_verifier, 'autostart never rewrites the saved verifier')
            s.call('lan_share_stop', {})
            s._lan_share.addresses = lambda: ['127.0.0.2']
            self.assertFalse(start_saved_lan_if_enabled(s))
            s._lan_share.addresses = lambda: ['127.0.0.1']
            s._libraries.items[0]['path'] = str(paths[1])
            self.assertFalse(start_saved_lan_if_enabled(s))
            self.assertFalse(status(s)['running'])

    def test_disabling_does_not_touch_saved_profile(self):
        for value in (None, False, 'true', 1):
            start = Mock()
            service = SimpleNamespace(_settings={'lan_share_on_start':value},
                                      _lan_share=SimpleNamespace(quick_start=start))
            self.assertFalse(start_saved_lan_if_enabled(service))
            start.assert_not_called()
