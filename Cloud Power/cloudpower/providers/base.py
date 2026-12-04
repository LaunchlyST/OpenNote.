import json, urllib.request, urllib.error

class ProviderError(RuntimeError):
    pass

def http(method, url, token=None, body=None, headers=None, timeout=60, raw=False):
    h = dict(headers or {})
    if token:
        h["Authorization"] = f"Bearer {token}"
    data = body
    if body is not None and not isinstance(body, (bytes, bytearray)):
        data, h["Content-Type"] = json.dumps(body).encode(), "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            payload = r.read()
    except urllib.error.HTTPError as e:
        raise ProviderError(f"{method} {url} -> {e.code}: {e.read()[:300]!r}") from None
    except (urllib.error.URLError, OSError) as e:
        raise ProviderError(f"{method} {url} unreachable: {e}") from None
    if raw:
        return payload
    return json.loads(payload) if payload else None

class Provider:
    """kind: 'compute' and/or 'storage'. status() must only return measured/queried facts."""
    def __init__(self, cfg, policy):
        self.cfg, self.policy, self.id = cfg, policy, cfg["id"]

    def status(self):
        raise NotImplementedError
