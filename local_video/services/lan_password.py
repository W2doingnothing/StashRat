# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Persist the local LAN config and verifier atomically, never the access password."""
from dataclasses import dataclass
import hashlib
from ipaddress import IPv4Address
import json
from pathlib import Path
import re
import secrets
import stat

from ..security import atomic_json

SCHEMA_VERSION = 2
ITERATIONS = 300_000
SALT_BYTES = 16
DIGEST_BYTES = 32
MAX_FILE_SIZE = 512 * 1024
MAX_LIBRARIES = 50


@dataclass(frozen=True)
class SavedShare:
    address: str
    port: int
    libraries: dict[str, str]
    https: bool = False

    def public(self) -> dict:
        return {'address': self.address, 'port': self.port, 'library_ids': list(self.libraries),
                **({'https': True} if self.https else {})}

    def storage(self) -> dict:
        return {'address': self.address, 'port': self.port, 'libraries': self.libraries,
                **({'https': True} if self.https else {})}


def password_digest(password: str, salt: bytes) -> bytes:
    return hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), salt, ITERATIONS)


def make_verifier(password: str) -> tuple[bytes, bytes]:
    salt = secrets.token_bytes(SALT_BYTES)
    return salt, password_digest(password, salt)


def _config(value) -> SavedShare | None:
    if (not isinstance(value, dict) or set(value) - {'https'} != {'address', 'port', 'libraries'}
            or type(value.get('https', False)) is not bool):
        return None
    address, port, libraries = (value[key] for key in ('address','port','libraries'))
    if (not isinstance(address, str) or type(port) is not int or not 1024 <= port <= 65535
            or not isinstance(libraries, dict) or not 1 <= len(libraries) <= MAX_LIBRARIES):
        return None
    try:
        if str(IPv4Address(address)) != address:
            return None
    except ValueError:
        return None
    if any(not isinstance(key,str) or not 1 <= len(key) <= 1024 or not isinstance(root,str)
           or not 1 <= len(root) <= 32767 for key,root in libraries.items()):
        return None
    return SavedShare(address, port, libraries, value.get('https', False))


def load_share_profile(path: Path) -> tuple[tuple[bytes, bytes] | None, SavedShare | None]:
    try:
        path = Path(path)
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode)
                or getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)):
            return None, None
        with path.open('rb') as handle:
            data = handle.read(MAX_FILE_SIZE+1)
        if len(data) > MAX_FILE_SIZE:
            return None, None
        value = json.loads(data)
    except (OSError, ValueError, RecursionError):
        return None, None
    if not isinstance(value, dict) or type(value.get('version')) is not int:
        return None, None
    version = value['version']
    if ((version == 1 and set(value) != {'version', 'salt', 'digest'})
            or (version == SCHEMA_VERSION and set(value) != {'version', 'salt', 'digest', 'config'})
            or version not in (1, SCHEMA_VERSION)):
        return None, None
    for key,length in (('salt',SALT_BYTES),('digest',DIGEST_BYTES)):
        if not isinstance(value[key],str) or not re.fullmatch(f'[0-9a-f]{{{2*length}}}',value[key]):
            return None, None
    verifier = bytes.fromhex(value['salt']), bytes.fromhex(value['digest'])
    return verifier, _config(value.get('config'))


def save_share_profile(path: Path, verifier: tuple[bytes, bytes], config: SavedShare) -> None:
    salt,digest = verifier
    value = {'version': SCHEMA_VERSION, 'salt': salt.hex(), 'digest': digest.hex(), 'config': config.storage()}
    if len(salt) != SALT_BYTES or len(digest) != DIGEST_BYTES or not _config(value['config']):
        raise ValueError('无法保存局域网共享配置，请重新设置')
    if len(json.dumps(value, ensure_ascii=False, indent=2).encode('utf-8')) > MAX_FILE_SIZE:
        raise ValueError('局域网共享配置过大，请减少共享目录')
    try:
        atomic_json(path, value)
    except OSError:
        raise ValueError('无法保存局域网共享配置，请检查应用数据目录写入权限') from None
