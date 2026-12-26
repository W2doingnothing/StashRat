# SPDX-License-Identifier: GPL-2.0-only
"""Isolated, opt-in media sharing. This server never imports the desktop bridge."""
from collections import OrderedDict
from dataclasses import dataclass, replace
from datetime import datetime
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import ip_address, ip_network
from io import BytesIO
from pathlib import Path
from ..library_sort import CardSort
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import socket
import stat
import subprocess
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit

from ..archive import original_path
from ..watch_history import draw, media_key, scope_key, SessionHistory
from ..video_ratings import UNRATED_WEIGHT
from ..images import read_image
from ..local_import_files import read_page, selected_path
from ..security import atomic_json
from ..transfer import Paused
from ..playback_io import playback_read
from ..windows_thumbnail import windows_thumbnail
from .lan_https import prepare_https
from .lan_password import SavedShare, load_share_profile, make_verifier, password_digest, save_share_profile
from .playback import parse_range, signature, VIDEO_TYPES

NETWORKS = tuple(ip_network(net) for net in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'))
MEDIA_TYPES = {**VIDEO_TYPES, '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png',
               '.gif':'image/gif', '.webp':'image/webp', '.avif':'image/avif', '.bmp':'image/bmp'}
WEB_ROOT = Path(__file__).resolve().parents[1] / 'web' / 'lan'
if not WEB_ROOT.is_dir():
    WEB_ROOT = Path(__file__).resolve().parents[2] / 'frontend' / 'public' / 'lan'
CORE_ASSETS = {
    '/': ('index.html', 'text/html'),
    '/share.css': ('share.css', 'text/css'),
    **{f'/{name}': (name, 'text/javascript') for name in (
        'share.js', 'comic-reader.js', 'comic-navigation.js', 'video-feed.js', 'feed-buffer.js', 'feed-gestures.js',
    )},
}
HOME_SCREEN_ASSETS = {
    '/install.js': ('install.js', 'text/javascript'),
    '/manifest.webmanifest': ('manifest.webmanifest', 'application/manifest+json'),
    **{f'/icon-{size}.png': (f'icon-{size}.png', 'image/png') for size in (180, 192, 512)},
}
ASSETS = CORE_ASSETS | HOME_SCREEN_ASSETS
COOKIE = 'stashrat_lan_session'
HTTPS_COOKIE = '__Host-stashrat_lan_session'
ACCESS_LOG_MAX_BYTES = 256 * 1024
ACCESS_LOG_MAX_ROWS = 100
_LOGGER = logging.getLogger(__name__)
PAGE_SIZE = 24
MAX_FOLDER_LENGTH = 2048
MAX_BROWSE_BATCHES = 12
STREAM_CHUNK_BYTES = 256 * 1024
FEED_INDEX_PAGE = 100
RESERVATION_SECONDS = 90
FEED_BATCH_MAX = 12
FEED_POOL_REFRESH_SECONDS = 90
MAX_BROWSE_OFFSET = 1_000_000
CARD_BODY_LIMIT = 4096
HOURS = 12 * 3600
RATING_MAX_ACCOUNTS = 32
ACCOUNT_PASSWORD_MIN = 4
ACCOUNT_PASSWORD_MAX = 128
RATING_ACCOUNT_FILE_LIMIT = 16 * 1024
RATING_USERNAME = re.compile(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}')
RATING_PERMISSIONS = frozenset(('guest','view','rate','trash'))
RATING_POST_ROUTE = '/api/rating'
RATING_SESSION_ROUTE = '/api/rating-session'
API_ROUTES = frozenset(('/api/libraries','/api/library-cover','/api/items','/api/overview','/api/random-videos',RATING_SESSION_ROUTE))
MEDIA_ROUTE = re.compile(r'/media/([a-f0-9]{48})(/thumb)?')
COMIC_ROUTE = re.compile(r'/comic/([a-f0-9]{48})(?:/(cover|[0-9]{1,5}))?')


def private_ipv4(address):
    try:
        return any(ip_address(address) in net for net in NETWORKS)
    except ValueError:
        return False


def local_addresses():
    try:
        ips = {row[4][0] for row in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)}
        return sorted(ip for ip in ips if private_ipv4(ip))
    except OSError:
        return []


def load_web_bundle():
    # Pin all LAN assets when DesktopService starts. The source checkout
    # can be rebuilt while its older Python process is still running.
    def read(assets):
        return {route: ((WEB_ROOT/name).read_bytes(), mime if mime == 'image/png' else mime+'; charset=utf-8')
                for route,(name,mime) in assets.items()}
    try:
        bundle = read(CORE_ASSETS)
    except OSError:
        return {}
    try:
        bundle.update(read(HOME_SCREEN_ASSETS))
    except OSError:
        # An older or partially replaced bundle may still serve the media page.
        pass
    return bundle


@dataclass(frozen=True)
class MediaAccess:
    identity: object
    kind: str
    title: str
    key: str = ''
    added_at: float = 0
    content_id: int | None = None
    feed: bool = False
    source: str = ''
    author: str = ''

    @property
    def public_id(self):
        key = self.key or repr(self.identity)
        return hashlib.sha256(key.encode('utf-8')).hexdigest()[:32]


@dataclass(frozen=True)
class ShareCard:
    key: str
    source: str
    author: str
    body: str
    media: tuple[MediaAccess, ...]
    sort_info: dict | None = None

    @property
    def public_id(self):
        return hashlib.sha256(self.key.encode('utf-8')).hexdigest()[:32]


class ShareCatalog:
    """Project only catalogued files physically inside the explicitly shared root."""
    def __init__(self, store, libraries, collection, comic_covers=None, preview_cache=None, cancel=None,
                 library_assets=None):
        self.store, self.manager, self.collection = store, libraries, collection
        self.remember_reading = lambda: True
        self.comic_covers = comic_covers
        self.library_assets = library_assets
        self.preview_cache = preview_cache
        self.cancel = cancel or threading.Event()
        self.thumbnail_slots = threading.BoundedSemaphore(3)
        self.reader_slots = threading.BoundedSemaphore(3)

    def libraries(self):
        with self.manager.lock:
            return [{'id':lib['id'], 'name':lib['name'], 'root':lib['path'],
                     'emoji':lib.get('emoji'), 'cover':lib.get('cover'), 'comic':lib.get('scan_mode') == 'comic'} for lib in self.manager.items]

    def library_cover(self, library, root):
        if self.library_assets is None or not self.thumbnail_slots.acquire(blocking=False):
            return None
        try:
            current = self.manager.get(library)
            if current['path'] != root:
                return None
            cover = current.get('cover')
            data = self.library_assets.cover_jpeg(cover)
            latest = self.manager.get(library)
            return data if latest['path'] == root and latest.get('cover') == cover else None
        except (OSError, ValueError):
            return None
        finally:
            self.thumbnail_slots.release()

    def summary(self, selected):
        if not selected:
            return {'image_count':0, 'video_count':0, 'comic_count':0}
        self.store.catalog.ensure_ready()
        return self.store.resources.summary(list(selected.values()), libraries=selected, share_titles_only=True)

    def describe_rating(self, library, access):
        ratings = getattr(self.store, 'video_ratings', None)
        return ratings.describe(library, *access.identity, content_id=access.content_id) if ratings is not None else {}

    def set_rating(self, library, access, score, *, authorize=None):
        ratings = getattr(self.store, 'video_ratings', None)
        return ratings.set_score(library, *access.identity, score, content_id=access.content_id,
                                 authorize=authorize) if ratings is not None else {}

    def feed_scores(self):
        ratings = getattr(self.store, 'video_ratings', None)
        if ratings is None:
            return {}
        with ratings.lock:
            return {row['key']: row['score'] for row in ratings.db.execute('SELECT key,score FROM video_ratings')}

    def random_page(self, library, root):
        return list(self.random_entries(library,root))

    def random_entries(self, library, root):
        offset = 0
        while not self.cancel.is_set():
            page = self._candidate_page(library,'video','',offset,root,shuffle=True)
            for entry in page['resources']:
                access = self._playable_entry(library,entry,root)
                if access:
                    yield access
            offset += FEED_INDEX_PAGE
            if offset >= page['total']:
                break

    def watch_key(self, access):
        job, entry, _ = access.identity
        return media_key(self.store,'local',entry) if entry else media_key(self.store,'x',job)

    def directories(self, library, root):
        if self.manager.get(library)['path'] != root:
            raise ValueError('Library was moved')
        self.store.catalog.ensure_ready()
        names = set()
        verified = set()
        for raw, job, entry, location, kind, content in self.store.resources.share_paths(library, root):
            if not raw or self.cancel.is_set():
                continue
            path = Path(raw)
            directory = path if path == Path(root) else path.parent
            if not path.is_relative_to(root) or '..' in path.parts or directory in verified:
                continue
            access = MediaAccess((job, entry, location), kind, '', content_id=content)
            source = self.comic_source(library, access, root) if kind == 'comic' else self.file(library, access, root)
            if not source or source[0] != path:
                continue
            verified.add(directory)
            relative = directory.relative_to(root)
            names.update(part.as_posix() for part in (relative, *relative.parents))
        return sorted(names, key=str.casefold)

    @staticmethod
    def folder_filter(root, value):
        if not value:
            return ''
        if value == '.':
            return root
        if (len(value) > MAX_FOLDER_LENGTH or any(ch in value for ch in (':', chr(92), chr(0)))
                or any(part in ('', '.', '..') for part in value.split('/'))):
            raise ValueError('Invalid folder')
        return str(Path(root) / value)

    def _candidate_page(self, library, kind, query, offset, root, *, shuffle=False, cards=False, folder='', recursive=True, sorting=CardSort(), history=None):
        if self.manager.get(library)['path'] != root:
            raise ValueError('Library was moved')
        self.store.catalog.ensure_ready()
        # Query only the chosen library. Search only metadata this browser can see.
        return self.store.resources.page([root], kind=kind, query=query, offset=offset,
                                         limit=FEED_INDEX_PAGE if shuffle else PAGE_SIZE, libraries={library:root},
                                         share_titles_only=True, share_random=False, share_cards=cards,
                                         share_folder=folder, recursive=recursive, sorting=sorting, history=history)

    def _playable_entry(self, library, entry, root):
        for loc in entry['locations']:
            source = entry.get('platform', '')
            author = entry.get('source_label') if source == 'telegram' else entry.get('author')
            access = MediaAccess((loc['id'], loc.get('local_entry'), loc.get('local_location')),
                                 entry['media_type'], entry['title'][:220], entry['key'],
                                 entry['added_at'] or 0, entry.get('content_id'),
                                 source=source, author=(author or '')[:220])
            accessible = (self.comic_source(library, access, root) if access.kind == 'comic'
                          else self.file(library, access, root))
            if accessible is not None:
                return access
        return None

    def page(self, library, kind, query, offset, root, *, shuffle=False):
        page = self._candidate_page(library, kind, query, offset, root, shuffle=shuffle)
        available = [item for entry in page['resources']
                     if (item := self._playable_entry(library, entry, root)) is not None]
        return available, page['total'], page['offset']

    def browse_page(self, library, kind, query, offset, root):
        return self._browse(library, kind, query, offset, root)

    def browse_cards(self, library, kind, query, offset, root, *, folder='', recursive=True, sorting=CardSort(), history=None):
        return self._browse(library, kind, query, offset, root, cards=True,
                            folder=self.folder_filter(root, folder), recursive=recursive, sorting=sorting,
                            history=history if self.remember_reading() else None)

    def _playable_card(self, library, entry, root):
        media = tuple(item for resource in entry['media']
                      if (item := self._playable_entry(library, resource, root)) is not None)
        if media:
            return ShareCard(entry['key'], entry['source'], entry['author'][:220],
                             entry['body'][:CARD_BODY_LIMIT], media, entry.get('sort_info'))
        return None

    def _browse(self, library, kind, query, offset, root, *, cards=False, folder='', recursive=True, sorting=CardSort(), history=None):
        project = self._playable_card if cards else self._playable_entry
        # Fill from readable entries, not from raw database rows. Bound the work
        # for one request; an empty continuation is not the end of the library.
        available = []
        for _ in range(MAX_BROWSE_BATCHES):
            page = self._candidate_page(library, kind, query, offset, root, cards=cards, folder=folder, recursive=recursive,
                                        sorting=sorting, history=history)
            entries = page['resources']
            if offset >= page['total'] or not entries:
                return available, None
            for index, entry in enumerate(entries, start=offset):
                item = project(library, entry, root)
                if item is None:
                    continue
                if len(available) == PAGE_SIZE:
                    return available, index if index <= MAX_BROWSE_OFFSET else None
                available.append(item)
            # Advance through the roster even if one indexed row vanished while hydrating it.
            offset += PAGE_SIZE
            if offset >= page['total'] or offset > MAX_BROWSE_OFFSET:
                return available, None
        return available, offset

    def grant_visible(self, library, access, root):
        try:
            job,entry,_ = access.identity
            if library in getattr(self.store,'offline_libraries',()):
                return False
            key = ('local',entry) if entry else ('x',job)
            if key in getattr(self.store,'unavailable_media',()):
                return False
            return (self.manager.get(library)['path'] == root
                    and not self.store.resources.share_hidden(
                        root, content_id=access.content_id, local_entry=access.identity[1]))
        except (ValueError, KeyError):
            return False

    def _shared_location(self, path, root, origin_type, origin_id, *, registered=None):
        if not path.is_absolute() or not path.is_relative_to(root) or '..' in path.parts:
            return None
        if origin_id is not None:
            links = self.store.duplicate_links
            link = links.link(origin_type, origin_id, path)
            if link is not None:
                if Path(link['source_root']) != root or Path(link['target_root']) != root:
                    return None
                path = links.resolve(origin_type, origin_id, path)
            elif registered is not None and self.collection.state(registered) != 'available':
                return None
        if not path.is_absolute() or not path.is_relative_to(root) or selected_path(path) != path:
            return None
        return path

    def _shared_local_location(self, entry, location, root, *, allow_directory=False):
        row = next((row for row in self.collection.location_rows(entry)
                    if row['id'] == location), None)
        if row is None or (row['directory'] and not allow_directory):
            return None
        return self._shared_location(Path(row['path']), root, 'local', location, registered=row)

    def comic_source(self, library, access, expected_root):
        _, entry_id, location = access.identity
        if entry_id is None or location is None:
            return None
        try:
            root = Path(expected_root)
            if (not self.grant_visible(library, access, expected_root)
                    or root.drive.startswith(chr(92)*2) or selected_path(root) != root):
                return None
            with self.store.lock:
                member = self.store.db.execute(
                    'SELECT 1 FROM local_memberships WHERE library=? AND entry=?',
                    (library,entry_id)).fetchone()
            if not member:
                return None
            entry = self.collection.entry(entry_id)
            if entry['kind'] != 'comic':
                return None
            path = self._shared_local_location(entry_id, location, root, allow_directory=True)
            return (path, entry) if path is not None else None
        except (OSError, ValueError, RuntimeError):
            return None

    @staticmethod
    def comic_order(entry):
        available = dict.fromkeys(page['id'] for page in json.loads(entry['pages']))
        order = json.loads(entry['page_order']) or available
        return [page for page in order if page in available]

    def comic_manifest(self, library, access, root):
        source = self.comic_source(library,access,root)
        return self.comic_order(source[1]) if source else []

    def comic_image(self, library, access, root, page):
        source = self.comic_source(library,access,root)
        if not source:
            return None
        path, entry = source
        pages = self.comic_order(entry)
        if not pages:
            return None
        with self.reader_slots:
            if page == 'cover':
                cover = entry['cover']
                if cover == '__custom__' and self.comic_covers:
                    custom = self.comic_covers / (str(entry['id']) + '.jpg')
                    try:
                        if selected_path(custom) == custom:
                            return self.jpeg(read_image(custom,size=(480,480)))
                    except (OSError, ValueError):
                        pass
                # A page id can be the string "cover" only if it is an invalid page filename.
                image = read_page(path,cover if cover in pages else pages[0],(480,480))
            else:
                if page not in pages:
                    return None
                image = read_page(path,page,(1800,1800))
            return self.jpeg(image)

    @staticmethod
    def jpeg(image):
        out = BytesIO()
        image.save(out,format='JPEG',quality=87)
        return out.getvalue()

    def video_thumbnail(self, library, access, root):
        if access.kind != 'video' or self.cancel.is_set():
            return None
        if not self.thumbnail_slots.acquire(timeout=3):
            return None
        try:
            source = self.file(library,access,root)
            if not source:
                return None
            path = source[0]
            before = signature(path.stat())
            size=(480,480)

            def unchanged():
                return (selected_path(path) == path and signature(path.stat()) == before
                        and self.file(library,access,root) == source)

            def generate():
                if not unchanged():
                    return None
                return windows_thumbnail(path,size)

            if self.preview_cache:
                key = hashlib.sha256(f'lan-video-v1:{path}:{before}'.encode('utf-8')).hexdigest()
                image = self.preview_cache().load_generated(key,generate,self.cancel,size)
            else:
                image = generate()
            if image is None:
                return None
            with image:
                if unchanged() and not self.cancel.is_set():
                    return self.jpeg(image)
            return None
        except (OSError,ValueError,RuntimeError,Paused):
            return None
        finally:
            self.thumbnail_slots.release()

    def file(self, library, access, expected_root):
        job, local_entry, location = access.identity
        try:
            if not self.grant_visible(library, access, expected_root):
                return None
            root = Path(expected_root)
            if root.drive.startswith('\\\\') or selected_path(root) != root:
                return None
            if local_entry:
                if location is None:
                    return None
                with self.store.lock:
                    registered = self.store.db.execute(
                        'SELECT 1 FROM local_memberships WHERE entry=? AND library=?',
                        (local_entry, library)).fetchone()
                path = self._shared_local_location(local_entry, location, root) if registered else None
            elif job > 0:
                rows = self.store.get_many([job])
                if (not rows or rows[0]['state'] != 'completed'
                        or Path(rows[0]['output']) != root):
                    return None
                row = rows[0]
                original = Path(row['local_path']) if row.get('local_path') else original_path(row)
                path = self._shared_location(original, root, 'x', job)
            else:
                with self.store.lock:
                    row = self.store.db.execute('SELECT local_path,output,state FROM model_locations WHERE id=?', (-job,)).fetchone()
                if not row or row['state'] != 'completed' or not row['local_path'] or Path(row['output']) != root:
                    return None
                path = self._shared_location(Path(row['local_path']), root, None, None)
            if path is None or not path.is_file():
                return None
            mime = MEDIA_TYPES.get(path.suffix.lower())
            return (path, mime) if mime and mime.startswith(access.kind + '/') else None
        except (OSError, ValueError, RuntimeError):
            return None


# Browser-blocked ports within the allowed user-port range.
# https://fetch.spec.whatwg.org/#port-blocking
BLOCKED_HTTP_PORTS = frozenset({
    1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
    6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
})


@dataclass(frozen=True)
class RatingAccount:
    username: str
    permission: str
    verifier: tuple


class RatingAccounts:
    def __init__(self, path):
        self.path, self.lock = path, threading.RLock()
        self.records = self._load() if path else {}

    def _load(self):
        try:
            info = self.path.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_size > RATING_ACCOUNT_FILE_LIMIT
                    or getattr(info,'st_file_attributes',0) & getattr(stat,'FILE_ATTRIBUTE_REPARSE_POINT',0)):
                return {}
            with self.path.open('rb') as handle:
                raw = handle.read(RATING_ACCOUNT_FILE_LIMIT+1)
            if len(raw) > RATING_ACCOUNT_FILE_LIMIT:
                return {}
            data = json.loads(raw)
            if (not isinstance(data, dict) or set(data) != {'version','accounts'}
                    or data['version'] != 1 or not isinstance(data['accounts'], list)
                    or len(data['accounts']) > RATING_MAX_ACCOUNTS):
                return {}
            records = {}
            for row in data['accounts']:
                if not isinstance(row,dict) or set(row) != {'username','permission','salt','digest'}:
                    return {}
                name,permission,salt,digest = (row[key] for key in ('username','permission','salt','digest'))
                if (not isinstance(name,str) or not RATING_USERNAME.fullmatch(name) or name != name.casefold()
                        or name in records or not isinstance(permission,str) or permission not in RATING_PERMISSIONS
                        or not isinstance(salt,str) or not re.fullmatch('[0-9a-f]{32}',salt)
                        or not isinstance(digest,str) or not re.fullmatch('[0-9a-f]{64}',digest)):
                    return {}
                records[name] = RatingAccount(name, permission, (bytes.fromhex(salt),bytes.fromhex(digest)))
            return records
        except (OSError, ValueError, RecursionError):
            return {}

    def _save(self, records):
        if self.path:
            data = {'version':1,'accounts':[
                {'username':item.username, 'permission':item.permission,
                 'salt':item.verifier[0].hex(), 'digest':item.verifier[1].hex()}
                for item in records.values()]}
            try:
                atomic_json(self.path,data)
            except OSError:
                raise ValueError('无法保存局域网账号，请检查数据目录的写入权限') from None
        self.records = records

    @staticmethod
    def normalize(value):
        if not isinstance(value,str) or not RATING_USERNAME.fullmatch(value.strip()):
            raise ValueError('用户名需为 1 至 32 位字母、数字、下划线、点或短横线')
        return value.strip().casefold()

    def get(self, name):
        with self.lock:
            return self.records.get(name)

    def public(self):
        with self.lock:
            return [{'username':item.username,'permission':item.permission}
                    for item in sorted(self.records.values(), key=lambda row:row.username)]

    def save(self, payload, guest_verifier):
        name = self.normalize(payload['username'])
        permission, password = payload['permission'], payload.get('password')
        if permission not in RATING_PERMISSIONS:
            raise ValueError('请选择有效的局域网权限')
        with self.lock:
            old = self.records.get(name)
            if password is None:
                if old is None:
                    raise ValueError('创建账号时必须设置密码')
                verifier = old.verifier
            else:
                if not isinstance(password,str) or not ACCOUNT_PASSWORD_MIN <= len(password) <= ACCOUNT_PASSWORD_MAX:
                    raise ValueError(f'账号密码须为 {ACCOUNT_PASSWORD_MIN} 至 {ACCOUNT_PASSWORD_MAX} 个字符')
                password.encode('utf-8')
                if guest_verifier and hmac.compare_digest(password_digest(password,guest_verifier[0]),guest_verifier[1]):
                    raise ValueError('账号密码不能沿用旧版共享密码')
                verifier = make_verifier(password)
            if old is None and len(self.records) >= RATING_MAX_ACCOUNTS:
                raise ValueError('局域网账号数量已达上限')
            self._save({**self.records,name:RatingAccount(name,permission,verifier)})
            return self.public()

    def delete(self, payload):
        name = self.normalize(payload['username'])
        with self.lock:
            if name not in self.records:
                raise ValueError('找不到此局域网账号')
            self._save({key:item for key,item in self.records.items() if key != name})
            return self.public()


class LanShare:
    def __init__(self, catalog, addresses=local_addresses, password_path=None, *, access_log_path=None):
        self.catalog, self.addresses = catalog, addresses
        self.password_path = password_path
        self.access_log_path = Path(access_log_path) if access_log_path is not None else None
        self._access_log_lock = threading.Lock()
        self._access_log_failed = False
        self.accounts = RatingAccounts(Path(password_path).with_name('lan-share-rating-accounts.json')
                                       if password_path else None)
        self.web_bundle = load_web_bundle()
        self.server = None

    def _record_home_visit(self, peer_ip):
        path = self.access_log_path
        if path is None:
            return
        with self._access_log_lock:
            timestamp = datetime.now().astimezone().isoformat(timespec='seconds')
            entry = f'{timestamp}\t{peer_ip}\n'.encode('ascii')
            try:
                try:
                    size = path.stat().st_size
                except FileNotFoundError:
                    size = 0
                if size + len(entry) > ACCESS_LOG_MAX_BYTES:
                    path.replace(path.with_name(path.name + '.1'))
                with path.open('ab') as handle:
                    handle.write(entry)
            except OSError:
                if not self._access_log_failed:
                    _LOGGER.warning('Could not write the LAN access log')
                self._access_log_failed = True
            else:
                self._access_log_failed = False

    def recent_access_log(self, _=None):
        """Read a bounded local tail, never an HTTP route or caller-supplied path."""
        path = self.access_log_path
        if path is None:
            return []
        rows = []
        with self._access_log_lock:
            for log in (path, path.with_name(path.name + '.1')):
                try:
                    if not stat.S_ISREG(log.lstat().st_mode):
                        continue
                    with log.open('rb') as stream:
                        info = os.fstat(stream.fileno())
                        if not stat.S_ISREG(info.st_mode):
                            continue
                        offset = max(0, info.st_size - ACCESS_LOG_MAX_BYTES)
                        stream.seek(max(0, offset - 1))
                        previous = stream.read(1) if offset else b'\n'
                        data = stream.read(ACCESS_LOG_MAX_BYTES)
                except FileNotFoundError:
                    continue
                except OSError as exc:
                    raise ValueError('无法读取局域网访问日志') from exc
                # Ignore an incomplete final write or a partial record at the tail boundary.
                lines = data.split(b'\n')[:-1]
                if previous != b'\n':
                    lines = lines[1:]
                for raw in reversed(lines):
                    try:
                        timestamp, peer = raw.decode('ascii').split('\t')
                        if datetime.fromisoformat(timestamp).utcoffset() is None:
                            continue
                        address = ip_address(peer)
                        if address.version != 4:
                            continue
                        peer = str(address)
                    except (UnicodeError, ValueError):
                        continue
                    rows.append({'timestamp':timestamp, 'ip':peer})
                    if len(rows) >= ACCESS_LOG_MAX_ROWS:
                        return rows
        return rows

    def _profile(self):
        return load_share_profile(self.password_path) if self.password_path else (None,None)

    def _roots(self):
        return {item['id']:item.get('root') for item in self.catalog.libraries()}

    def status(self, _=None):
        server = self.server
        addresses = self.addresses()
        verifier,saved = self._profile()
        roots = self._roots() if saved else {}
        changed_libraries = [key for key, root in saved.libraries.items()
                             if roots.get(key) != root] if saved else []
        ready = bool(verifier and saved and saved.address in addresses and self.web_bundle
                     and saved.port not in BLOCKED_HTTP_PORTS and not changed_libraries)
        return {'running': server is not None, 'addresses': addresses,
                'url': server.origin + '/' if server else '',
                'password_saved': verifier is not None,
                'saved_config': saved.public() if saved else None, 'quick_start_ready': ready,
                'changed_library_ids': changed_libraries,
                'library_ids': list(server.selected) if server else [],
                'https_trust': server.https_trust if server else None}

    def start(self, request):
        self._check_start()
        address, port = (request[k] for k in ('address','port'))
        password = request.get('password')
        selection = tuple(dict.fromkeys(request['library_ids']))
        known = self._roots()
        if not selection or any(item not in known for item in selection):
            raise ValueError('请至少选择一个有效的媒体库')
        if address not in self.addresses() or (port != 0 and not 1024 <= port <= 65535):
            raise ValueError('请选择本机局域网地址和有效端口')
        if password and not 10 <= len(password) <= 128:
            raise ValueError('访问密码须为 10 到 128 个字符')
        verifier = make_verifier(password) if password else self._profile()[0]
        if not verifier:
            # Legacy profiles expect a verifier. New profiles use an unshared
            # random value for that field and for unknown-account timing.
            verifier = make_verifier(secrets.token_urlsafe(32))
        return self._start_saved(address, port, {key:known[key] for key in selection}, verifier,
                                 remember=bool(self.password_path), https=request.get('https', False))

    def quick_start(self, _=None):
        if self.server:
            return self.status()
        self._check_start()
        verifier,saved = self._profile()
        if not verifier or not saved:
            raise ValueError('请先在设置中完成一次局域网共享')
        if saved.address not in self.addresses():
            raise ValueError('上次共享的网络地址已不可用，请在设置中重新选择')
        roots = self._roots()
        if any(roots.get(key) != root for key,root in saved.libraries.items()):
            raise ValueError('上次共享的媒体库已移除或位置已变化，请在设置中重新选择')
        return self._start_saved(saved.address, saved.port, saved.libraries, verifier, remember=False, https=saved.https)

    def _check_start(self):
        if self.server:
            raise ValueError('请先停止当前共享')
        if not self.web_bundle:
            raise ValueError('网页资源未就绪，请重新构建后彻底退出并重开 StashRat')

    def _start_saved(self, address, port, selected, verifier, *, remember, https=False):
        if port in BLOCKED_HTTP_PORTS:
            raise ValueError('此端口受浏览器限制，请选择其他端口，例如 8080')
        tls, trust = None, None
        if https:
            if self.password_path is None:
                raise ValueError('无法开启 HTTPS：没有本机配置目录')
            try:
                tls, trust = prepare_https(Path(self.password_path).parent, address)
            except (OSError, ValueError, subprocess.SubprocessError) as exc:
                raise ValueError('无法准备 HTTPS 证书；共享未开启，也没有改用 HTTP') from exc
        try:
            server = ShareServer(self.catalog, address, port, selected, verifier, self.web_bundle,
                                 self.accounts, self._record_home_visit, tls=tls, trust=trust)
        except OSError:
            raise ValueError('无法开启共享：地址不可用或端口被占用') from None
        worker = threading.Thread(target=server.serve_forever, kwargs={'poll_interval':.1},
                                  name='stashrat-lan', daemon=True)
        try:
            worker.start()
        except RuntimeError:
            server.server_close()
            raise ValueError('无法启动局域网共享服务') from None
        try:
            if remember:
                save_share_profile(self.password_path, verifier,
                                   SavedShare(address, server.server_port, selected, https))
        except (OSError, ValueError):
            self._close_server(server)
            raise
        self.server = server
        server.warm_feed()
        return self.status()

    def rating_accounts(self, _=None):
        return self.accounts.public()

    def save_rating_account(self, request):
        verifier = self.server and (self.server.salt,self.server.password_hash) or self._profile()[0]
        return self.accounts.save(request,verifier)

    def delete_rating_account(self, request):
        return self.accounts.delete(request)

    @staticmethod
    def _close_server(server):
        server.stopping.set()
        server.shutdown()
        server.server_close()
        if server.feed_worker:
            server.feed_worker.join()

    def stop(self, _=None):
        server, self.server = self.server, None
        if server:
            self._close_server(server)
        return self.status()


class ShareServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def __init__(self, catalog, address, port, selected, verifier, web_bundle, accounts, record_home_visit,
                 *, tls=None, trust=None):
        self.tls, self.https_trust = tls, trust
        self.cookie_name = HTTPS_COOKIE if tls else COOKIE
        self.web_bundle = web_bundle
        self.record_home_visit = record_home_visit
        self.catalog, self.selected = catalog, selected
        self.slots = threading.BoundedSemaphore(16)
        self.lock = threading.Lock()
        self.stopping = threading.Event()
        self.sessions, self.attempts = OrderedDict(), OrderedDict()
        self.accounts = accounts
        self.feed_lock = threading.Lock()
        self.feed_pool = None
        self.draw_lock = threading.RLock()
        self.reservations = {}
        self.scope = scope_key(selected)
        self.feed_prepared_at = 0
        self.feed_worker = None
        self.feed_worker_lock = threading.Lock()
        self.salt, self.password_hash = verifier
        # Host and Origin are pinned to this specific bound IPv4 endpoint.
        super().__init__((address, port), ShareHandler)
        self.host = f'{address}:{self.server_port}'
        self.origin = ('https://' if tls else 'http://') + self.host

    def warm_feed(self):
        # Refresh catalog membership independently from live ratings.
        if self.stopping.is_set():
            return
        with self.feed_worker_lock:
            if self.feed_worker and self.feed_worker.is_alive():
                return
            self.feed_worker = threading.Thread(
                target=self._prepare_feed, kwargs={'refresh': True},
                name='stashrat-lan-feed', daemon=True)
            self.feed_worker.start()

    def random_pool(self):
        if self.feed_pool is None:
            return self._prepare_feed()
        if time.monotonic() - self.feed_prepared_at >= FEED_POOL_REFRESH_SECONDS:
            self.warm_feed()
        return self.feed_pool

    def history(self, token, peer):
        viewer = self.viewer(token,peer)
        with self.lock:
            entry = self._session(token,peer)
            if not entry or not viewer:
                raise ValueError('共享已结束')
            store = getattr(self.catalog,'store',None)
            history = entry[4] if viewer.startswith('guest:') or not store else store.watch
            return viewer,history

    def _prepare_feed(self, *, refresh=False):
        with self.feed_lock:
            if self.feed_pool is not None and (not refresh or
                    time.monotonic() - self.feed_prepared_at < FEED_POOL_REFRESH_SECONDS):
                return self.feed_pool
            catalog = self.catalog
            candidates = {}
            for key, root in self.selected.items():
                if self.stopping.is_set():
                    return ()
                try:
                    if hasattr(catalog,'random_entries'):
                        entries = catalog.random_entries(key,root)
                    elif hasattr(catalog, 'random_page'):
                        entries = catalog.random_page(key, root)
                    elif hasattr(catalog, 'page'):
                        entries, _, _ = catalog.page(key, 'video', '', 0, root)
                    else:
                        continue
                    for item in entries:
                        if self.stopping.is_set():
                            return ()
                        if item.kind != 'video' or item.public_id in candidates:
                            continue
                        try:
                            data = catalog.describe_rating(key, item) if hasattr(catalog, 'describe_rating') else {}
                        except (ValueError, OSError, KeyError):
                            continue
                        identity = catalog.watch_key(item) if hasattr(catalog,'watch_key') else item.public_id
                        candidates[item.public_id] = (key, replace(item, feed=True), identity, data.get('key'))
                except (ValueError, OSError, KeyError):
                    continue
            self.feed_pool = tuple(candidates.values())
            self.feed_prepared_at = time.monotonic()
            return self.feed_pool

    def verify_request(self, request, address):
        return not self.stopping.is_set() and (private_ipv4(address[0])
               or self.server_address[0] == address[0] == '127.0.0.1')

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            request.settimeout(8)
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            if self.tls is not None:
                # Do not block accept() on a handshake; the existing slot and
                # socket timeout also bound unauthenticated TLS clients.
                try:
                    request = self.tls.wrap_socket(request, server_side=True)
                except OSError:
                    self.shutdown_request(request)
                    return
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def login(self, peer, password, username=None):
        now = time.monotonic()
        with self.lock:
            recent = [stamp for stamp in self.attempts.get(peer, []) if now-stamp < 30]
            if len(recent) >= 6:
                return None, 429
            self.attempts[peer] = recent + [now]
            self.attempts.move_to_end(peer)
            while len(self.attempts) > 256:
                self.attempts.popitem(last=False)
        account = self.accounts.get(username) if username else None
        salt,digest = account.verifier if account else (self.salt,self.password_hash)
        verified = hmac.compare_digest(password_digest(password,salt),digest)
        if not verified or account is None:
            return None, 401
        token = secrets.token_hex(32)
        with self.lock:
            while len(self.sessions) >= 16:
                self.sessions.popitem(last=False)
            self.sessions[token] = (now + HOURS, peer, OrderedDict(), account, SessionHistory(), {})
        return token, 204

    def _session(self, token, peer):
        if self.stopping.is_set():
            return None
        entry = self.sessions.get(token)
        if entry and (entry[0] <= time.monotonic()
                      or entry[3] is None or self.accounts.get(entry[3].username) is not entry[3]):
            self.sessions.pop(token)
            return None
        if entry and entry[1] == peer:
            return entry
        return None

    def session(self, token, peer):
        with self.lock:
            entry = self._session(token, peer)
            return entry[2] if entry is not None else None

    def forget(self, token):
        with self.lock:
            self.sessions.pop(token, None)
        with self.draw_lock:
            self.reservations = {k:v for k,v in self.reservations.items() if v[0]!=token}

    def authorization(self, token, peer):
        with self.lock:
            entry = self._session(token, peer)
            if entry is None:
                return None, 'view'
            account = entry[3]
            return entry[2], account.permission

    def viewer(self, token, peer):
        with self.lock:
            entry = self._session(token,peer)
            if not entry:
                return None
            account = entry[3]
            if account.permission == 'guest':
                return 'guest:' + hashlib.sha256(token.encode()).hexdigest()
            return 'lan:' + hashlib.sha256(account.username.encode() + account.verifier[0]).hexdigest()

    def rating_permission(self, token, peer):
        return self.authorization(token, peer)[1]


class ShareHandler(BaseHTTPRequestHandler):
    server_version = 'StashRat'
    sys_version = ''

    def log_message(self, *_):
        pass

    def reply(self, status, body=b'', content_type='application/json', *, size=None, extra=None):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body) if size is None else size))
        self.send_header('Cache-Control','no-store')
        self.send_header('Referrer-Policy','no-referrer')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Content-Security-Policy',"default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; manifest-src 'self'; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        for key,value in (extra or {}).items():
            self.send_header(key,value)
        self.end_headers()
        if body and self.command != 'HEAD':
            self.wfile.write(body)

    def json_reply(self, status, data):
        self.reply(status, json.dumps(data, ensure_ascii=False).encode('utf-8'),
                   'application/json; charset=utf-8')

    def _session_json(self, grants, data):
        # Projection and ticket issuance can outlive a login or an account change.
        if not self.session_active(grants):
            return self.reply(401)
        return self.json_reply(200, data)

    def _valid_host(self):
        hosts = self.headers.get_all('Host') or []
        return hosts == [self.server.host] and not self.server.stopping.is_set()

    def _token(self):
        try:
            c = cookies.SimpleCookie()
            c.load(self.headers.get('Cookie',''))
            item = c.get(self.server.cookie_name)
            return item.value if item and re.fullmatch('[a-f0-9]{64}', item.value) else ''
        except cookies.CookieError:
            return ''

    def _session_cookie(self, value, *, expire=False):
        age = '; Max-Age=0' if expire else ''
        secure = '; Secure' if self.server.tls else ''
        return f'{self.server.cookie_name}={value}{age}; Path=/; HttpOnly; SameSite=Strict{secure}'

    def do_POST(self):
        if not self._valid_host() or self.headers.get_all('Origin') != [self.server.origin]:
            return self.reply(403)
        if self.path == '/api/logout':
            self.server.forget(self._token())
            return self.reply(204, extra={'Set-Cookie': self._session_cookie('', expire=True)})
        if self.path not in ('/api/login', RATING_POST_ROUTE, '/api/view', '/api/resume'):
            return self.reply(404)
        try:
            size = int(self.headers.get('Content-Length','0'))
            if not 0 < size <= 2048 or self.headers.get_content_type() != 'application/json':
                raise ValueError
            payload = json.loads(self.rfile.read(size))
            if not isinstance(payload, dict):
                raise ValueError
            if self.path == '/api/resume':
                return self.post_resume(payload)
            if self.path == '/api/view':
                return self.post_view(payload)
            if self.path != '/api/login':
                return self.post_rating(payload)
            password = payload.get('password')
            supplied_name = payload.get('username','')
            username = self.server.accounts.normalize(supplied_name) if supplied_name else None
            if not isinstance(supplied_name,str) or not isinstance(password,str) or not 1 <= len(password) <= 128:
                raise ValueError
            password.encode('utf-8')
        except (ValueError, OSError):
            return self.reply(400)
        token, status = self.server.login(self.client_address[0], password, username)
        if not token:
            return self.reply(status)
        self.server.forget(self._token())
        self.reply(204, extra={'Set-Cookie': self._session_cookie(token)})

    def post_resume(self,payload):
        token,peer = self._token(),self.client_address[0]
        grants,permission = self.server.authorization(token,peer)
        if grants is None:
            return self.reply(401)
        catalog = self.server.catalog
        if permission=='guest' or not getattr(catalog,'store',None):
            return self.reply(403)
        viewer = self.server.viewer(token,peer)
        ticket = payload.get('ticket')
        if not isinstance(ticket,str):
            return self.reply(400)
        with self.server.lock:
            grant = grants.get(ticket)
        if not grant:
            return self.reply(404)
        library,access = grant
        root = self.server.selected.get(library)
        if (access.kind not in ('comic','video') or access.feed or not root
                or not self.grant_visible(library,access,root)):
            return self.reply(404)
        if access.kind=='comic':
            if not catalog.remember_reading():
                return self.reply(403)
            pages = catalog.comic_manifest(library,access,root)
            if not pages:
                return self.reply(404)
            limit = len(pages)
        else:
            if not self._visible_video(library,access):
                return self.reply(404)
            limit = 2**31
        position = payload.get('position')
        write = set(payload)=={'ticket','position','revision'}
        if (write and (type(position) is not int or not 0 <= position < limit
                       or type(payload['revision']) is not str)) or (not write and set(payload)!={'ticket'}):
            return self.reply(400)
        key = (viewer,library,access.kind,access.public_id)
        store = catalog.store
        with store.lock,store.db as db:
            if not viewer or not self.session_active(grants) or grants.get(ticket)!=grant:
                return self.reply(401)
            current,revision = db.execute("""SELECT position,revision FROM lan_resume
                WHERE viewer=? AND library=? AND kind=? AND media=?""",key).fetchone() or (None,'')
            if write and payload['revision']==revision:
                current,revision = position,secrets.token_hex(16)
                db.execute("INSERT OR REPLACE INTO lan_resume VALUES(?,?,?,?,?,?)",(*key,current,revision))
            elif write:
                revision = None
        if revision is None:
            return self.reply(409)
        return self._session_json(grants,dict(position=current,revision=revision))

    def post_view(self, payload):
        token, peer = self._token(), self.client_address[0]
        grants, permission = self.server.authorization(token,peer)
        if grants is None:
            return self.reply(401)
        viewer, history = self.server.history(token,peer)
        if len(payload)==1 and (payload.get('clear') is True or payload.get('release') is True):
            with self.server.draw_lock:
                if 'clear' in payload:
                    history.clear(viewer)
                self.server.reservations = {k:v for k,v in self.server.reservations.items()
                                            if v[0] != token}
            return self.reply(204)
        ticket = payload.get('ticket')
        if not isinstance(ticket,str) or type(payload.get('watched')) is not bool:
            return self.reply(400)
        with self.server.lock:
            grant = grants.get(ticket)
        if not grant or grant[1].kind != 'video' or (permission == 'guest' and not grant[1].feed):
            return self.reply(404)
        library, access = grant
        catalog = self.server.catalog
        if not self.grant_visible(library,access,self.server.selected[library]) or not self._visible_video(library,access):
            return self.reply(404)
        key = catalog.watch_key(access) if hasattr(catalog,'watch_key') else access.public_id
        with self.server.draw_lock:
            if not self.session_active(grants):
                return self.reply(401)
            history.observe(viewer,key,payload['watched'],self.server.scope if access.feed else None)
            lease = self.server.reservations.get((viewer,key))
            if lease and lease[0] == token:
                self.server.reservations.pop((viewer,key))
        return self.reply(204)

    def post_rating(self, payload):
        token, peer = self._token(), self.client_address[0]
        grants,permission = self.server.authorization(token, peer)
        if grants is None:
            return self.reply(401)
        if 'undo' in payload:
            return self.undo_rating(token, peer, payload)
        ticket = payload.get('ticket')
        writing = 'score' in payload
        if permission == 'guest':
            return self.reply(403)
        score = payload.get('score')
        if writing and (permission in ('view','guest') or type(score) is int and score == 0 and permission != 'trash'):
            return self.reply(403)
        if (not isinstance(ticket, str) or not re.fullmatch('[a-f0-9]{48}', ticket)
                or writing and (type(score) is not int or not 0 <= score <= 5)):
            return self.reply(400)
        with self.server.lock:
            grant = grants.get(ticket)
        if not grant or not grant[1].feed or grant[1].kind != 'video':
            return self.reply(404)
        library, access = grant
        root = self.server.selected.get(library)
        catalog = self.server.catalog
        try:
            if root is None or not self.grant_visible(library, access, root):
                return self.reply(404)
            available = catalog.file(library, access, root)
            if writing and not available:
                return self.reply(404)
            current = self.rating_description(library, access)
            if current is None:
                return self.reply(404)
            # Authorize immediately before the action, but do not hold the
            # LAN lock across the desktop storage guard (stop/revoke may be
            # called by the desktop while its own lock is held).
            permission = self.server.rating_permission(token, peer)
            allowed = permission in ('rate','trash') and (score != 0 or permission == 'trash')
            if writing and allowed and current and current.get('rating') != 0:
                def authorize():
                    live = self.server.rating_permission(token, peer)
                    return live in ('rate','trash') and (score != 0 or live == 'trash')
                if isinstance(catalog, ShareCatalog):
                    current = catalog.set_rating(library, access, score, authorize=authorize)
                else:
                    current = catalog.set_rating(library, access, score)
        except PermissionError:
            return self.reply(403)
        except (OSError, ValueError, KeyError):
            return self.reply(404)
        if not writing:
            status = {'permission':permission, 'excluded':not available or current.get('rating') == 0}
            if allowed and current:
                status['rating'] = current.get('rating')
            return self._session_json(grants, status)
        if not allowed:
            return self.reply(403)
        if not current or current.get('rating') == 0 and score != 0:
            return self.reply(404)
        result = {'rating':current.get('rating')}
        if score == 0 and current.get('trash_id'):
            with self.server.lock:
                session = self.server._session(token, peer)
                if not session or session[3].permission != 'trash':
                    return self.reply(403)
                undo = secrets.token_hex(24)
                session[5].clear()
                session[5][undo] = (library, root, current['trash_id'])
                result['undo'] = undo
        return self._session_json(grants, result)

    def undo_rating(self, token, peer, payload):
        undo = payload['undo']
        if len(payload) != 1 or not isinstance(undo,str) or not re.fullmatch('[a-f0-9]{48}',undo):
            return self.reply(400)
        with self.server.lock:
            session = self.server._session(token,peer)
            action = session[5].get(undo) if session and session[3].permission == 'trash' else None
        if not action:
            return self.reply(403)
        library, root, identifier = action
        catalog = self.server.catalog
        def authorized():
            with self.server.lock:
                active = self.server._session(token,peer)
                valid = (active is session and active[3].permission == 'trash'
                         and active[5].get(undo) == action and self.server.selected.get(library) == root)
            return valid and catalog.manager.get(library)['path'] == root
        try:
            catalog.store.video_ratings.restore(identifier, authorize=authorized)
        except PermissionError:
            return self.reply(403)
        except (ValueError,KeyError,OSError):
            return self.reply(409)
        with self.server.lock:
            session[5].pop(undo,None)
        return self.reply(204)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        if not self._valid_host():
            return self.reply(403)
        try:
            self.dispatch()
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass

    def dispatch(self):
        parts = urlsplit(self.path)
        if not self.path.startswith('/') or parts.netloc:
            return self.reply(404)
        if parts.path in ASSETS and not parts.query:
            asset = self.server.web_bundle.get(parts.path)
            if asset is None:
                return self.reply(404)
            data, mime = asset
            if self.command == 'GET' and parts.path == '/':
                self.server.record_home_visit(self.client_address[0])
            return self.reply(200,data,mime)
        media = MEDIA_ROUTE.fullmatch(parts.path)
        comic = COMIC_ROUTE.fullmatch(parts.path)
        if parts.path not in API_ROUTES and not media and not comic:
            return self.reply(404)
        grants,permission = self.server.authorization(self._token(), self.client_address[0])
        if grants is None:
            return self.reply(401)
        if parts.path == RATING_SESSION_ROUTE:
            viewer = self.server.viewer(self._token(), self.client_address[0])
            if viewer is None:
                return self.reply(401)
            revision = getattr(getattr(self.server.catalog,'store',None),'files_revision',0)
            return self.reply(200,json.dumps({'permission':permission}).encode(),
                              extra={'X-StashRat-Profile':viewer,'X-StashRat-Files':str(revision)})
        if permission == 'guest' and parts.path != '/api/random-videos' and not (media and not media.group(2)):
            return self.reply(403)
        catalog = self.server.catalog
        active = {lib['id']:lib for lib in catalog.libraries()
                  if lib['id'] in self.server.selected and lib.get('root') == self.server.selected[lib['id']]}
        libs = [{'id':lib['id'], 'name':lib['name']} for lib in active.values()]
        if parts.path == '/api/libraries':
            if parts.query == 'view=cards':
                for card in libs:
                    lib = active[card['id']]
                    root = lib.get('root')
                    if lib.get('comic'):
                        card['comic'] = True
                    if lib.get('emoji'):
                        card['emoji'] = lib['emoji']
                    cover = lib.get('cover')
                    if isinstance(cover, dict) and cover.get('kind') == 'image':
                        card['cover'] = '/api/library-cover?' + urlencode({'library':card['id']})
                    try:
                        counts = catalog.summary({card['id']:root})
                    except (OSError, ValueError):
                        continue
                    card['counts'] = {key:counts[key] for key in ('video_count','image_count','comic_count')
                                      if key in counts}
            return self._session_json(grants, libs)
        if parts.path == '/api/library-cover':
            try:
                params = parse_qs(parts.query, max_num_fields=1)
                library = params['library'][0]
            except (KeyError, ValueError):
                return self.reply(404)
            if library not in active or not hasattr(catalog, 'library_cover'):
                return self.reply(404)
            data = catalog.library_cover(library, active[library].get('root'))
            if not data or not self.session_active(grants):
                return self.reply(404)
            return self.reply(200, data, 'image/jpeg')
        if parts.path == '/api/overview':
            recent = []
            for key, lib in active.items():
                try:
                    entries,_,_ = catalog.page(key,'all','',0,lib.get('root'))
                    recent.extend((key, item) for item in entries[:8])
                except (ValueError, OSError):
                    continue
            recent.sort(key=lambda pair: pair[1].added_at,reverse=True)
            recent = self.dedup(recent)[:8]
            return self._session_json(grants, {'recent':self.grant_items(grants,recent),
                                       'stats':catalog.summary({k:v.get('root') for k,v in active.items()})})
        if parts.path == '/api/random-videos':
            try:
                params = parse_qs(parts.query,max_num_fields=64)
            except ValueError:
                return self.reply(400)
            token = self._token()
            try:
                viewer, history = self.server.history(token,self.client_address[0])
                limit = int(params.get('limit',[FEED_BATCH_MAX])[0])
                if not 1 <= limit <= FEED_BATCH_MAX:
                    raise ValueError
            except ValueError:
                return self.reply(400)
            pool = self.server.random_pool()
            managed = params.get('queue') == ['1']
            grouped, ids = {}, {}
            live = catalog.feed_scores() if hasattr(catalog,'feed_scores') else {}
            for key,item,identity,rating_key in pool:
                if key not in active:
                    continue
                score = live.get(rating_key)
                if score == 0:
                    continue
                ids[item.public_id] = identity
                grouped.setdefault(identity,[]).append((key,item,score))
            scores = {ident:max((c[2] for c in group),key=lambda s: UNRATED_WEIGHT if s is None else s)
                      for ident,group in grouped.items()}

            def emit(candidate):
                key, item, _ = candidate
                data = self.rating_description(key, item)
                if data is None or data.get('rating') == 0:
                    return None
                try:
                    if not catalog.file(key, item, active[key].get('root')):
                        return None
                except (ValueError, OSError, KeyError):
                    return None
                granted = self.grant_items(grants, [(key, item)])
                if not granted:
                    return None
                result = granted[0]
                # Only include the same attribution available to library readers.
                if permission != 'guest' and item.source:
                    result.update(source=item.source, author=item.author)
                if permission in ('rate','trash') and data:
                    result['rating'] = data.get('rating')
                return result

            items = []
            excluded = {ids.get(i,i) for i in params.get('exclude',[])}
            with self.server.draw_lock:
                now = time.monotonic()
                leases = self.server.reservations
                for k,(_,expires) in list(leases.items()):
                    if expires <= now:
                        del leases[k]
                held = {key for owner,key in leases if owner == viewer}
                while len(items)<limit and scores:
                    keys = draw(history,viewer,self.server.scope,scores,limit-len(items),
                                reserved=held,exclude=excluded)
                    if not keys:
                        break
                    for identity in keys:
                        result = None
                        for candidate in grouped[identity]:
                            result = emit(candidate)
                            if result:
                                break
                        if result is None:
                            scores.pop(identity)
                            continue
                        items.append(result)
                        held.add(identity)
                        if managed:
                            leases[viewer,identity] = (token,now+RESERVATION_SECONDS)
                    if len(keys) and all(k in held for k in keys):
                        break
            if not self.session_active(grants):
                return self.reply(401)
            if permission == 'guest':
                for item in items:
                    item.pop('cover',None)
                    item['title'] = '视频'
            return self.json_reply(200,{'items':items, 'permission':permission,
                                        'single':len(scores)==1, 'rating_checks':hasattr(catalog,'describe_rating')})
        if parts.path == '/api/items':
            try:
                params = parse_qs(parts.query,max_num_fields=10)
                library = params.get('library',[''])[0]
                kind = params.get('kind',['all'])[0]
                q = params.get('q',[''])[0][:160]
                offset = int(params.get('offset',['0'])[0])
                if kind not in ('all','image','video','comic') or not 0 <= offset <= MAX_BROWSE_OFFSET:
                    raise ValueError
            except ValueError:
                return self.reply(400)
            if library not in {lib['id'] for lib in libs}:
                return self.reply(404)
            try:
                catalog = self.server.catalog
                root = self.server.selected[library]
                if params.get('view') == ['folders']:
                    folders = catalog.directories(library, root)
                    return self._session_json(grants, {'folders':folders})
                if params.get('view') == ['cards'] and hasattr(catalog, 'browse_cards'):
                    options = {}
                    if params.get('folder'):
                        options = dict(folder=params['folder'][0], recursive=params.get('recursive') != ['0'])
                    if 'sort' in params or 'direction' in params:
                        sorting = CardSort(params.get('sort',['added'])[0],params.get('direction',['desc'])[0])
                        options['sorting'] = sorting
                        if sorting.field == 'read':
                            history = json.loads(self.headers.get('X-StashRat-Read','{}'))
                            if not isinstance(history,dict) or len(history)>1000 or not all(
                                re.fullmatch('[0-9a-f]{32}',key) and type(value) is int and 0 < value < 10**11
                                for key,value in history.items()):
                                raise ValueError
                            options['history'] = history
                    cards, next_offset = catalog.browse_cards(library, kind, q, offset, root, **options)
                    if not self.session_active(grants):
                        return self.reply(401)
                    result = []
                    for card in cards:
                        media = self.grant_items(grants,((library,item) for item in card.media))
                        if media:
                            result.append({'id':card.public_id,'source':card.source,'author':card.author,
                                           'body':card.body,'media':media})
                            if getattr(card,'sort_info',None):
                                result[-1]['sort_info'] = card.sort_info
                    return self._session_json(grants, {'cards':result,'offset':offset,'limit':PAGE_SIZE,
                                                 'next_offset':next_offset})
                if hasattr(catalog, 'browse_page'):
                    entries, next_offset = catalog.browse_page(library, kind, q, offset, root)
                    pagination = {'next_offset':next_offset}
                else:  # Simple catalogs used by integration fixtures.
                    entries, total, offset = catalog.page(library, kind, q, offset, root)
                    pagination = {'next_offset':offset+PAGE_SIZE if offset+PAGE_SIZE < total else None,
                                  'total':total}
            except (ValueError,OSError,RecursionError):
                return self.reply(404)
            result = self.grant_items(grants,((library,item) for item in entries))
            return self._session_json(grants, {'items':result,'offset':offset,'limit':PAGE_SIZE,**pagination})
        if parts.query:
            return self.reply(404)
        match = comic or media
        ticket = match.group(1)
        with self.server.lock:
            grant = grants.get(ticket)
        if not grant or grant[0] not in active or (grant[1].kind == 'comic') != bool(comic):
            return self.reply(404)
        if permission == 'guest' and not grant[1].feed:
            return self.reply(403)
        root = self.server.selected[grant[0]]
        if not self.grant_visible(*grant, root) or (grant[1].kind == 'video'
                and not self._visible_video(*grant)):
            return self.reply(404)
        if comic:
            return self.serve_comic(grant, root, ticket, comic.group(2), grants)
        if media.group(2):
            if grant[1].kind != 'video':
                return self.reply(404)
            data = catalog.video_thumbnail(*grant,root)
            if not data or not self.session_active(grants) or not self.grant_visible(*grant, root):
                return self.reply(404)
            return self.reply(200,data,'image/jpeg')
        file = catalog.file(*grant, root)
        if not file:
            return self.reply(404)
        self.stream(*file, grants, grant=grant)

    def rating_description(self, library, access):
        catalog = self.server.catalog
        if not hasattr(catalog, 'describe_rating'):
            return {}
        try:
            return catalog.describe_rating(library, access) or {}
        except (OSError, ValueError, KeyError):
            # A missing or reassigned attachment is distinct from an unrated one.
            return None

    def _visible_video(self, library, access):
        description = self.rating_description(library, access)
        return description is not None and description.get('rating') != 0

    @staticmethod
    def dedup(entries):
        seen = set()
        result = []
        for library, access in entries:
            if access.public_id not in seen:
                seen.add(access.public_id)
                result.append((library, access))
        return result

    def grant_visible(self, library, access, root):
        # Minimal synthetic HTTP fixtures need no persistent catalog.
        catalog = self.server.catalog
        return not hasattr(catalog, 'grant_visible') or catalog.grant_visible(library, access, root)

    def grant_items(self, grants, entries):
        result = []
        # Read visibility outside the session lock. Never mint a usable ticket
        # for a card recycled between catalog projection and serialization.
        available = [(library, access) for library, access in entries
                     if self.grant_visible(library, access, self.server.selected[library])
                     and (access.kind != 'video' or self._visible_video(library, access))]
        with self.server.lock:
            for library, access in available:
                ticket = secrets.token_hex(24)
                grants[ticket] = (library, access)
                if len(grants) > 2048:
                    grants.popitem(last=False)
                comic = access.kind == 'comic'
                url = ('/comic/' if comic else '/media/')+ticket
                item = {'id':access.public_id,'title':access.title,'kind':access.kind,'url':url}
                if comic:
                    item['cover'] = url+'/cover'
                elif access.kind == 'video':
                    item['cover'] = url+'/thumb'
                result.append(item)
        return result

    def session_active(self, grants):
        return (not self.server.stopping.is_set()
                and self.server.session(self._token(), self.client_address[0]) is grants)

    def serve_comic(self, grant, root, ticket, target, grants):
        catalog = self.server.catalog
        try:
            pages = catalog.comic_manifest(*grant, root)
            if not pages or not self.session_active(grants) or not self.grant_visible(*grant, root):
                return self.reply(404)
            if target is None:
                manifest = {'id':grant[1].public_id,'title':grant[1].title,
                            'pages':[{'url':f'/comic/{ticket}/{i}'} for i in range(len(pages))]}
                if hasattr(catalog,'remember_reading') and not catalog.remember_reading():
                    manifest['remember'] = False
                return self.json_reply(200,manifest)
            if target == 'cover':
                page = 'cover'
            elif int(target) >= len(pages):
                return self.reply(404)
            else:
                page = pages[int(target)]
            data = catalog.comic_image(*grant, root, page)
        except (OSError, ValueError, RuntimeError):
            return self.reply(404)
        if not data or not self.session_active(grants) or not self.grant_visible(*grant, root):
            return self.reply(404)
        self.reply(200,data,'image/jpeg')

    def stream(self, path, mime, grants, *, grant=None):
        def active():
            return self.session_active(grants) and (grant is None
                   or self.grant_visible(*grant, self.server.selected[grant[0]]))
        try:
            previous = path.stat()
            file = path.open('rb')
        except OSError:
            return self.reply(404)
        with file:
            info = os.fstat(file.fileno())
            if (signature(previous) != signature(info) or not stat.S_ISREG(info.st_mode)
                    or info.st_size <= 0):
                return self.reply(404)
            try:
                if selected_path(path) != path or signature(path.stat()) != signature(info):
                    return self.reply(404)
            except (OSError, ValueError):
                return self.reply(404)
            size = info.st_size
            headers = {'Accept-Ranges':'bytes','Content-Disposition':'inline'}
            header = self.headers.get('Range')
            if header is not None:
                try:
                    start, end = parse_range(header, size)
                except ValueError:
                    return self.reply(416, extra={'Content-Range': f'bytes */{size}'})
                status = 206
                headers['Content-Range'] = f'bytes {start}-{end}/{size}'
            else:
                status, start, end = 200, 0, size-1
            remaining = end-start+1
            if not active():
                return self.reply(404)
            self.reply(status, content_type=mime, size=remaining, extra=headers)
            if self.command == 'HEAD':
                return
            file.seek(start)
            buffer = memoryview(bytearray(min(STREAM_CHUNK_BYTES, remaining)))
            while remaining:
                if not active():
                    return
                with playback_read(path):
                    count = file.readinto(buffer[:remaining])
                if not count:
                    return
                self.wfile.write(buffer[:count])
                remaining -= count
