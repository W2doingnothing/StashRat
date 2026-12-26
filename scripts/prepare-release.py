# SPDX-License-Identifier: GPL-2.0-only
# Copyright (C) 2026 W2doingnothing
"""Prepare allowlisted release assets; never archive a working directory wholesale."""
import argparse
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from local_video import __version__

APP_NAME = 'StashRat'
EXECUTABLE = f'{APP_NAME}.exe'
RUNTIME_DIR = 'local-video-runtime'
RELEASE_NAME = f'{APP_NAME}-{__version__}'
RELEASE_SUFFIXES = ('windows-x64-setup.exe', 'windows-x64.zip', 'source.zip',
                    'third-party-sources.zip', 'web-sources.zip')


def verify_dependencies():
    for line in (ROOT / 'requirements-local-video-lock.txt').read_text().splitlines():
        if line and not line.startswith('#'):
            name, expected = line.split('==')
            if importlib.metadata.version(name) != expected:
                raise RuntimeError(f'Dependency differs from lock: {name}')


def require_clean():
    if subprocess.check_output(['git', '-C', str(ROOT), 'status', '--porcelain']):
        raise RuntimeError('Commit all release source changes before building/packaging')


def verify_release():
    """Check the interpreter and version metadata before touching a release directory."""
    require_clean()
    verify_dependencies()
    if sys.platform != 'win32' or sys.version_info[:3] != (3, 14, 11) or sys.maxsize <= 2**32:
        raise RuntimeError('Use the documented CPython 3.14.11 Windows x64 release environment')
    manifest = json.loads((ROOT / 'frontend/package.json').read_text(encoding='utf8'))
    lock = json.loads((ROOT / 'frontend/package-lock.json').read_text(encoding='utf8'))
    if {manifest['version'], lock['version'], lock['packages']['']['version']} != {__version__}:
        raise RuntimeError('Python, package.json and package-lock.json versions must match')
    if not any(line.startswith(f'## {__version__} ') for line in
               (ROOT / 'CHANGELOG.md').read_text(encoding='utf8').splitlines()):
        raise RuntimeError('Release is missing from CHANGELOG.md')


def artifact_hashes(built):
    files = [built / EXECUTABLE] + sorted((built / RUNTIME_DIR).rglob('*'))
    result = {}
    for path in files:
        if path.is_symlink():
            raise RuntimeError('Release artifact is a symlink')
        if path.is_file():
            result[path.relative_to(built).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
    return result


def validate_build_info(info, commit, version, hashes):
    if not info.get('clean') or info.get('commit') != commit or info.get('version') != version or info.get('artifacts') != hashes:
        raise RuntimeError('Build is dirty, stale or changed; rebuild from the current committed source')


def record_build(built):
    require_clean()
    verify_dependencies()
    commit = subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', 'HEAD']).decode().strip()
    info = {'commit': commit, 'version': __version__, 'clean': True, 'artifacts': artifact_hashes(built)}
    (built / 'build-info.json').write_text(json.dumps(info, indent=2), encoding='utf8')


def zip_tree(source, target, prefix=''):
    with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(source.rglob('*')):
            if path.is_symlink():
                raise ValueError('Release must not contain symlinks')
            if path.is_file():
                archive.write(path, prefix + path.relative_to(source).as_posix())


def zip_sources(cache, target, sources):
    with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name in ['SOURCES.json'] + [entry['file'] for entry in sources]:
            if Path(name).name != name or (cache / name).is_symlink():
                raise ValueError('Unsafe source artifact')
            archive.write(cache / name, name)


def fetch_sources():
    """Retrieve exact locked sdists from PyPI, verifying its published SHA256."""
    cache = ROOT / '.release-work' / 'third-party-sources'
    cache.mkdir(parents=True, exist_ok=True)
    sources = []
    for line in (ROOT / 'requirements-local-video-lock.txt').read_text().splitlines():
        if not line or line.startswith('#'):
            continue
        name, version = line.split('==')
        with urllib.request.urlopen(f'https://pypi.org/pypi/{name}/{version}/json', timeout=60) as response:
            data = json.load(response)
        source = next(item for item in data['urls'] if item['packagetype'] == 'sdist')
        filename = source['filename']
        if Path(filename).name != filename:
            raise ValueError('Unsafe source filename')
        target = cache / filename
        expected = source['digests']['sha256']
        if not target.exists() or hashlib.sha256(target.read_bytes()).hexdigest() != expected:
            with urllib.request.urlopen(source['url'], timeout=60) as response:
                body = response.read()
            if hashlib.sha256(body).hexdigest() != expected:
                raise ValueError('Source hash mismatch')
            target.write_bytes(body)
        sources.append({'name': name, 'version': version, 'file': filename, 'url': source['url'], 'sha256': expected})
        print(name, version, 'verified', flush=True)
    (cache / 'SOURCES.json').write_text(json.dumps(sources, indent=2), encoding='utf8')
    out = ROOT / '.release'
    out.mkdir(exist_ok=True)
    zip_sources(cache, out / f'{RELEASE_NAME}-third-party-sources.zip', sources)


def build_installer(stage, out):
    compiler = os.environ.get('STASHRAT_ISCC') or shutil.which('ISCC.exe')
    if not compiler:
        raise RuntimeError('Set STASHRAT_ISCC to the Inno Setup 7 ISCC.exe path')
    subprocess.run([compiler, '/Qp', f'/DAppVersion={__version__}', f'/DStage={stage}',
                    f'/DOutputRoot={out}', str(ROOT / 'scripts/windows.iss')], check=True)


def verify_sources(out):
    for kind, manifest in [('third-party-sources', 'SOURCES.json'), ('web-sources', 'NPM-SOURCES.json')]:
        with zipfile.ZipFile(out / f'{RELEASE_NAME}-{kind}.zip') as archive:
            entries = json.loads(archive.read(manifest))
            allowed = [manifest] + [entry['file'] for entry in entries]
            if kind == 'web-sources':
                allowed.append('package-lock.json')
                lock = (ROOT / 'frontend/package-lock.json').read_bytes()
                if archive.read('package-lock.json') != lock:
                    raise RuntimeError('Web source package has a stale lock file')
                expected = [(k.split('node_modules/')[-1], v['version'])
                            for k, v in json.loads(lock)['packages'].items() if k and 'resolved' in v
                            and (not v.get('dev') or k.split('node_modules/')[-1] in ('tailwindcss', 'vite'))]
            else:
                lines = (ROOT / 'requirements-local-video-lock.txt').read_text().splitlines()
                expected = [tuple(line.split('==')) for line in lines if line and not line.startswith('#')]
            if [(e['name'], e['version']) for e in entries] != expected:
                raise RuntimeError('Third-party sources differ from the release lock')
            if sorted(archive.namelist()) != sorted(allowed):
                raise RuntimeError('Unexpected source package contents')
            for entry in entries:
                if hashlib.sha256(archive.read(entry['file'])).hexdigest() != entry['sha256']:
                    raise RuntimeError('Source package hash mismatch')


def package():
    verify_release()
    out = ROOT / '.release'
    out.mkdir(exist_ok=True)
    built = ROOT / '.dist-local' / APP_NAME
    verify_sources(out)
    commit = subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', 'HEAD']).decode().strip()
    info = json.loads((built / 'build-info.json').read_text(encoding='utf8'))
    validate_build_info(info, commit, __version__, artifact_hashes(built))
    # mkdtemp creates a new stage; no recursive deletion of user-selected paths.
    stage_root = ROOT / '.release-work'
    stage_root.mkdir(exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix='windows-', dir=stage_root))
    for name in (EXECUTABLE, RUNTIME_DIR):
        source = built / name
        if source.is_dir():
            shutil.copytree(source, stage / name)
        else:
            shutil.copy2(source, stage / name)
    for name in ('start-local-video.cmd', 'README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'LICENSE',
                 'THIRD_PARTY_NOTICES.md'):
        shutil.copy2(ROOT / name, stage / name)
    (stage / 'docs').mkdir()
    for name in ('lan-sharing.md', 'lan-https.md', 'video-ratings.md', 'guide.md', 'guide.zh-CN.md'):
        shutil.copy2(ROOT / 'docs' / name, stage / 'docs' / name)
    images = subprocess.check_output(['git', '-C', str(ROOT), 'ls-files', '-z',
                                      'docs/images/*.png', 'docs/images/*.webp']).decode().split('\0')
    (stage / 'docs/images').mkdir()
    for image in filter(None, images):
        if Path(image).parent != Path('docs/images') or (ROOT / image).is_symlink():
            raise RuntimeError('Unexpected documentation image path')
        shutil.copy2(ROOT / image, stage / image)
    shutil.copytree(ROOT / 'third-party-licenses', stage / 'third-party-licenses')
    shutil.copy2(built / 'build-info.json', stage / 'build-info.json')
    zip_tree(stage, out / f'{RELEASE_NAME}-windows-x64.zip', f'{RELEASE_NAME}/')
    build_installer(stage, out)
    source_zip = out / f'{RELEASE_NAME}-source.zip'
    subprocess.run(['git', '-C', str(ROOT), 'archive', '--format=zip', f'--prefix={RELEASE_NAME}/',
                    f'--output={source_zip}', commit], check=True)
    sums = []
    for suffix in RELEASE_SUFFIXES:
        path = out / f'{RELEASE_NAME}-{suffix}'
        sums.append(f'{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}')
    (out / 'SHA256SUMS.txt').write_text('\n'.join(sums) + '\n', encoding='ascii')
    print('stage:', stage)
    print('\n'.join(sums))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--fetch-third-party', action='store_true')
    parser.add_argument('--record-build', type=Path)
    parser.add_argument('--preflight', action='store_true')
    args = parser.parse_args()
    if args.preflight:
        verify_release()
    elif args.record_build:
        record_build(args.record_build)
    elif args.fetch_third_party:
        fetch_sources()
    else:
        package()
