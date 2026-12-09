# SPDX-License-Identifier: GPL-2.0-only
"""Isolated, opt-in media sharing. This server never imports the desktop bridge."""
from collections import OrderedDict
from dataclasses import dataclass
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import ip_address, ip_network
from pathlib import Path
import hashlib
import hmac
import json
import os
import re
import secrets
import socket
import stat
import threading
import time
from urllib.parse import parse_qs, urlsplit

from ..archive import original_path
from ..local_import_files import selected_path
from .playback import parse_range, signature, VIDEO_TYPES

NETWORKS = tuple(ip_network(net) for net in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'))
MEDIA_TYPES = {**VIDEO_TYPES, '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png',
               '.gif':'image/gif', '.webp':'image/webp', '.avif':'image/avif', '.bmp':'image/bmp'}
WEB_ROOT = Path(__file__).resolve().parents[1] / 'web' / 'lan'
if not WEB_ROOT.is_dir():
    WEB_ROOT = Path(__file__).resolve().parents[2] / 'frontend' / 'public' / 'lan'
ASSETS = {'/': ('index.html', 'text/html'), '/share.css': ('share.css', 'text/css'),
          '/share.js': ('share.js', 'text/javascript')}
COOKIE = 'stashrat_lan_session'
PAGE_SIZE = 24
HOURS = 12 * 3600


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


@dataclass(frozen=True)
class MediaAccess:
    identity: object
    kind: str
    title: str


class ShareCatalog:
    """Project only catalogued files physically inside the explicitly shared root."""
    def __init__(self, store, libraries, collection):
        self.store, self.manager, self.collection = store, libraries, collection

    def libraries(self):
        with self.manager.lock:
            return [{'id':lib['id'], 'name':lib['name'], 'root':lib['path']} for lib in self.manager.items]

    def page(self, library, kind, query, offset, root):
        if self.manager.get(library)['path'] != root:
            raise ValueError('Library was moved')
        self.store.catalog.ensure_ready()
        # Query only the chosen library. Search only metadata this browser can see.
        page = self.store.resources.page([root], kind=kind, query=query, offset=offset,
                                         limit=PAGE_SIZE, libraries={library:root},
                                         share_titles_only=True)
        available = []
        for entry in page['resources']:
            for loc in entry['locations']:
                access = MediaAccess((loc['id'], loc.get('local_entry'), loc.get('local_location')),
                                     entry['media_type'], entry['title'][:220])
                if self.file(library, access, root) is not None:
                    available.append(access)
                    break
        return available, page['total'], page['offset']

    def file(self, library, access, expected_root):
        job, local_entry, location = access.identity
        try:
            current = self.manager.get(library)
            if current['path'] != expected_root:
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
                row = self.collection.get_location(local_entry, location) if registered else None
                if row is None or row['directory']:
                    return None
                path = Path(row['path'])
            elif job > 0:
                rows = self.store.get_many([job])
                if (not rows or rows[0]['state'] != 'completed'
                        or Path(rows[0]['output']) != root):
                    return None
                row = rows[0]
                path = Path(row['local_path']) if row.get('local_path') else original_path(row)
            else:
                with self.store.lock:
                    row = self.store.db.execute('SELECT local_path,output,state FROM model_locations WHERE id=?', (-job,)).fetchone()
                if not row or row['state'] != 'completed' or not row['local_path'] or Path(row['output']) != root:
                    return None
                path = Path(row['local_path'])
            if (not path.is_absolute() or not path.is_relative_to(root) or selected_path(path) != path
                    or not path.is_file()):
                return None
            mime = MEDIA_TYPES.get(path.suffix.lower())
            return (path, mime) if mime and mime.startswith(access.kind + '/') else None
        except (OSError, ValueError, RuntimeError):
            return None


class LanShare:
    def __init__(self, catalog, addresses=local_addresses):
        self.catalog, self.addresses = catalog, addresses
        self.server = None

    def status(self, _=None):
        server = self.server
        return {'running': server is not None, 'addresses': self.addresses(),
                'url': server.origin + '/' if server else '',
                'library_ids': list(server.selected) if server else []}

    def start(self, request):
        if self.server:
            raise ValueError('请先停止当前共享')
        address, password, port = (request[k] for k in ('address','password','port'))
        selection = tuple(dict.fromkeys(request['library_ids']))
        known = {item['id']:item.get('root') for item in self.catalog.libraries()}
        if not selection or any(item not in known for item in selection):
            raise ValueError('请至少选择一个有效的媒体库')
        if address not in self.addresses() or (port != 0 and not 1024 <= port <= 65535):
            raise ValueError('请选择本机局域网地址和有效端口')
        if not 10 <= len(password) <= 128:
            raise ValueError('访问密码须为 10 到 128 个字符')
        try:
            server = ShareServer(self.catalog, address, port, {key:known[key] for key in selection}, password)
        except OSError:
            raise ValueError('无法开启共享：地址不可用或端口被占用') from None
        worker = threading.Thread(target=server.serve_forever, kwargs={'poll_interval':.1},
                                  name='stashrat-lan', daemon=True)
        worker.start()
        self.server = server
        return self.status()

    def stop(self, _=None):
        server, self.server = self.server, None
        if server:
            server.stopping.set()
            server.shutdown()
            server.server_close()
        return self.status()


class ShareServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def __init__(self, catalog, address, port, selected, password):
        self.catalog, self.selected = catalog, selected
        self.slots = threading.BoundedSemaphore(16)
        self.lock = threading.Lock()
        self.stopping = threading.Event()
        self.sessions, self.attempts = OrderedDict(), OrderedDict()
        self.salt = secrets.token_bytes(16)
        self.password_hash = self.password_digest(password)
        # Host and Origin are pinned to this specific bound IPv4 endpoint.
        super().__init__((address, port), ShareHandler)
        self.host = f'{address}:{self.server_port}'
        self.origin = 'http://' + self.host

    def password_digest(self, password):
        return hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), self.salt, 300_000)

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
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def login(self, peer, password):
        now = time.monotonic()
        with self.lock:
            recent = [stamp for stamp in self.attempts.get(peer, []) if now-stamp < 30]
            if len(recent) >= 6:
                return None, 429
            self.attempts[peer] = recent + [now]
            self.attempts.move_to_end(peer)
            while len(self.attempts) > 256:
                self.attempts.popitem(last=False)
        if not hmac.compare_digest(self.password_digest(password), self.password_hash):
            return None, 401
        token = secrets.token_hex(32)
        with self.lock:
            while len(self.sessions) >= 16:
                self.sessions.popitem(last=False)
            self.sessions[token] = (now + HOURS, peer, OrderedDict())
        return token, 204

    def session(self, token, peer):
        with self.lock:
            entry = self.sessions.get(token)
            if entry and entry[0] <= time.monotonic():
                self.sessions.pop(token)
                return None
            if entry and entry[1] == peer:
                return entry[2]
        return None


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
        self.send_header('Content-Security-Policy',"default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        for key,value in (extra or {}).items():
            self.send_header(key,value)
        self.end_headers()
        if body and self.command != 'HEAD':
            self.wfile.write(body)

    def json_reply(self, status, data):
        self.reply(status, json.dumps(data, ensure_ascii=False).encode('utf-8'),
                   'application/json; charset=utf-8')

    def _valid_host(self):
        hosts = self.headers.get_all('Host') or []
        return hosts == [self.server.host] and not self.server.stopping.is_set()

    def _token(self):
        try:
            c = cookies.SimpleCookie()
            c.load(self.headers.get('Cookie',''))
            item = c.get(COOKIE)
            return item.value if item and re.fullmatch('[a-f0-9]{64}', item.value) else ''
        except cookies.CookieError:
            return ''

    def do_POST(self):
        if not self._valid_host() or self.headers.get_all('Origin') != [self.server.origin]:
            return self.reply(403)
        if self.path == '/api/logout':
            with self.server.lock:
                self.server.sessions.pop(self._token(), None)
            return self.reply(204, extra={'Set-Cookie': f'{COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict'})
        if self.path != '/api/login':
            return self.reply(404)
        try:
            size = int(self.headers.get('Content-Length','0'))
            if not 0 < size <= 2048 or self.headers.get_content_type() != 'application/json':
                raise ValueError
            payload = json.loads(self.rfile.read(size))
            password = payload.get('password') if isinstance(payload, dict) else None
            if not isinstance(password,str) or not 1 <= len(password) <= 128:
                raise ValueError
            password.encode('utf-8')
        except (ValueError, OSError):
            return self.reply(400)
        token, status = self.server.login(self.client_address[0], password)
        if not token:
            return self.reply(status)
        with self.server.lock:
            self.server.sessions.pop(self._token(), None)
        self.reply(204, extra={'Set-Cookie': f'{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict'})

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
            name, kind = ASSETS[parts.path]
            try:
                data = (WEB_ROOT / name).read_bytes()
            except OSError:
                return self.reply(404)
            return self.reply(200, data, kind+'; charset=utf-8')
        if parts.path not in ('/api/libraries','/api/items') and not re.fullmatch('/media/[a-f0-9]{48}',parts.path):
            return self.reply(404)
        grants = self.server.session(self._token(), self.client_address[0])
        if grants is None:
            return self.reply(401)
        libs = [{'id':lib['id'], 'name':lib['name']} for lib in self.server.catalog.libraries()
                if lib['id'] in self.server.selected and lib.get('root') == self.server.selected[lib['id']]]
        if parts.path == '/api/libraries':
            return self.json_reply(200, libs)
        if parts.path == '/api/items':
            try:
                params = parse_qs(parts.query,max_num_fields=10)
                library = params.get('library',[''])[0]
                kind = params.get('kind',['all'])[0]
                q = params.get('q',[''])[0][:160]
                offset = int(params.get('offset',['0'])[0])
                if kind not in ('all','image','video') or not 0 <= offset <= 1_000_000:
                    raise ValueError
            except ValueError:
                return self.reply(400)
            if library not in {lib['id'] for lib in libs}:
                return self.reply(404)
            try:
                entries,total,offset = self.server.catalog.page(library,kind,q,offset,self.server.selected[library])
            except (ValueError,OSError):
                return self.reply(404)
            result = []
            with self.server.lock:
                for access in entries:
                    ticket = secrets.token_hex(24)
                    grants[ticket] = (library, access)
                    if len(grants) > 2048:
                        grants.popitem(last=False)
                    result.append({'title':access.title,'kind':access.kind,'url':'/media/'+ticket})
            return self.json_reply(200, {'items':result,'total':total,'offset':offset,'limit':PAGE_SIZE})
        if parts.query:
            return self.reply(404)
        with self.server.lock:
            grant = grants.get(parts.path.split('/')[-1])
        if not grant or grant[0] not in {lib['id'] for lib in libs}:
            return self.reply(404)
        file = self.server.catalog.file(*grant, self.server.selected[grant[0]])
        if not file:
            return self.reply(404)
        self.stream(*file, grants)

    def stream(self, path, mime, grants):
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
            self.reply(status, content_type=mime, size=remaining, extra=headers)
            if self.command == 'HEAD':
                return
            file.seek(start)
            while remaining and not self.server.stopping.is_set():
                if self.server.session(self._token(), self.client_address[0]) is not grants:
                    return
                block = file.read(min(256 * 1024, remaining))
                if not block:
                    return
                self.wfile.write(block)
                remaining -= len(block)
