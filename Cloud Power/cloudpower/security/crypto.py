"""AES-256-GCM encryption for backups. Key is derived from CLOUDPOWER_ENCRYPTION_KEY (never stored)."""
import hashlib, os

class EncryptionUnavailable(RuntimeError):
    pass

def _aes():
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError as e:  # refuse rather than silently store plaintext
        raise EncryptionUnavailable("pip install cryptography to enable encrypted backups") from e
    return AESGCM

def derive_key(passphrase, salt):
    return hashlib.scrypt(passphrase.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)

def encrypt(data, passphrase):
    salt, nonce = os.urandom(16), os.urandom(12)
    return b"CP1" + salt + nonce + _aes()(derive_key(passphrase, salt)).encrypt(nonce, data, None)

def decrypt(blob, passphrase):
    if blob[:3] != b"CP1":
        raise ValueError("not a Cloud Power encrypted blob")
    salt, nonce, ct = blob[3:19], blob[19:31], blob[31:]
    return _aes()(derive_key(passphrase, salt)).decrypt(nonce, ct, None)
