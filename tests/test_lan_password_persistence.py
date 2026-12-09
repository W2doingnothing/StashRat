# SPDX-License-Identifier: GPL-2.0-only
"""LAN password reuse across real application service instances."""
import http.client
import json
from pathlib import Path
import socket
import tempfile
import unittest
from urllib.parse import urlsplit

from local_video.desktop_service import DesktopService


class LanPasswordPersistenceTests(unittest.TestCase):
    def test_reuse_rotate_and_keep_password_after_failed_bind(self):
        old_password = 'old-fixture-password'
        new_password = 'new-fixture-password'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root/'library').mkdir()

            def desktop():
                service = DesktopService(root/'data', root)
                service._libraries.items = [dict(id='demo', name='Demo', path=str(root/'library'))]
                service._lan_share.addresses = lambda: ['127.0.0.1']
                return service

            def start(service, password, port=0):
                return service.call('lan_share_start', dict(
                    address='127.0.0.1',port=port,library_ids=['demo'],password=password))

            def status(service):
                return service.call('lan_share_status', {})['data']

            def login(shared, password):
                parsed = urlsplit(shared['url'])
                conn = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=5)
                try:
                    conn.request('POST','/api/login',json.dumps({'password':password}),
                                 {'Origin':shared['url'].rstrip('/'),'Content-Type':'application/json'})
                    return conn.getresponse().status
                finally:
                    conn.close()

            service = desktop()
            try:
                self.assertFalse(status(service)['running'])
                self.assertFalse(status(service)['password_saved'])
                self.assertFalse(start(service, '')['ok'])
                first = start(service, old_password)
                self.assertTrue(first['ok'], first)
                self.assertTrue(first['data']['password_saved'])
                self.assertNotIn(old_password, json.dumps(first))
                self.assertEqual(login(first['data'], old_password), 204)
            finally:
                self.assertTrue(service._close())
            saved = root/'data'/'lan-share-password.json'
            self.assertNotIn(old_password.encode(), saved.read_bytes())

            service = desktop()
            try:
                self.assertFalse(status(service)['running'])
                self.assertTrue(status(service)['password_saved'])
                with socket.socket() as sock:
                    if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                    sock.bind(('127.0.0.1',0))
                    sock.listen()
                    self.assertFalse(start(service,new_password,sock.getsockname()[1])['ok'])
                reused = start(service,'')
                self.assertTrue(reused['ok'], reused)
                self.assertEqual(login(reused['data'], old_password), 204)
                self.assertEqual(login(reused['data'], new_password), 401)
                self.assertTrue(service.call('lan_share_stop', {})['ok'])
                changed = start(service,new_password)
                self.assertTrue(changed['ok'], changed)
                self.assertEqual(login(changed['data'], old_password), 401)
                self.assertEqual(login(changed['data'], new_password), 204)
            finally:
                self.assertTrue(service._close())

            service = desktop()
            try:
                self.assertFalse(status(service)['running'])
                reused = start(service,'')
                self.assertTrue(reused['ok'], reused)
                self.assertEqual(login(reused['data'], new_password), 204)
            finally:
                self.assertTrue(service._close())
