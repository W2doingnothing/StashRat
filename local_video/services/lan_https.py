# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Opt-in server TLS. Trust exports contain only the public root certificate."""
from datetime import datetime, timedelta, timezone
from ipaddress import IPv4Address
import os
from pathlib import Path
import plistlib
import ssl
from tempfile import TemporaryDirectory, mkstemp
import uuid

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from ..security import private_directory, protect, unprotect

ROOT_LABEL = 'StashRat LAN HTTPS'
ROOT_LIFETIME = timedelta(days=365 * 5)
LEAF_LIFETIME = timedelta(days=365)
CLOCK_SKEW = timedelta(minutes=10)
RSA_BITS = 2048
ROOT_PEM = 'root.pem'
ROOT_KEY = 'root-key'
ANDROID_TRUST = 'StashRat-LAN-CA.cer'
IPHONE_TRUST = 'StashRat-LAN-CA.mobileconfig'


def _write(path, data):
    fd, name = mkstemp(dir=path.parent, prefix=path.name + '.', suffix='.tmp')
    try:
        with os.fdopen(fd, 'wb') as output:
            output.write(data)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def _new_key():
    return rsa.generate_private_key(public_exponent=65537, key_size=RSA_BITS)


def _pem_key(key):
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                             serialization.NoEncryption())


def _name(label):
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, label)])


def _certificate(subject, issuer, public_key, now, expiry):
    return (x509.CertificateBuilder().subject_name(subject).issuer_name(issuer)
            .public_key(public_key).serial_number(x509.random_serial_number())
            .not_valid_before(now - CLOCK_SKEW).not_valid_after(expiry)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(public_key), critical=False))


def _root(directory, now):
    cert_path, key_path = directory / ROOT_PEM, directory / ROOT_KEY
    if cert_path.exists() or key_path.exists():
        cert = x509.load_pem_x509_certificate(cert_path.read_bytes())
        data = key_path.read_bytes()
        key = serialization.load_pem_private_key(unprotect(data) if os.name == 'nt' else data, None)
        if not cert.not_valid_before_utc <= now < cert.not_valid_after_utc:
            raise ValueError('本机根证书已过期或系统时间异常，请检查时间或重新配置证书')
        if not isinstance(key, rsa.RSAPrivateKey) or key.public_key() != cert.public_key():
            raise ValueError('本机根证书和私钥不匹配')
        return key, cert
    key = _new_key()
    name = _name(ROOT_LABEL)
    cert = (_certificate(name, name, key.public_key(), now, now + ROOT_LIFETIME)
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, None, None),
                           critical=True)
            .sign(key, hashes.SHA256()))
    data = _pem_key(key)
    _write(key_path, protect(data) if os.name == 'nt' else data)
    try:
        _write(cert_path, cert.public_bytes(serialization.Encoding.PEM))
    except OSError:
        key_path.unlink(missing_ok=True)
        raise
    return key, cert


def _export_trust(directory, cert):
    directory.mkdir(mode=0o700, exist_ok=True)
    root_bytes = cert.public_bytes(serialization.Encoding.DER)
    organization = 'local.stashrat.lan-https'
    base_id = organization + '.' + cert.fingerprint(hashes.SHA256()).hex()
    profile = dict(PayloadType='Configuration', PayloadVersion=1, PayloadDisplayName=ROOT_LABEL,
                   PayloadIdentifier=base_id, PayloadUUID=str(uuid.uuid5(uuid.NAMESPACE_URL, base_id)),
                   PayloadContent=[dict(PayloadType='com.apple.security.root', PayloadVersion=1,
                       PayloadIdentifier=base_id + '.root',
                       PayloadUUID=str(uuid.uuid5(uuid.NAMESPACE_URL, base_id + '.root')),
                       PayloadDisplayName=ROOT_LABEL, PayloadCertificateFileName=ANDROID_TRUST,
                       PayloadContent=root_bytes)])
    iphone, android = directory / IPHONE_TRUST, directory / ANDROID_TRUST
    _write(iphone, plistlib.dumps(profile))
    _write(android, root_bytes)
    return {'iphone': str(iphone), 'android': str(android)}


def prepare_https(data, address):
    """Load the same local trust root, issuing a short-lived certificate for the bound IP."""
    ip = IPv4Address(address)
    now = datetime.now(timezone.utc)
    directory = private_directory(data / 'lan-https-private')
    ca_key, ca = _root(directory, now)
    leaf_key = _new_key()
    leaf = (_certificate(_name(address), ca.subject, leaf_key.public_key(), now,
                         min(now + LEAF_LIFETIME, ca.not_valid_after_utc))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ip)]), critical=False)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
            .add_extension(x509.KeyUsage(True, False, False, False, False, False, False, None, None),
                           critical=True)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()),
                           critical=False)
            .sign(ca_key, hashes.SHA256()))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    with TemporaryDirectory(dir=directory) as tmp:
        bundle = Path(tmp) / 'server.pem'
        _write(bundle, leaf.public_bytes(serialization.Encoding.PEM) + _pem_key(leaf_key))
        context.load_cert_chain(bundle)
    return context, _export_trust(data / 'lan-https-trust', ca)
