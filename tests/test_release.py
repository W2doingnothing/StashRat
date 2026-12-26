import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('release_tools', Path(__file__).resolve().parent.parent / 'scripts/prepare-release.py')
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseTests(unittest.TestCase):
    def test_installer_uses_same_stage_as_zip_and_requires_compiler_success(self):
        with patch.dict(release.os.environ, {'STASHRAT_ISCC': 'ISCC.exe'}), \
                patch.object(release.subprocess, 'run') as run:
            release.build_installer(Path('fixture dir'), Path('out'))
            self.assertIn('/DStage=fixture dir', run.call_args.args[0])
            self.assertTrue(run.call_args.kwargs['check'])
            self.assertIn('windows-x64-setup.exe', release.RELEASE_SUFFIXES)
            self.assertIn('windows-x64.zip', release.RELEASE_SUFFIXES)

    def test_release_rejects_modified_sources_before_packaging(self):
        import zipfile
        with tempfile.TemporaryDirectory() as tmp, patch.object(release, 'ROOT', Path(tmp)):
            out = Path(tmp)
            (out / 'requirements-local-video-lock.txt').write_text('sample==1\n')
            with zipfile.ZipFile(out / f'{release.RELEASE_NAME}-third-party-sources.zip','w') as z:
                z.writestr('SOURCES.json','[{"name":"sample","version":"1","file":"a","sha256":"bad"}]')
                z.writestr('a', 'changed')
            with self.assertRaisesRegex(RuntimeError, 'hash mismatch'):
                release.verify_sources(out)

    def test_release_rejects_stale_versions_and_unreleased_notes(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(release, 'ROOT', Path(tmp)), \
                patch.object(release, 'require_clean'), patch.object(release, 'verify_dependencies'), \
                patch.object(release, '__version__', '1.0.0'), patch.object(release.sys, 'platform', 'win32'), \
                patch.object(release.sys, 'version_info', (3, 14, 11)):
            front = Path(tmp) / 'frontend'
            front.mkdir()
            (front / 'package.json').write_text('{"version":"1.0.0"}')
            lock = front / 'package-lock.json'
            lock.write_text('{"version":"1.0.0","packages":{"":{"version":"0.9.0"}}}')
            with self.assertRaisesRegex(RuntimeError, 'versions'):
                release.verify_release()
            lock.write_text(lock.read_text().replace('0.9.0', '1.0.0'))
            notes = Path(tmp) / 'CHANGELOG.md'
            notes.write_text('## Unreleased')
            with self.assertRaisesRegex(RuntimeError, 'CHANGELOG'):
                release.verify_release()
            notes.write_text('## 1.0.0 - 2026-12-26')
            release.verify_release()

    def test_dirty_or_stale_build_cannot_be_packaged_as_current_source(self):
        good = {'commit': 'abc', 'version': '0.3.2', 'clean': True, 'artifacts': {'app.exe': 'hash'}}
        release.validate_build_info(good, 'abc', '0.3.2', {'app.exe': 'hash'})
        for changed in ({'clean': False}, {'commit': 'old'}, {'version': 'old'}, {'artifacts': {'app.exe': 'tampered'}}):
            with self.assertRaises(RuntimeError):
                release.validate_build_info({**good, **changed}, 'abc', '0.3.2', {'app.exe': 'hash'})

    def test_dependency_drift_blocks_release_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'requirements-local-video-lock.txt').write_text('requests==2.32.5\n', encoding='utf8')
            with patch.object(release, 'ROOT', root), patch('importlib.metadata.version', return_value='9.9.9'):
                with self.assertRaises(RuntimeError):
                    release.verify_dependencies()

    def test_uncommitted_source_blocks_release_packaging(self):
        with patch.object(release.subprocess, 'check_output', return_value=b' M README.md\n'):
            with self.assertRaises(RuntimeError):
                release.require_clean()

    def test_source_zip_uses_manifest_allowlist_instead_of_whole_cache(self):
        import zipfile
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / 'cache'
            cache.mkdir()
            (cache / 'SOURCES.json').write_text('[]')
            (cache / 'expected.tar.gz').write_bytes(b'fixture')
            (cache / 'obsolete.tar.gz').write_bytes(b'old fixture')
            release.zip_sources(cache, root / 'sources.zip', [{'file': 'expected.tar.gz'}])
            with zipfile.ZipFile(root / 'sources.zip') as archive:
                self.assertEqual(set(archive.namelist()), {'SOURCES.json', 'expected.tar.gz'})
