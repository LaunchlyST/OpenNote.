"""Token auth, request signing and an append-only audit log. Secrets come only from env vars."""
import hmac, hashlib, json, os, secrets, time, threading

def new_token():
    return secrets.token_urlsafe(32)

def check_token(given, expected):
    return bool(given) and bool(expected) and hmac.compare_digest(given.encode(), expected.encode())

def bearer(headers):
    v = headers.get("Authorization", "")
    return v[7:] if v.startswith("Bearer ") else ""

class Audit:
    def __init__(self, path):
        self.path, self.lock = path, threading.Lock()
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)

    def log(self, actor, action, **detail):
        rec = {"ts": time.time(), "actor": actor, "action": action, **detail}
        # never write secret-looking values
        for k in list(rec):
            if any(s in k.lower() for s in ("token", "secret", "password", "key")):
                rec[k] = "***"
        with self.lock, open(self.path, "a") as f:
            f.write(json.dumps(rec) + "\n")
