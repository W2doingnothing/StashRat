# SPDX-License-Identifier: GPL-2.0-only
"""Windows WebView2 host for the local React surface."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit,urlencode

from .desktop_service import DesktopService
from .runner import InstanceAlreadyRunning, InstanceLock
from .security import private_directory
from .services.random_window import RandomFeedBridge
from .services.settings import APP_ICONS, DEFAULT_APP_ICON
from .services.window_size import (DEFAULT_SIZE, MIN_SIZE, bind_window_geometry, bind_window_size,
                                   read_window_geometry, read_window_size)
from .services.window_activation import activate_existing_window, register_window


def allowed_navigation(url,expected):
    actual=urlsplit(str(url));target=urlsplit(str(expected))
    return actual.scheme=='http' and actual.hostname in ('127.0.0.1','localhost') and actual.netloc==target.netloc and actual.path=='/index.html' and actual.query==target.query


def bind_bridge(window,service):
    # Never set js_api to a service/proxy object: pywebview resolves private dotted
    # attributes even when they are omitted from JavaScript API enumeration.
    window.expose(service.call)


def successful_completion(callback):
    # Pinned pywebview reinjects its API even for cancelled WebView2 navigations.
    # The retained document must keep its existing pending callback dictionary.
    def completed(sender,args):
        if args.IsSuccess:callback(sender,args)
    return completed


def install_navigation_guard(window, expected_url, on_block=None):
    def guard(sender, args):
        if not allowed_navigation(str(args.Uri), expected_url):
            args.Cancel = True
            if on_block:
                on_block(str(args.Uri))

    browser = window.native.browser
    browser.webview.NavigationStarting += guard
    browser.webview.NavigationCompleted -= browser.on_navigation_completed
    browser.webview.NavigationCompleted += successful_completion(browser.on_navigation_completed)


def app_icon_path(icon):
    if icon not in APP_ICONS:
        icon = DEFAULT_APP_ICON
    return str(Path(__file__).resolve().parent / 'web' / 'app-icons' / f'{icon}.ico')


def apply_window_icon(window, icon):
    from System.Drawing import Icon

    window.native.Icon = Icon(app_icon_path(icon))


def refresh_window_icons(windows, settings):
    from System import Action, InvalidOperationException

    def update(window):
        if not window.native.IsDisposed:
            apply_window_icon(window, settings.values['app_icon'])

    for window in list(windows):
        if window.native is not None:
            try:
                window.native.BeginInvoke(Action(lambda window=window: update(window)))
            except InvalidOperationException:
                # The form may have closed between the list snapshot and dispatch.
                continue


def window_background(appearance, settings):
    if settings.get('interface_style', 'studio') == 'studio':
        return '#18211e' if appearance == 'dark' else '#f8f8f4'
    return '#0b120a' if appearance == 'dark' else '#f2f9f2'


RANDOM_WINDOW_SIZE = (900, 760)
RANDOM_WINDOW_MIN_SIZE = (520, 420)


def open_random_player(webview, service, feed, hidden=False):
    from System import Action

    appearance = service._settings['theme']
    query = urlencode({'desktop': '1', 'appearance': appearance,
                       'accent': service._settings['accent'], 'view': 'random-feed',
                       'interface': service._settings.get('interface_style', 'studio'),
                       'app-icon': service._settings['app_icon']})
    url = urlsplit(service._window.real_url)._replace(query=query, fragment='').geturl()
    window = webview.create_window('StashRat · 随机刷视频', url=url, width=RANDOM_WINDOW_SIZE[0], height=RANDOM_WINDOW_SIZE[1],
                                   min_size=RANDOM_WINDOW_MIN_SIZE, hidden=True,
                                   background_color=window_background(appearance, service._settings))
    if window is None:
        raise ValueError('无法打开随机播放器窗口')
    bridge = RandomFeedBridge(feed, service._playback, window, url,
                              service._settings['privacy_mode'], allowed_navigation, service._settings_service)
    try:
        geometry_path = None if hidden else service._data / 'random-window-geometry.json'
        geometry = read_window_geometry(geometry_path) if geometry_path is not None else None

        def configure():
            if geometry_path is not None:
                bind_window_geometry(window, geometry_path, geometry, RANDOM_WINDOW_SIZE, RANDOM_WINDOW_MIN_SIZE)
            install_navigation_guard(window, url)
            apply_window_icon(window, service._settings['app_icon'])

        window.native.Invoke(Action(configure))
        window.events.closed += lambda: bridge.release()
        bind_bridge(window, bridge)
        if not hidden:
            window.show()
    except Exception:
        bridge.close()
        raise
    return bridge


def smoke_playback(window, fixture_id):
    window.evaluate_js("""(async (id)=>{
      let session;
      const call=(action,payload)=>window.pywebview.api.call(action,payload);
      try {
        const opened=await call('video_open',{source:'local',id});
        if(!opened.ok)throw Error(opened.error);
        session=opened.data;
        const part=await fetch(session.url,{headers:{Range:'bytes=16-31'}});
        window.__x2ltPlayback={ok:part.status===206&&(await part.arrayBuffer()).byteLength===16};
      } catch (error) {
        window.__x2ltPlayback={ok:false,error:String(error)};
      } finally {
        if(session)await call('video_close',{token:session.token});
      }
    })(""" + str(fixture_id) + ')')
    deadline = time.monotonic()+6
    while time.monotonic()<deadline:
        result = window.evaluate_js('window.__x2ltPlayback || null')
        if result:
            return result
        time.sleep(.1)
    return {'ok':False,'error':'桌面视频读取验收超时'}


def smoke_random_feed(service, library_id):
    launched = service.call('random_feed_launch', {'library_ids': [library_id]})
    if not launched['ok']:
        return launched
    player = service._random_player
    window = player._window
    try:
        window.evaluate_js("""(async ()=>{
          const call=(action,payload)=>window.pywebview.api.call(action,payload);
          try {
            const feed=await call('random_feed_step',{direction:'current'});
            const outside=await call('snapshot',{});
            for(let i=0;i<30&&!document.querySelector('.random-feed-private');i++){
              await new Promise(resolve=>setTimeout(resolve,50));
            }
            const rendered=!!document.querySelector('.random-feed-private')&&!document.querySelector('video');
            const opened=await call('random_feed_play',{revision:feed.data.revision});
            const part=await fetch(opened.data.url,{headers:{Range:'bytes=16-31'}});
            await call('video_close',{token:opened.data.token});
            const revoked=await fetch(opened.data.url).then(response=>!response.ok,()=>true);
            window.__x2ltRandom={
              ok:rendered&&feed.ok&&feed.data.count===1&&feed.data.privacy&&!outside.ok&&
                 part.status===206&&(await part.arrayBuffer()).byteLength===16&&revoked,
              rendered,
            };
          } catch(error) {window.__x2ltRandom={ok:false,error:String(error)};}
        })()""")
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            result = window.evaluate_js('window.__x2ltRandom || null')
            if result:
                return result
            time.sleep(.1)
        return {'ok': False, 'error': '随机播放器验收超时'}
    finally:
        player.close()


def should_start_in_tray(native_windows, windows_login, startup_to_tray, *,
                         show_main_window=False, restart_request=False):
    return (native_windows and not (show_main_window or restart_request)
            and (windows_login or startup_to_tray))


def start_saved_lan_if_enabled(service):
    """Opt-in startup may reuse a saved profile, but may not select substitutes."""
    if service._settings.get('lan_share_on_start') is not True:
        return False
    try:
        return service._lan_share.quick_start()['running'] is True
    except (OSError, ValueError):
        # A stale saved profile, changed network or taken port must not prevent startup.
        return False


def main(data_dir=None,smoke=False,*,restart_request=False,show_main_window=False,windows_login=False):
    import webview
    home=Path(sys.executable).resolve().parent if getattr(sys,'frozen',False) else Path(__file__).resolve().parent.parent
    data=private_directory(data_dir or Path(os.environ.get('LOCALAPPDATA',str(Path.home())))/'X2TLocalVideo')
    try:
        lock=InstanceLock(data/'instance.lock')
    except InstanceAlreadyRunning:
        if windows_login and not smoke and os.name == 'nt' and not (restart_request or show_main_window):
            return 0
        if activate_existing_window(data, restart=restart_request):
            return 0
        try:
            lock=InstanceLock(data/'instance.lock')
        except InstanceAlreadyRunning:
            return 0
    service=None
    restart_after_close=False
    try:
        index=Path(__file__).resolve().parent/'web/index.html'
        if not index.is_file():raise RuntimeError('界面资源缺失，请先在 frontend 目录运行 npm ci 和 npm run build')
        if smoke:
            home=data/'synthetic-home';home.mkdir(exist_ok=True)
            (data/'desktop-smoke.json').unlink(missing_ok=True)
        service=DesktopService(data,home)
        playback_fixture_id = None
        if smoke:
            import hashlib
            from PIL import Image
            from .discovery import Video
            from .previews import thumbnail_url
            preview='https://pbs.twimg.com/media/x2lt_synthetic.jpg'
            key=hashlib.sha256(thumbnail_url(preview).encode()).hexdigest()
            sample=Image.new('RGB',(320,180),'#397863')
            sample.save(data/'previews'/(key+'.jpg'));sample.close()
            avatar='https://pbs.twimg.com/profile_images/999/synthetic_normal.jpg'
            avatar_key=hashlib.sha256(('avatar:'+avatar).encode()).hexdigest()
            sample=Image.new('RGB',(128,128),'#397863');sample.save(data/'previews'/(avatar_key+'.jpg'));sample.close()
            for i in range(4):
                service._store.enqueue(Video('123',str(i),'synthetic','https://video.twimg.com/synthetic.mp4','https://x.com/synthetic/status/123',tweet_text='桌面启动合成测试',preview_url=preview,author_id='999',display_name='合成作者',avatar_url=avatar),service._libraries.get()['path'],'best')
            video_fixture = data/'playback-fixture.mp4'
            if video_fixture.is_file() and not video_fixture.is_symlink():
                from .transfer import file_hash
                playback_fixture_id = service._local.collection.add(
                    dict(kind='video',title='合成播放测试',extension='mp4',bytes=video_fixture.stat().st_size,pages=[]),
                    file_hash(video_fixture),video_fixture,data,service._libraries.get()['id'],False)
        appearance=service._settings.get('theme','light')
        accent=service._settings.get('accent','#397863')
        if appearance not in ('light','dark'):appearance='light'
        if not isinstance(accent,str) or not re.fullmatch('#[0-9a-fA-F]{6}',accent):accent='#397863'
        startup_query=urlencode({'desktop':'1','appearance':appearance,'accent':accent,
                                 'interface':service._settings.get('interface_style', 'studio'),
                                 'app-icon':service._settings['app_icon']})
        native_windows = not smoke and os.name == 'nt'
        taskbar_identity = False
        if native_windows:
            from .services.windows_integration import (
                DesktopTray, configure_taskbar_restart, launch_replacement, refresh_startup_command,
                installed_startup_enabled, set_startup, set_taskbar_identity,
            )
            try:
                taskbar_identity = set_taskbar_identity()
            except OSError:
                pass
            if service._settings['start_with_windows']:
                try:
                    refresh_startup_command()
                except OSError:
                    pass
            if getattr(sys, 'frozen', False):
                try:
                    service._settings['start_with_windows'] = installed_startup_enabled()
                except OSError:
                    pass
        start_hidden = should_start_in_tray(native_windows, windows_login, service._settings['startup_to_tray'],
                                            show_main_window=show_main_window, restart_request=restart_request)
        size_path = data / 'window-size.json'
        preferred_size = read_window_size(size_path) if os.name == 'nt' else DEFAULT_SIZE
        window=webview.create_window('StashRat · 本地媒体归档',url=str(index)+'?'+startup_query,
                                     width=preferred_size[0],height=preferred_size[1],min_size=MIN_SIZE,
                                     hidden=smoke or start_hidden,background_color=window_background(appearance, service._settings))
        bind_bridge(window,service)
        service._window=window
        service._create_random_player = lambda feed: open_random_player(webview, service, feed, hidden=smoke)
        tray = None
        if native_windows:
            tray = DesktopTray(window, service, lambda: app_icon_path(service._settings['app_icon']))
            service._configure_windows_startup = set_startup
            window.events.closing += tray.closing
        else:
            window.events.closing += service._close

        def refresh_icons():
            refresh_window_icons(webview.windows, service._settings_service)
            if tray is not None:
                tray.refresh()

        service._refresh_app_icons = refresh_icons
        webview.settings['OPEN_EXTERNAL_LINKS_IN_BROWSER']=True
        webview.settings['ALLOW_DOWNLOADS']=False
        blocked_navigation=[]
        activation_requested = threading.Event()
        if os.name == 'nt':
            window.events.before_show += lambda: bind_window_size(window, size_path, preferred_size)
            window.events.before_show += lambda: register_window(
                window, data, tray.show if tray else activation_requested.set, tray.restart if tray else None)
        window.events.before_show += lambda: install_navigation_guard(window, window.real_url, blocked_navigation.append)
        smoke_started=threading.Event()
        taskbar_configured=threading.Event()
        def loaded():
            if tray is not None:
                try:
                    tray.setup()
                except Exception:
                    # A tray failure must never leave a running application inaccessible.
                    window.show()
                if taskbar_identity and not taskbar_configured.is_set():
                    taskbar_configured.set()
                    try:
                        configure_taskbar_restart(window, home, app_icon_path(service._settings['app_icon']))
                    except Exception:
                        # Shell policies or missing WPF assemblies must not block the tray.
                        pass
            service._trusted_origin=urlsplit(window.get_current_url()).netloc
            if not smoke:return
            if smoke_started.is_set():return
            smoke_started.set()
            try:
                # Do not assume evaluate_js awaits promises; query the resolved marker.
                window.evaluate_js("""(async()=>{try {
                  while(!window.pywebview?.api?.call)await new Promise(r=>setTimeout(r,50));
                  const saved=await window.pywebview.api.call('settings',{accent:'#4f6bd9',theme:'dark'});
                  const boot=await window.pywebview.api.call('bootstrap',{});
                  const state=await window.pywebview.api.call('snapshot',{});
                  const report={saved:saved.ok,version:state.data?.version,libraries:state.data?.libraries?.length,secretLeak:JSON.stringify(state).includes('auth_token'),accent:state.data?.settings?.accent};
                  report.bootstrap=boot.ok&&boot.data.tasks.length===0&&boot.data.libraries.length===1;
                  const id=state.data.libraries[0].id;
                  const tagged=await window.pywebview.api.call('tags_set',{id:'123',tags:['桌面测试']});
                  const scoped=await window.pywebview.api.call('snapshot',{library_id:id,tags:['桌面测试']});
                  report.library_tags=tagged.ok&&scoped.ok&&scoped.data.total===1&&scoped.data.tasks[0].media.length===4;
                  const cover=await window.pywebview.api.call('library_cover',{id,kind:'emoji',value:'📚'});
                  const updated=await window.pywebview.api.call('snapshot',{});
                  report.cover_emoji=cover.ok&&updated.data.libraries[0].cover?.value==='📚';
                  const avatar=await window.pywebview.api.call('avatar',{id:'123'});
                  report.avatar_bridge=avatar.ok&&avatar.data?.startsWith('data:image/jpeg;base64,');
                  const privacy=await window.pywebview.api.call('settings',{privacy_mode:true,app_icon:'gray-illustration'});
                  const privateState=await window.pywebview.api.call('snapshot',{});
                  report.privacy_setting=privacy.ok&&privateState.data.settings.privacy_mode===true;
                  const icons=['gray-pixel','black-white-pixel','black-white-illustration','gray-illustration'];
                  const bundled=await Promise.all(icons.flatMap(icon=>['png','ico'].map(ext=>
                    fetch(new URL(`app-icons/${icon}.${ext}`,location.href)).then(r=>r.ok))));
                  const rejectedIcon=await window.pywebview.api.call('settings',{app_icon:'arbitrary'});
                  report.icons=bundled.every(Boolean)&&boot.data.settings.app_icon==='gray-pixel'
                    &&privateState.data.settings.app_icon==='gray-illustration'&&!rejectedIcon.ok;
                  window.__x2ltSmoke=report;
                } catch(e){window.__x2ltSmoke={error:String(e)}}})();""")
                deadline=time.monotonic()+20;report=None
                while time.monotonic()<deadline:
                    report=window.evaluate_js('window.__x2ltSmoke || null')
                    if report and window.evaluate_js("!!document.querySelector('.app')"):break
                    time.sleep(.1)
                if not report or not report.get('saved') or report.get('secretLeak') or report.get('accent')!='#4f6bd9':raise RuntimeError(f'Bridge smoke failed: {report}')
                report['react_rendered']=bool(window.evaluate_js("document.querySelector('h1')?.textContent==='收藏总览'"))
                report['download_center']=bool(window.evaluate_js(
                    """(()=>{const button=document.querySelector('nav button[aria-label="下载中心"]');
                    if(!button)return false;button.click();return true})()"""))
                # A hidden native WebView can suspend IntersectionObserver. Exercise
                # the same preview bridge directly and decode it with the web engine.
                window.evaluate_js("""(async()=>{const result=await window.pywebview.api.call('preview',{job_id:1});
                  if(result.ok&&result.data){const image=new Image();image.onload=()=>{window.__previewSmoke=image.naturalWidth===320};image.src=result.data;}
                })();""")
                deadline=time.monotonic()+5
                while time.monotonic()<deadline:
                    if window.evaluate_js("!!window.__previewSmoke&&!!document.querySelector('.tweet-card')"):break
                    time.sleep(.1)
                report['grouped_card']=window.evaluate_js("document.querySelectorAll('.tweet-card').length===1 && document.querySelectorAll('.media-tile').length===3")
                report['real_preview_bridge']=bool(window.evaluate_js('!!window.__previewSmoke'))
                window.evaluate_js("""(async()=>{
                  const call=(action,payload)=>window.pywebview.api.call(action,payload);
                  const status=await call('tg_status',{});
                  const invalid=await call('tg_import',{path:'fake.txt'});
                  const tab=Array.from(document.querySelectorAll('.studio-source-tabs button'))
                    .find(button=>button.textContent.trim()==='Telegram');
                  tab?.click();
                  window.__x2ltTelegram=status.ok&&!status.data.configured&&!status.data.authorized&&!invalid.ok;
                })()""")
                deadline=time.monotonic()+5
                settings_opened = False
                while time.monotonic()<deadline:
                    if not settings_opened:
                        settings_opened = bool(window.evaluate_js("""(()=>{
                          const button=Array.from(document.querySelectorAll('button'))
                            .find(item=>item.textContent.trim()==='前往电报账号设置');
                          if(!button)return false;
                          button.click();return true;
                        })()"""))
                    if settings_opened and window.evaluate_js("window.__x2ltTelegram&&document.body.innerText.includes('导入 API 凭证')"):
                        report['telegram']=True
                        break
                    time.sleep(.1)
                if playback_fixture_id is not None:
                    report['playback']=smoke_playback(window,playback_fixture_id)
                    report['random_feed']=smoke_random_feed(service, service._libraries.get()['id'])
                if not report['react_rendered']:report['body']=window.evaluate_js('document.body.innerText')
                report['success']=report['react_rendered']
                window.evaluate_js("location.href='http://127.0.0.1:18753/blocked-smoke'")
                deadline=time.monotonic()+3
                while time.monotonic()<deadline and not blocked_navigation:time.sleep(.05)
                report['navigation_blocked']=bool(blocked_navigation) and allowed_navigation(window.evaluate_js('location.href'),window.real_url)
                report['restricted_bridge']=window._js_api is None and set(window._functions)=={'call'}
                report['success']=report['success'] and report['navigation_blocked'] and report['restricted_bridge'] and report['grouped_card'] and report['real_preview_bridge'] and report.get('library_tags') and report.get('cover_emoji') and report.get('avatar_bridge') and report.get('privacy_setting') and report.get('icons') and report.get('bootstrap') and report['download_center'] and report.get('telegram')
                if os.name == 'nt' and size_path.is_file():
                    from System.Windows.Forms import Screen
                    form = window.native
                    area = Screen.FromControl(form).WorkingArea
                    expected = tuple(max(minimum, min(value, limit)) if minimum <= limit else limit
                                     for value, minimum, limit in zip(preferred_size, MIN_SIZE, (area.Width, area.Height)))
                    report['window_size'] = (form.Width, form.Height) == expected
                    report['success'] = report['success'] and report['window_size']
                if os.name == 'nt':
                    launch = [sys.executable] if getattr(sys, 'frozen', False) else [sys.executable, '-m', 'local_video']
                    repeat = subprocess.run([*launch, '--smoke-desktop', str(data)], timeout=10,
                                            creationflags=subprocess.CREATE_NO_WINDOW, check=False)
                    report['second_launch'] = repeat.returncode == 0 and activation_requested.wait(2)
                    report['success'] = report['success'] and report['second_launch']
                if playback_fixture_id is not None:
                    report['success']=report['success'] and all(
                        report[key].get('ok') is True for key in ('playback', 'random_feed'))
                (data/'desktop-smoke.json').write_text(json.dumps(report,ensure_ascii=False),encoding='utf8')
            except Exception as exc:(data/'desktop-smoke.json').write_text(json.dumps({'success':False,'error':str(exc)},ensure_ascii=False),encoding='utf8')
            finally:
                # Stop new React polling while outstanding native callbacks drain.
                window.evaluate_js('window.pywebview.api.call=()=>new Promise(()=>{})')
                time.sleep(.25)
                window.destroy()
        window.events.loaded+=loaded
        if not smoke:
            start_saved_lan_if_enabled(service)
            service._scheduler.start()
            service._sort_index.worker.start()
            service._file_sync.worker.start()
        webview.start(gui='edgechromium',debug=False,private_mode=True,storage_path=str(data/'webview'),http_server=True,
                      icon=app_icon_path(service._settings['app_icon']))
        if smoke:
            report=data/'desktop-smoke.json'
            return 0 if report.exists() and json.loads(report.read_text(encoding='utf8')).get('success') else 1
        restart_after_close=bool(tray and tray.restart_after_close)
    finally:
        try:
            if service:service._close()
        finally:
            lock.close()
    if restart_after_close:
        launch_replacement(home)
    return 0
