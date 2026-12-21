# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Settings and user-scoped credentials; public state never contains secrets."""
import json
import re
from pathlib import Path
import threading
from uuid import uuid4
from ..policy import normalize_proxy, REQUEST_STRATEGIES
from ..security import atomic_json, import_legacy, redact
from .telegram_automation import telegram_scan_rules

DEFAULT_APP_ICON = 'gray-pixel'
APP_ICONS = (DEFAULT_APP_ICON, 'black-white-pixel', 'black-white-illustration', 'gray-illustration')

DEFAULTS = dict(confirm_removal=True, privacy_mode=False, theme='light', accent='#397863',
                app_icon=DEFAULT_APP_ICON, interface_style='studio',
                comic_spread=False, comic_remember_progress=True, video_volume=70,
                username='', quality='best', connections=4, max_mb=0, telegram_task_limit=0,
                telegram_concurrency=1, telegram_parallel_chunks=True,
                media_mode='all', request_strategy='conservative', infinite_scroll=False,
                overview_layout='', overview_group_size=3, random_video_libraries=[],
                schedule_enabled=False, schedule_start='00:00', schedule_end='05:00',
                close_to_tray=False, startup_to_tray=False, start_with_windows=False,
                lan_share_on_start=False,
                telegram_scan_rules=[], x_scan_on_start=False, x_scan_in_window=False,
                x_scan_library='', x_scan_interval=60, x_scan_account_ids=[])

RANDOM_LIBRARY_LIMIT = 1000
X_USERNAME = re.compile(r'[A-Za-z0-9_]{1,30}')
X_SCAN_ACCOUNT_LIMIT = 100


def random_video_libraries(value):
    if (type(value) is not list or len(value) > RANDOM_LIBRARY_LIMIT
            or any(type(item) is not str or not 0 < len(item) <= 128 for item in value)):
        raise ValueError('随机播放媒体库列表无效')
    return list(dict.fromkeys(value))


def overview_layout(value):
    if value == '':
        return ''
    try:
        if not isinstance(value,str) or len(value)>1024:
            raise ValueError()
        modules = json.loads(value)
        original = {'stats','recent','libraries'}
        previous = original | {'random','downloads'}
        allowed = previous | {'resume'}
        if not isinstance(modules,list) or len(modules) not in (3, 5, 6):
            raise ValueError()
        for item in modules:
            if (not isinstance(item,dict) or item.keys() != {'id','visible','width'}
                    or not isinstance(item['id'], str) or item['id'] not in allowed or type(item['visible']) is not bool
                    or item['width'] not in ('half','full')):
                raise ValueError()
        ids = {item['id'] for item in modules}
        if len(ids) != len(modules) or ids not in (original, previous, allowed):
            raise ValueError()
    except ValueError:
        raise ValueError('总览布局无效') from None
    return json.dumps(modules,separators=(',',':'))


class SettingsService:
    def __init__(self, path, home, vault):
        self.path, self.home, self.vault = Path(path), Path(home), vault
        self.lock = threading.RLock()
        try: saved = json.loads(self.path.read_text(encoding='utf8'))
        except FileNotFoundError: saved = {}
        if not isinstance(saved, dict): raise ValueError('设置文件格式无效')
        self.values = {**DEFAULTS, **saved}
        for key in ('comic_spread', 'comic_remember_progress', 'telegram_parallel_chunks', 'lan_share_on_start'):
            if type(self.values[key]) is not bool:
                self.values[key] = DEFAULTS[key]
        if type(self.values['video_volume']) is not int or not 0 <= self.values['video_volume'] <= 100:
            self.values['video_volume'] = DEFAULTS['video_volume']
        if type(self.values['telegram_concurrency']) is not int or not 1 <= self.values['telegram_concurrency'] <= 8:
            self.values['telegram_concurrency'] = DEFAULTS['telegram_concurrency']
        if type(self.values['overview_group_size']) is not int or not 1 <= self.values['overview_group_size'] <= 9:
            self.values['overview_group_size'] = DEFAULTS['overview_group_size']
        if self.values['interface_style'] not in ('studio', 'classic'):
            self.values['interface_style'] = 'studio'
        if self.values['app_icon'] not in APP_ICONS:
            self.values['app_icon'] = DEFAULT_APP_ICON
        try:
            self.values['overview_layout'] = overview_layout(self.values['overview_layout'])
        except ValueError:
            self.values['overview_layout'] = ''
        try:
            self.values['random_video_libraries'] = random_video_libraries(self.values['random_video_libraries'])
        except ValueError:
            self.values['random_video_libraries'] = []
        try:
            self.values['telegram_scan_rules'] = telegram_scan_rules(self.values['telegram_scan_rules'])
        except ValueError:
            self.values['telegram_scan_rules'] = []
        self.values.pop('proxy', None)
        self.values.pop('quality_label', None)
        self.values.pop('x_scan_limit', None)
        self.credential_error = ''
        self._x_profiles = None
        try:
            self.credentials = self.vault.load()
            if not isinstance(self.credentials, dict):
                raise ValueError('账号凭证格式无效')
            if 'x_accounts' in self.credentials:
                profiles = self.credentials
                accounts = profiles['x_accounts']
                if (not isinstance(accounts, dict) or 'active' not in profiles or any(not isinstance(account, dict) or
                        set(account) - {'username', 'auth_token', 'ct0'} or
                        not isinstance(account.get('username'), str) or any(not isinstance(account.get(key, ''), str)
                            for key in ('auth_token', 'ct0')) for account in accounts.values()) or
                        profiles.get('active', '') not in {*accounts, ''} or not isinstance(profiles.get('proxy', ''), str)):
                    raise ValueError('账号凭证格式无效')
                self._publish_x_profiles(profiles)
        except Exception:
            self.credentials = {}
            self.credential_error = '原有凭证无法解密，请重新导入；未覆盖原凭证'

    def public(self):
        return {key:self.values[key] for key in DEFAULTS if key != 'video_volume'}

    def redact(self, value):
        _, accounts, credentials, _ = self.x_snapshot()
        return redact(value, [*credentials.values(), *(account.get(key, '') for account in accounts.values()
                            for key in ('auth_token', 'ct0'))])

    def _legacy_account(self):
        if not (self.values['username'] or self.credentials.get('auth_token') or self.credentials.get('ct0')):
            return {}
        return {'legacy': {'username': self.values['username'],
                           **{key: self.credentials.get(key, '') for key in ('auth_token', 'ct0')}}}

    def x_snapshot(self, identifier=None):
        with self.lock:
            accounts = self._x_profiles['x_accounts'] if self._x_profiles is not None else self._legacy_account()
            active = self._x_profiles['active'] if self._x_profiles is not None else 'legacy' if accounts else ''
            selected = identifier or active
            if identifier and identifier not in accounts:
                raise ValueError('找不到所选推特账号')
            account = accounts.get(selected, {})
            options = {key: dict(value) for key, value in accounts.items()}
            credentials = {**self.credentials} if not identifier else {
                'proxy': self.credentials.get('proxy', ''), **{key: account.get(key, '') for key in ('auth_token', 'ct0')}}
            return selected, options, credentials, account.get('username', self.values['username'])

    def x_accounts(self):
        active, accounts, _, _ = self.x_snapshot()
        return dict(active=active, accounts=[dict(id=key, username=value['username'],
                    configured=bool(value.get('auth_token'))) for key,value in accounts.items()])

    def _publish_x_profiles(self, profiles):
        self._x_profiles = profiles
        active = profiles['x_accounts'].get(profiles['active'], {})
        self.credentials = {'proxy': profiles.get('proxy', ''),
                            **{key: active.get(key, '') for key in ('auth_token', 'ct0')}}
        self.values = {**self.values, 'username': active.get('username', '')}

    def _write_x_profiles(self, accounts, active, proxy):
        profiles = {'x_accounts': accounts, 'active': active, 'proxy': proxy}
        try:
            self.vault.save(profiles)
        except Exception:
            raise ValueError('无法加密保存推特账号') from None
        self._publish_x_profiles(profiles)
        self.credential_error = ''

    def save_x_account(self, patch):
        with self.lock:
            if self.credential_error:
                raise ValueError('请先恢复已有推特凭证')
            active, accounts, credentials, _ = self.x_snapshot()
            key = patch.get('id')
            if key and key not in accounts:
                raise ValueError('找不到所选推特账号')
            username = patch['username'].strip().removeprefix('@')
            if not X_USERNAME.fullmatch(username):
                raise ValueError('推特用户名格式无效')
            if any(other != key and account['username'].lstrip('@').casefold() == username.casefold()
                   for other, account in accounts.items()):
                raise ValueError('此推特账号已添加')
            tokens = {**accounts.get(key, {})}
            for field in ('auth_token', 'ct0'):
                if field in patch:
                    tokens[field] = patch[field].strip()
            if not key and not tokens.get('auth_token'):
                raise ValueError('请输入此账号的 auth_token')
            key = key or ('legacy' if self._x_profiles is None and not accounts else uuid4().hex)
            accounts[key] = {**tokens, 'username': username}
            self._write_x_profiles(accounts, active or key, credentials.get('proxy', ''))
            return True

    def select_x_account(self, identifier, *, remove=False):
        with self.lock:
            active, accounts, credentials, _ = self.x_snapshot(identifier)
            if remove:
                del accounts[identifier]
                current = self.x_accounts()['active']
                active = current if current in accounts else next(iter(accounts), '')
            self._write_x_profiles(accounts, active, credentials.get('proxy', ''))
            return True

    def save(self, patch):
        with self.lock:
            return self._save(patch)

    def playback_audio(self):
        with self.lock:
            return dict(private=self.values['privacy_mode'], volume=self.values['video_volume'])

    def save_playback_volume(self, volume):
        with self.lock:
            if self.values['privacy_mode']:
                return False
            if volume != self.values['video_volume']:
                self._save({'video_volume': volume})
            return True

    def rebind_output(self, source, target):
        with self.lock:
            if self.values.get('output') and Path(self.values['output']) == source:
                values = dict(self.values, output=str(target))
                atomic_json(self.path, values)
                self.values = values

    def _save(self, patch):
        if not isinstance(patch, dict) or set(patch)-DEFAULTS.keys(): raise ValueError('不支持的设置字段')
        values = {**self.values, **patch}
        for key in ('schedule_enabled', 'close_to_tray', 'startup_to_tray', 'start_with_windows',
                    'lan_share_on_start', 'x_scan_on_start', 'x_scan_in_window'):
            if type(values[key]) is not bool:
                raise ValueError('自动任务或启动开关无效')
        for key in ('schedule_start', 'schedule_end'):
            if not isinstance(values[key], str) or not re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d', values[key]):
                raise ValueError('请选择有效的定时下载时间')
        if values['schedule_start'] == values['schedule_end']:
            raise ValueError('开始和暂停时间须不同')
        if 'telegram_scan_rules' in patch:
            values['telegram_scan_rules'] = telegram_scan_rules(patch['telegram_scan_rules'])
        if (not isinstance(values['x_scan_library'], str) or not re.fullmatch(r'[\w-]{0,128}', values['x_scan_library'])
                or type(values['x_scan_interval']) is not int or not 5 <= values['x_scan_interval'] <= 720):
            raise ValueError('推特自动扫描设置无效')
        if 'x_scan_account_ids' in patch:
            identifiers = patch['x_scan_account_ids']
            if (type(identifiers) is not list or len(identifiers) > X_SCAN_ACCOUNT_LIMIT
                    or any(type(key) is not str or not re.fullmatch(r'[\w-]{1,128}', key)
                           for key in identifiers)):
                raise ValueError('推特扫描账号无效')
            values['x_scan_account_ids'] = list(dict.fromkeys(identifiers))
        if type(values['privacy_mode']) is not bool: raise ValueError('隐私模式开关无效')
        if type(values['comic_spread']) is not bool: raise ValueError('双页模式设置无效')
        if type(values['comic_remember_progress']) is not bool: raise ValueError('漫画阅读进度设置无效')
        if type(values['video_volume']) is not int or not 0 <= values['video_volume'] <= 100:
            raise ValueError('视频音量无效')
        if type(values['confirm_removal']) is not bool: raise ValueError('移除确认开关无效')
        if type(values['infinite_scroll']) is not bool: raise ValueError('连续加载开关无效')
        if type(values['overview_group_size']) is not int or not 1 <= values['overview_group_size'] <= 9:
            raise ValueError('随机收藏每组数量应为 1 至 9')
        if 'overview_layout' in patch:
            values['overview_layout'] = overview_layout(patch['overview_layout'])
        if 'random_video_libraries' in patch:
            values['random_video_libraries'] = random_video_libraries(patch['random_video_libraries'])
        if values['theme'] not in ('light','dark') or not isinstance(values['accent'],str) or not re.fullmatch(r'#[0-9a-fA-F]{6}',values['accent']): raise ValueError('主题或颜色码无效')
        if values['interface_style'] not in ('studio', 'classic'): raise ValueError('界面样式无效')
        if values['app_icon'] not in APP_ICONS: raise ValueError('应用图标无效')
        if values['quality'] not in ('best','720p','480p') or values['media_mode'] not in ('all','video','image'): raise ValueError('画质或媒体类型无效')
        if type(values['connections']) is not int or values['connections'] not in (1,2,4) or type(values['max_mb']) is not int or not 0<=values['max_mb']<=65536: raise ValueError('连接数或单文件上限无效')
        if type(values['telegram_task_limit']) is not int or not 0 <= values['telegram_task_limit'] <= 100000:
            raise ValueError('Telegram 最大待处理任务数无效')
        if type(values['telegram_parallel_chunks']) is not bool:
            raise ValueError('Telegram 分块并行设置无效')
        if type(values['telegram_concurrency']) is not int or not 1 <= values['telegram_concurrency'] <= 8:
            raise ValueError('Telegram 同时下载文件数须为 1 到 8')
        if values['request_strategy'] not in REQUEST_STRATEGIES.values(): raise ValueError('请求策略无效')
        if not isinstance(values['username'],str) or values['username'] and not re.fullmatch(r'@?[A-Za-z0-9_]{1,30}',values['username']): raise ValueError('账号格式无效')
        if self._x_profiles is not None and values['username'] != self.values['username']:
            raise ValueError('请在推特账号列表中修改用户名')
        atomic_json(self.path,values)
        self.values = values
        return self.public()

    def update_credentials(self, patch):
        with self.lock:
            return self._update_credentials(patch)

    def _update_credentials(self, patch):
        if not isinstance(patch,dict) or set(patch)-{'auth_token','ct0','proxy'}: raise ValueError('凭证格式无效')
        values = dict(self.credentials)
        for key,value in patch.items():
            if not isinstance(value,str) or len(value)>8192: raise ValueError('凭证格式无效')
            values[key] = normalize_proxy(value) if key=='proxy' else value.strip()
        if self._x_profiles is not None:
            active, accounts, _, _ = self.x_snapshot()
            if active:
                accounts[active] = {**accounts[active], **{key: values[key] for key in ('auth_token','ct0')}}
            elif any(values[key] for key in ('auth_token','ct0')):
                raise ValueError('请先添加推特账号')
            self._write_x_profiles(accounts, active, values.get('proxy', ''))
            return True
        try:
            self.vault.save(values)
        except Exception as exc:
            # New credentials are not yet in self.credentials when persistence fails.
            raise ValueError(self.redact(redact(str(exc), values.values()))) from None
        self.credentials = values
        self.credential_error = ''
        return True

    def import_existing(self):
        base = self.home if (self.home/'cookies.txt').exists() else self.home.parent
        values = import_legacy(base)
        if not values.get('auth_token'): raise ValueError('未在软件目录或上一级找到登录凭证')
        if self._x_profiles is not None:
            _, accounts, _, _ = self.x_snapshot()
            name = values.get('username', '').lstrip('@')
            key = next((key for key, account in accounts.items() if account['username'].casefold() == name.casefold()), None)
            return self.save_x_account(dict(username=name, id=key, auth_token=values['auth_token'], ct0=values.get('ct0', '')))
        self.update_credentials({k:values.get(k,'') for k in ('auth_token','ct0','proxy')})
        self.save({'username':values.get('username','')})
        return True
