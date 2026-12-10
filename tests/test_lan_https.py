from contextlib import closing
import http.client
import json
from pathlib import Path
import plistlib
import ssl
import tempfile
import unittest
from unittest.mock import patch

from local_video.services.lan_share import LanShare


class Catalog:
    def libraries(self):
        return [{'id': 'fixture', 'root': 'synthetic', 'name': 'Synthetic fixture'}]


class LanHttpsTest(unittest.TestCase):
    def test_each_application_directory_has_its_own_root_and_exports_only_the_certificate(self):
        from local_video.services.lan_https import prepare_https

        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp)
            roots = []
            for name in ('install-a', 'install-b'):
                _, exported = prepare_https(data / name, '127.0.0.1')
                root = Path(exported['android']).read_bytes()
                self.assertEqual(Path(exported['android']).parent, (data / name / 'lan-https-trust'))
                self.assertCountEqual([entry.name for entry in Path(exported['android']).parent.iterdir()],
                                      ['StashRat-LAN-CA.cer', 'StashRat-LAN-CA.mobileconfig'])
                roots.append(root)
            self.assertNotEqual(*roots)

    def test_trusted_https_login_and_http_rollback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            share = LanShare(Catalog(), addresses=lambda: ['127.0.0.1'],
                             password_path=root / 'profile.json')
            self.addCleanup(share.stop)
            share.save_rating_account(dict(username='fixture', password='fixture-password',
                                           permission='view'))
            params = dict(address='127.0.0.1', port=0, library_ids=['fixture'])
            started = share.start(dict(params, https=True))
            self.assertTrue(started['url'].startswith('https://'))
            self.assertTrue(started['saved_config']['https'])
            files = started['https_trust']
            ca = Path(files['android'])
            with Path(files['iphone']).open('rb') as stream:
                profile = plistlib.load(stream)
            self.assertEqual([item['PayloadType'] for item in profile['PayloadContent']],
                             ['com.apple.security.root'])
            self.assertEqual(profile['PayloadContent'][0]['PayloadContent'], ca.read_bytes())
            self.assertNotIn(b'PRIVATE KEY', ca.read_bytes())

            port = share.server.server_port
            with closing(http.client.HTTPSConnection('127.0.0.1', port, timeout=2)) as client:
                with self.assertRaises(ssl.SSLCertVerificationError):
                    client.request('GET', '/')
            with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=2)) as client:
                client.request('GET', '/')
                with self.assertRaises((OSError, http.client.HTTPException)):
                    client.getresponse()
            trusted = ssl.create_default_context(cadata=ca.read_bytes())
            with closing(http.client.HTTPSConnection('127.0.0.1', port,
                                                       context=trusted, timeout=2)) as client:
                client.request('GET', '/')
                reply = client.getresponse()
                self.assertEqual(reply.status, 200)
                reply.read()
                headers = {'Content-Type': 'application/json'}
                login = json.dumps(dict(username='fixture', password='fixture-password'))
                client.request('POST', '/api/login', login,
                               headers | {'Origin': 'http://' + share.server.host})
                reply = client.getresponse()
                self.assertEqual(reply.status, 403)
                reply.read()
                client.request('POST', '/api/login', login,
                               headers | {'Origin': 'https://' + share.server.host})
                reply = client.getresponse()
                self.assertEqual(reply.status, 204)
                cookie = reply.getheader('Set-Cookie')
                self.assertIn('; Secure', cookie)
                self.assertIn('; HttpOnly', cookie)
                reply.read()
                client.request('GET', '/api/libraries', headers={'Cookie': cookie.split(';')[0]})
                reply = client.getresponse()
                self.assertEqual(reply.status, 200)
                reply.read()
            share.stop()
            self.assertTrue(share.quick_start()['url'].startswith('https://'))
            self.assertEqual(ca.read_bytes(), profile['PayloadContent'][0]['PayloadContent'])
            share.stop()
            status = share.start(params)
            self.assertTrue(status['url'].startswith('http://'))
            self.assertFalse(status['saved_config'].get('https', False))
            share.stop()

    def test_https_initialization_error_never_starts_http_or_rewrites_preference(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'profile.json'
            share = LanShare(Catalog(), addresses=lambda: ['127.0.0.1'], password_path=path)
            self.addCleanup(share.stop)
            share.start(dict(address='127.0.0.1', port=0, library_ids=['fixture'], https=True))
            share.stop()
            config = path.read_bytes()
            with patch('local_video.services.lan_share.prepare_https', side_effect=OSError('fixture')):
                with self.assertRaisesRegex(ValueError, 'HTTPS'):
                    share.quick_start()
            self.assertFalse(share.status()['running'])
            self.assertEqual(path.read_bytes(), config)
