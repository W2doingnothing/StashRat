from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch

from local_video.services import windows_integration as windows


class TrayRestartTests(unittest.TestCase):
    def test_installer_login_entry_matches_only_this_program(self):
        registry = MagicMock(REG_SZ=1)
        with patch.dict('sys.modules', {'winreg': registry}), \
                patch.object(windows, 'startup_arguments', return_value=['StashRat.exe']):
            lookup = registry.QueryValueEx
            for command in ('"StashRat.exe" --windows-login', 'StashRat.exe --windows-login'):
                lookup.return_value = (command, 1)
                self.assertTrue(windows.installed_startup_enabled())
            lookup.return_value = ('other/StashRat.exe --windows-login', 1)
            self.assertFalse(windows.installed_startup_enabled())
            lookup.side_effect = FileNotFoundError()
            self.assertFalse(windows.installed_startup_enabled())

    def test_restart_uses_exit_and_waits_for_graceful_close(self):
        native = Mock()
        window = SimpleNamespace(native=native)
        service = SimpleNamespace(_settings={'close_to_tray': True}, _close=Mock(side_effect=[False, True]))
        tray = windows.DesktopTray(window, service, lambda: 'app.ico')
        timer = MagicMock()
        forms = SimpleNamespace(Timer=Mock(return_value=timer))
        with patch.dict('sys.modules', {'System.Windows.Forms': forms}):
            tray.restart()
            tray.restart()
        native.Close.assert_called_once_with()
        self.assertFalse(tray.restart_after_close)
        self.assertFalse(tray.closing())
        self.assertFalse(tray.restart_after_close)
        self.assertTrue(tray.closing())
        self.assertTrue(tray.restart_after_close)
        timer.Stop.assert_called_once_with()

    def test_plain_exit_does_not_request_restart(self):
        tray = windows.DesktopTray(SimpleNamespace(native=Mock()),
            SimpleNamespace(_settings={'close_to_tray': False}, _close=Mock(return_value=True)),
            lambda: 'app.ico')
        with patch.dict('sys.modules', {'System.Windows.Forms': SimpleNamespace(Timer=MagicMock())}):
            tray.exit()
            tray.restart()
        self.assertTrue(tray.closing())
        self.assertFalse(tray.restart_after_close)

    def test_packaged_app_restarts_as_an_independent_process(self):
        with patch.object(windows, 'startup_arguments', return_value=['StashRat.exe']), \
                patch.object(windows.sys, 'frozen', True, create=True), \
                patch.object(windows.subprocess, 'Popen') as launch:
            windows.launch_replacement(Path.cwd())
        args, options = launch.call_args
        self.assertEqual(args[0], ['StashRat.exe', '--show-main-window'])
        self.assertEqual(options['cwd'], Path.cwd())
        self.assertEqual(options['env']['PYINSTALLER_RESET_ENVIRONMENT'], '1')

    def test_taskbar_command_uses_the_same_launcher_and_explicit_restart(self):
        task = SimpleNamespace()
        menu = Mock()
        menu.JumpItems.Count = 1
        shell = SimpleNamespace(JumpList=Mock(return_value=menu), JumpTask=Mock(return_value=task))
        form = Mock()
        form.Invoke.side_effect = lambda callback: callback()
        with patch.dict('sys.modules', {'clr': Mock(), 'System': SimpleNamespace(Action=lambda fn: fn),
                                        'System.Windows.Shell': shell}), \
                patch.object(windows, 'startup_arguments', return_value=['pythonw.exe', 'E:/a b/launch_local_video.py']):
            self.assertTrue(windows.configure_taskbar_restart(SimpleNamespace(native=form), Path.cwd(), 'app.ico'))
        self.assertEqual(task.ApplicationPath, 'pythonw.exe')
        self.assertEqual(task.Arguments, '"E:/a b/launch_local_video.py" --restart')
        menu.JumpItems.Add.assert_called_once_with(task)
        menu.Apply.assert_called_once_with()

    def test_restart_routes_to_same_profile_but_separate_event(self):
        from local_video.services.window_activation import _window_property, _event_name
        profile = Path.cwd() / 'isolated-test'
        self.assertEqual(_event_name(profile), 'Local\\' + _window_property(profile))
        self.assertNotEqual(_event_name(profile), _event_name(profile, restart=True))
        self.assertNotEqual(_event_name(profile, restart=True), _event_name(profile.parent, restart=True))
