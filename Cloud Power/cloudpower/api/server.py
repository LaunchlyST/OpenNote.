"""Cloud Power control API + dashboard.  python -m cloudpower.api.server
Env: CLOUDPOWER_API_KEYS="desknoty:<token>,otherapp:<token>"  (tenant = project name)
     CLOUDPOWER_ENCRYPTION_KEY=<passphrase> (enables encrypted storage)
     CLOUDPOWER_CONFIG=path to config json (default Configuration/cloudpower.json)"""
import io, json, os, threading, time, urllib.parse
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from ..security.auth import Audit, bearer, check_token
from ..security.policy import Policy, PolicyViolation
from ..providers.registry import build
from ..providers.base import ProviderError
from ..compute.scheduler import Scheduler
from ..storage.unified import UnifiedStorage, StorageError

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

def load_config(path=None):
    path = path or os.environ.get("CLOUDPOWER_CONFIG") or os.path.join(ROOT, "Configuration", "cloudpower.json")
    if not os.path.exists(path):
        path = os.path.join(ROOT, "Configuration", "cloudpower.example.json")
    return json.load(open(path))

class App:
    def __init__(self, cfg, state_dir=None):
        self.cfg = cfg
        sd = state_dir or os.environ.get("CLOUDPOWER_STATE", os.path.join(ROOT, ".state"))
        os.makedirs(sd, exist_ok=True)
        self.audit = Audit(os.path.join(sd, "audit.log"))
        self.policy = Policy(cfg["limits"], os.path.join(sd, "usage.json"))
        self.providers, self.provider_errors = build(cfg["providers"], self.policy)
        self.scheduler = Scheduler(self.providers, self.policy, os.path.join(sd, "tasks.db"), self.audit)
        self.storage = UnifiedStorage(self.providers, os.path.join(sd, "files.db"), cfg["limits"].get("storage_replicas", 1),
                                      os.environ.get("CLOUDPOWER_ENCRYPTION_KEY"))
        self.keys = dict(kv.split(":", 1) for kv in os.environ.get("CLOUDPOWER_API_KEYS", "").split(",") if ":" in kv)
        self.catalogue = json.load(open(os.path.join(ROOT, "Configuration", "provider_catalogue.json")))

    def tenant(self, headers):
        tok = bearer(headers)
        return next((t for t, k in self.keys.items() if check_token(tok, k)), None)

    def status(self):
        """Aggregates ONLY live, verified measurements from connected providers."""
        tot = {"cpu_cores": 0, "ram_total_bytes": 0, "ram_available_bytes": 0, "disk_total_bytes": 0,
               "disk_free_bytes": 0, "vram_bytes": 0, "gpus": [], "rx_bytes": 0, "tx_bytes": 0}
        provs = []
        for pid, p in self.providers.items():
            entry = {"id": pid, "type": p.cfg["type"], "kinds": list(p.kinds), "tier": p.cfg.get("tier"),
                     "stage": p.cfg.get("stage", "experimental"), "restrictions": p.cfg.get("restrictions", ""),
                     "remaining": {m: self.policy.remaining(p.cfg, m) for m in p.cfg.get("free_quota", {})},
                     "used": {m: self.policy.used(pid, m) for m in p.cfg.get("free_quota", {})}}
            try:
                st = p.status(); entry.update(online=st.get("online"), verified=st.get("verified"), measured=st.get("measured"))
                m = st.get("measured") or {}
                if st.get("verified") and "cpu_cores" in m:
                    for k in ("cpu_cores", "ram_total_bytes", "ram_available_bytes", "disk_total_bytes", "disk_free_bytes"):
                        tot[k] += m.get(k, 0)
                    tot["rx_bytes"] += m.get("network", {}).get("rx_bytes", 0); tot["tx_bytes"] += m.get("network", {}).get("tx_bytes", 0)
                    for g in m.get("gpus", []):
                        tot["gpus"].append(g["model"]); tot["vram_bytes"] += g["vram_bytes"]
            except ProviderError as e:
                entry.update(online=False, verified=False, error=str(e))
            provs.append(entry)
        healthy = sum(1 for e in provs if e.get("online"))
        return {"generated_at": time.time(), "totals": tot, "providers": provs,
                "unconfigured": self.provider_errors, "tasks": self.scheduler.counts(),
                "storage": self.storage.usage(), "cost": {"currency": "GBP", "this_month": 0.0,
                "cap": self.cfg["limits"]["monthly_spend_cap_gbp"], "note": "only free-tier, billing-disabled providers are accepted"},
                "health": "ok" if healthy and healthy == len(provs) else ("degraded" if healthy else "no-remote-capacity")}

def make_handler(app):
    dash = os.path.join(ROOT, "Dashboard", "index.html")

    class H(BaseHTTPRequestHandler):
        def _send(self, code, obj=None, raw=None, ctype="application/json"):
            body = raw if raw is not None else json.dumps(obj, default=str).encode()
            self.send_response(code); self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body))); self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers(); self.wfile.write(body)

        def _tenant(self):
            t = app.tenant(self.headers)
            if not t:
                app.audit.log("anonymous", "denied", path=self.path); self._send(401, {"error": "unauthorised"})
            return t

        def _json(self):
            return json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")

        def do_GET(self):
            if self.path in ("/", "/dashboard"):
                return self._send(200, raw=open(dash, "rb").read(), ctype="text/html; charset=utf-8")
            t = self._tenant()
            if not t: return
            if self.path == "/api/status": return self._send(200, app.status())
            if self.path == "/api/catalogue": return self._send(200, app.catalogue)
            if self.path.startswith("/api/tasks/"):
                r = app.scheduler.get(self.path[11:], owner=t); return self._send(200 if r else 404, r or {"error": "not found"})
            if self.path == "/api/files": return self._send(200, {"files": app.storage.list(t), "duplicates": app.storage.duplicates(t)})
            if self.path.startswith("/api/files/"):
                buf = io.BytesIO()
                try: app.storage.get(t, urllib.parse.unquote(self.path[11:]), buf)
                except StorageError as e: return self._send(404, {"error": str(e)})
                return self._send(200, raw=buf.getvalue(), ctype="application/octet-stream")
            self._send(404, {"error": "not found"})

        def do_POST(self):
            t = self._tenant()
            if not t: return
            if self.path == "/api/tasks":
                b = self._json()
                if not isinstance(b.get("cmd"), list): return self._send(400, {"error": "cmd must be a list"})
                tid = app.scheduler.submit(t, b.get("workload", "automation"), b["cmd"], int(b.get("timeout", 600)))
                app.audit.log(t, "task.submit", task=tid, workload=b.get("workload"))
                return self._send(202, app.scheduler.get(tid))
            self._send(404, {"error": "not found"})

        def do_PUT(self):
            t = self._tenant()
            if not t: return
            if not self.path.startswith("/api/files/"): return self._send(404, {"error": "not found"})
            path = urllib.parse.unquote(self.path[11:])
            n = int(self.headers.get("Content-Length", 0))
            limit = app.cfg["limits"].get("max_upload_bytes", 5 * 2**30)
            if n > limit: return self._send(413, {"error": "too large"})
            try:
                r = app.storage.put(t, path, _Limited(self.rfile, n))
            except (StorageError, PolicyViolation) as e:
                return self._send(507, {"error": str(e)})
            app.audit.log(t, "file.put", path=path, size=r["size"]); self._send(201, r)

        def log_message(self, *a): pass
    return H

class _Limited:
    def __init__(self, f, n): self.f, self.n = f, n
    def read(self, k):
        k = min(k, self.n); self.n -= k
        return self.f.read(k) if k else b""

def serve(app, host="127.0.0.1", port=8780):
    srv = ThreadingHTTPServer((host, port), make_handler(app))
    def retry():
        while True:
            time.sleep(app.cfg["limits"].get("queue_retry_seconds", 60)); app.scheduler.retry_queued()
    threading.Thread(target=retry, daemon=True).start()
    return srv

if __name__ == "__main__":
    s = serve(App(load_config()), os.environ.get("HOST", "127.0.0.1"), int(os.environ.get("PORT", 8780)))
    print(f"Cloud Power API on http://{s.server_address[0]}:{s.server_port}", flush=True); s.serve_forever()
