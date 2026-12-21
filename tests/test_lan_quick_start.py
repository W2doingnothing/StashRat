# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Persistence and desktop-only quick start for LAN sharing."""
import http.client
import json
from pathlib import Path
import tempfile
import unittest
from urllib.parse import urlsplit

from local_video.desktop_service import DesktopService
from local_video.services.lan_password import make_verifier


class LanQuickStartTests(unittest.TestCase):
    def test_legacy_password_migrates_and_quick_start_never_switches_scope(self):
        password = 'legacy-fixture-password'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            data = root/'data'
            data.mkdir()
            (root/'original').mkdir()
            (root/'moved').mkdir()
            saved = data/'lan-share-password.json'
            salt,digest = make_verifier(password)
            saved.write_text(json.dumps({'version':1,'salt':salt.hex(),'digest':digest.hex()}),encoding='utf8')

            def desktop():
                s = DesktopService(data, root)
                s._libraries.items = [dict(id='demo', name='Demo', path=str(root/'original'))]
                s._lan_share.addresses = lambda: ['127.0.0.1']
                return s

            def status(s):
                return s.call('lan_share_status', {})['data']

            s = desktop()
            try:
                self.assertTrue(status(s)['password_saved'])
                self.assertIsNone(status(s)['saved_config'])
                self.assertFalse(status(s)['quick_start_ready'])
                self.assertFalse(s.call('lan_share_quick_start', {})['ok'])
                started = s.call('lan_share_start', dict(
                    address='127.0.0.1',port=0,library_ids=['demo']))
                self.assertTrue(started['ok'], started)
                self.assertTrue(s.call('lan_rating_account_save', {'username':'reader','password':'reader-fixture-password',
                                                                  'permission':'view'})['ok'])
                port = urlsplit(started['data']['url']).port
                expected = dict(address='127.0.0.1',port=port,library_ids=['demo'])
                self.assertEqual(started['data']['saved_config'], expected)
                self.assertNotIn(str(root), json.dumps(started['data']))
            finally:
                self.assertTrue(s._close())

            s = desktop()
            try:
                self.assertFalse(status(s)['running'])
                self.assertEqual(status(s)['saved_config'], expected)
                self.assertTrue(status(s)['quick_start_ready'])
                s._lan_share.addresses = lambda: ['127.0.0.2']
                self.assertFalse(status(s)['quick_start_ready'])
                self.assertFalse(s.call('lan_share_quick_start', {})['ok'])
                s._lan_share.addresses = lambda: ['127.0.0.1']
                s._libraries.items[0]['path'] = str(root/'moved')
                self.assertEqual(status(s)['changed_library_ids'], ['demo'])
                self.assertFalse(status(s)['quick_start_ready'])
                self.assertFalse(s.call('lan_share_quick_start', {})['ok'])
                s._libraries.items[0]['path'] = str(root/'original')
                quick = s.call('lan_share_quick_start', {})
                self.assertTrue(quick['ok'], quick)
                self.assertEqual(quick['data']['saved_config'], expected)
                conn = http.client.HTTPConnection('127.0.0.1',port,timeout=5)
                try:
                    conn.request('POST','/api/login',json.dumps({'password':password}),
                                 {'Origin':quick['data']['url'].rstrip('/'),'Content-Type':'application/json'})
                    response = conn.getresponse()
                    self.assertEqual(response.status, 401)
                    response.read()
                    conn.request('POST','/api/login',json.dumps({'username':'reader','password':'reader-fixture-password'}),
                                 {'Origin':quick['data']['url'].rstrip('/'),'Content-Type':'application/json'})
                    self.assertEqual(conn.getresponse().status, 204)
                finally:
                    conn.close()
            finally:
                self.assertTrue(s._close())
            self.assertNotIn(password.encode(), saved.read_bytes())
