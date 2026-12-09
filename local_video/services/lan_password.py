# SPDX-License-Identifier: GPL-2.0-only
"""Persist the local-only password verifier, never the access password."""
import hashlib
import json
from pathlib import Path
import re
import secrets
import stat

from ..security import atomic_json

SCHEMA_VERSION = 1
ITERATIONS = 300_000
SALT_BYTES = 16
DIGEST_BYTES = 32
MAX_FILE_SIZE = 1024


def password_digest(password: str, salt: bytes) -> bytes:
    return hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), salt, ITERATIONS)


def make_verifier(password: str) -> tuple[bytes, bytes]:
    salt = secrets.token_bytes(SALT_BYTES)
    return salt, password_digest(password, salt)


def load_verifier(path: Path) -> tuple[bytes, bytes] | None:
    try:
        path = Path(path)
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode)
                or getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)):
            return None
        with path.open('rb') as handle:
            data = handle.read(MAX_FILE_SIZE+1)
        if len(data) > MAX_FILE_SIZE:
            return None
        value = json.loads(data)
    except (OSError, ValueError, RecursionError):
        return None
    if (not isinstance(value, dict) or set(value) != {'version', 'salt', 'digest'}
            or type(value['version']) is not int or value['version'] != SCHEMA_VERSION):
        return None
    for key,length in (('salt',SALT_BYTES),('digest',DIGEST_BYTES)):
        if not isinstance(value[key],str) or not re.fullmatch(f'[0-9a-f]{{{2*length}}}',value[key]):
            return None
    return bytes.fromhex(value['salt']), bytes.fromhex(value['digest'])


def save_verifier(path: Path, verifier: tuple[bytes, bytes]) -> None:
    salt,digest = verifier
    if len(salt) != SALT_BYTES or len(digest) != DIGEST_BYTES:
        raise ValueError('无法保存共享密码，请重新设置')
    try:
        atomic_json(path, {'version': SCHEMA_VERSION, 'salt': salt.hex(), 'digest': digest.hex()})
    except OSError:
        raise ValueError('无法保存共享密码，请检查应用数据目录写入权限') from None
