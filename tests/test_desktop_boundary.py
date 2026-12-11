from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from local_video.desktop import bind_bridge,allowed_navigation,open_random_player,successful_completion
from local_video.services.random_window import RandomFeedBridge
from local_video.services.window_size import DEFAULT_SIZE, bind_window_size, read_window_size, bind_window_geometry, read_window_geometry


class DesktopBoundaryTests(unittest.TestCase):
    def test_window_keeps_last_normal_size_and_fits_smaller_screen(self):
        class ResizeEvent:
            def __iadd__(self, callback):
                self.finished = callback
                return self

        def size(width, height):
            return SimpleNamespace(Width=width, Height=height)

        form = SimpleNamespace(ResizeEnd=ResizeEvent(), WindowState='normal', Width=1010, Height=710)
        forms = SimpleNamespace(
            FormWindowState=SimpleNamespace(Normal='normal'),
            Screen=SimpleNamespace(FromControl=lambda form: SimpleNamespace(WorkingArea=size(1100, 760))),
        )
        with TemporaryDirectory() as folder, patch.dict('sys.modules', {
            'System.Drawing': SimpleNamespace(Size=size), 'System.Windows.Forms': forms,
        }):
            path = Path(folder) / 'window-size.json'
            self.assertEqual(read_window_size(path), DEFAULT_SIZE)
            window = SimpleNamespace(native=form)
            bind_window_size(window, path, (1400, 850))
            self.assertEqual((form.Size.Width, form.Size.Height), (1100, 760))
            form.ResizeEnd.finished(form, None)
            self.assertEqual(read_window_size(path), (1010, 710))
            form.WindowState, form.Width, form.Height = 'maximized', 1100, 760
            form.ResizeEnd.finished(form, None)
            self.assertEqual(read_window_size(path), (1010, 710))

    def test_random_geometry_restores_secondary_monitor_and_ignores_maximized_size(self):
        class Event:
            def __iadd__(self, callback):
                self.fire = callback
                return self

        def rect(x, y, w, h):
            return SimpleNamespace(X=x, Y=y, Width=w, Height=h)

        primary = SimpleNamespace(WorkingArea=rect(0, 0, 1280, 720))
        secondary = SimpleNamespace(WorkingArea=rect(-1600, -200, 1600, 880))
        forms = SimpleNamespace(FormWindowState=SimpleNamespace(Normal='normal'),
            FormStartPosition=SimpleNamespace(Manual='manual'), Screen=SimpleNamespace(
                PrimaryScreen=primary, AllScreens=[primary, secondary], FromControl=lambda _:primary))
        drawing = SimpleNamespace(Rectangle=rect, Size=lambda w,h:rect(0,0,w,h))
        with TemporaryDirectory() as folder, patch.dict('sys.modules', {
            'System.Drawing': drawing, 'System.Windows.Forms': forms,
        }):
            path = Path(folder) / 'random-window.json'
            form = SimpleNamespace(ResizeEnd=Event(), FormClosing=Event(), WindowState='normal')
            path.write_text('[-1200,-140,850,690]', encoding='utf8')
            bind_window_geometry(SimpleNamespace(native=form), path, read_window_geometry(path), (900,760), (520,420))
            self.assertEqual((form.Bounds.X,form.Bounds.Y,form.Bounds.Width,form.Bounds.Height), (-1200,-140,850,690))
            form.Bounds=rect(-1050,-100,800,620)
            form.ResizeEnd.fire(form,None)
            self.assertEqual(read_window_geometry(path), (-1050,-100,800,620))
            form.WindowState='maximized'
            form.Bounds=rect(-1600,-200,1600,880)
            form.RestoreBounds=rect(-1040,-99,800,620)
            form.FormClosing.fire(form,None)
            self.assertEqual(read_window_geometry(path),(-1040,-99,800,620))
            forms.Screen.AllScreens=[primary]
            form.WindowState='normal'
            bind_window_geometry(SimpleNamespace(native=form), path, read_window_geometry(path), (900,760), (520,420))
            self.assertEqual((form.Bounds.X,form.Bounds.Y,form.Bounds.Width,form.Bounds.Height),(240,50,800,620))
            path.write_text('[true,0,600,500]',encoding='utf8')
            self.assertIsNone(read_window_geometry(path))

    def test_hidden_random_window_never_reads_or_binds_geometry(self):
        class Event:
            def __iadd__(self, callback):
                return self
        window = SimpleNamespace(native=SimpleNamespace(Invoke=lambda callback:callback()),
                                 events=SimpleNamespace(closed=Event()))
        webview = SimpleNamespace(create_window=Mock(return_value=window))
        service = SimpleNamespace(
            _window=SimpleNamespace(real_url='http://127.0.0.1:12345/index.html?desktop=1'),
            _settings={'theme':'light','accent':'#397863','app_icon':'gray-pixel','privacy_mode':False},
            _playback=Mock(), _settings_service=Mock(),
        )
        with patch.dict('sys.modules', {'System':SimpleNamespace(Action=lambda callback:callback)}), \
             patch('local_video.desktop.RandomFeedBridge'), patch('local_video.desktop.bind_bridge'), \
             patch('local_video.desktop.install_navigation_guard'), patch('local_video.desktop.apply_window_icon'), \
             patch('local_video.desktop.read_window_geometry') as read, \
             patch('local_video.desktop.bind_window_geometry') as bind:
            open_random_player(webview,service,Mock(),hidden=True)
        read.assert_not_called()
        bind.assert_not_called()
        self.assertTrue(webview.create_window.call_args.kwargs['hidden'])

    def test_cancelled_navigation_keeps_existing_bridge_callbacks(self):
        original=Mock();completed=successful_completion(original)
        completed('sender',SimpleNamespace(IsSuccess=False));original.assert_not_called()
        args=SimpleNamespace(IsSuccess=True);completed('sender',args)
        original.assert_called_once_with('sender',args)

    def test_only_explicit_call_is_exposed_not_private_service_object(self):
        fake=SimpleNamespace(_js_api=None,_functions={})
        def expose(fn):fake._functions[fn.__name__]=fn
        fake.expose=expose
        vault=Mock();service=SimpleNamespace(_vault=vault,call=lambda:None)
        # Real service method has the public name used by the dispatcher.
        service.call.__name__='call'
        bind_bridge(fake,service)
        self.assertIsNone(fake._js_api)
        self.assertEqual(set(fake._functions),{'call'})
        from webview.util import js_bridge_call
        js_bridge_call(fake,'_vault.load',[],'synthetic')
        vault.load.assert_not_called()

    def test_navigation_restricted_to_exact_local_app_origin_and_document(self):
        origin='http://127.0.0.1:23456/index.html?desktop=1'
        self.assertTrue(allowed_navigation(origin+'#section',origin))
        for target in ('https://evil.test/index.html','http://127.0.0.1:23457/index.html','file:///C:/private.txt','http://127.0.0.1:23456/other.html','javascript:alert(1)'):
            self.assertFalse(allowed_navigation(target,origin))

    def test_random_player_only_releases_its_own_ticket_and_blocks_main_bridge(self):
        url = 'http://127.0.0.1:23456/index.html?desktop=1&view=random-feed'
        window = Mock()
        window.get_current_url.return_value = url
        feed, playback = Mock(), Mock()
        feed.step.return_value = {'revision': 'item'}
        feed.play.return_value = {'token': 'a'*64}
        bridge = RandomFeedBridge(feed, playback, window, url, True, allowed_navigation)
        self.assertFalse(bridge.call('snapshot')['ok'])
        self.assertFalse(bridge.call('video_open', {'source': 'local', 'id': 1})['ok'])
        self.assertTrue(bridge.call('random_feed_step', {'direction': 'current'})['data']['privacy'])
        self.assertTrue(bridge.call('random_feed_play', {'revision': 'item'})['ok'])
        self.assertTrue(bridge.call('video_close', {'token': 'b'*64})['ok'])
        playback.revoke.assert_not_called()
        window.get_current_url.return_value = url.split('&')[0]
        self.assertFalse(bridge.call('random_feed_play', {'revision': 'item'})['ok'])
        bridge.close()
        playback.revoke.assert_called_once_with({'token': 'a'*64})
        window.destroy.assert_called_once()
