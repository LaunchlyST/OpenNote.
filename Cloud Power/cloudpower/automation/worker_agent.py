"""Run this ON a remote server:  CLOUDPOWER_WORKER_TOKEN=... python -m cloudpower.automation.worker_agent
Put it behind HTTPS (Caddy / Cloudflare Tunnel). Exposes: /health, /jobs, /blobs."""
import json, os, re, resource, subprocess, sys, threading, time, uuid
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from ..monitoring.probe import probe
from ..security.auth import bearer, check_token

DATA = os.environ.get("CLOUDPOWER_WORKER_DATA", os.path.expanduser("~/.cloudpower-worker"))
MAX_MEM = int(os.environ.get("CLOUDPOWER_WORKER_MAX_MEM_BYTES", "0"))
KEY_RE = re.compile(r"^[A-Za-z0-9._/-]{1,300}$")
JOBS, LOCK = {}, threading.Lock()

def _limits():
    if MAX_MEM:
        resource.setrlimit(resource.RLIMIT_AS, (MAX_MEM, MAX_MEM))

def _run(jid, spec):
    j = JOBS[jid]
    wd = os.path.join(DATA, "jobs", jid); os.makedirs(wd, exist_ok=True)
    t0 = time.time(); j["state"] = "running"
    try:
        r = subprocess.run(spec["cmd"], cwd=wd, input=spec.get("stdin"), capture_output=True, text=True,
                           timeout=int(spec.get("timeout", 600)), env={**os.environ, **spec.get("env", {}),
                           "CLOUDPOWER_WORKER_TOKEN": ""}, preexec_fn=_limits)
        j.update(state="done" if r.returncode == 0 else "failed", returncode=r.returncode,
                 stdout=r.stdout[-200000:], stderr=r.stderr[-50000:])
    except subprocess.TimeoutExpired:
        j.update(state="timeout")
    except OSError as e:
        j.update(state="failed", stderr=str(e))
    j["elapsed"] = time.time() - t0

class H(BaseHTTPRequestHandler):
    def _auth(self):
        if check_token(bearer(self.headers), os.environ.get("CLOUDPOWER_WORKER_TOKEN", "")):
            return True
        self._send(401, {"error": "unauthorised"}); return False

    def _send(self, code, obj=None, raw=None):
        body = raw if raw is not None else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/octet-stream" if raw is not None else "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)

    def _body(self):
        return self.rfile.read(int(self.headers.get("Content-Length", 0)))

    def _blob(self):
        key = self.path[len("/blobs/"):]
        if not KEY_RE.match(key) or ".." in key:
            self._send(400, {"error": "bad key"}); return None
        return os.path.join(DATA, "blobs", key)

    def do_GET(self):
        if not self._auth(): return
        if self.path == "/health":
            with LOCK:
                running = sum(1 for j in JOBS.values() if j["state"] in ("queued", "running"))
            return self._send(200, {**probe(DATA if os.path.isdir(DATA) else "/"), "running_jobs": running})
        if self.path.startswith("/jobs/"):
            j = JOBS.get(self.path[6:]); return self._send(200 if j else 404, j or {"error": "no job"})
        if self.path.startswith("/blobs/"):
            p = self._blob()
            if p is None: return
            if not os.path.isfile(p): return self._send(404, {"error": "no blob"})
            return self._send(200, raw=open(p, "rb").read())
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self._auth(): return
        if self.path != "/jobs": return self._send(404, {"error": "not found"})
        spec = json.loads(self._body())
        if not isinstance(spec.get("cmd"), list) or not all(isinstance(x, str) for x in spec["cmd"]):
            return self._send(400, {"error": "cmd must be a list of strings"})
        jid = uuid.uuid4().hex
        with LOCK: JOBS[jid] = {"id": jid, "state": "queued", "cmd": spec["cmd"]}
        threading.Thread(target=_run, args=(jid, spec), daemon=True).start()
        self._send(202, {"id": jid})

    def do_PUT(self):
        if not self._auth(): return
        p = self._blob()
        if p is None: return
        os.makedirs(os.path.dirname(p), exist_ok=True)
        tmp = p + ".part"; open(tmp, "wb").write(self._body()); os.replace(tmp, p)
        self._send(201, {"ok": True})

    def do_DELETE(self):
        if not self._auth(): return
        p = self._blob()
        if p and os.path.isfile(p): os.remove(p)
        self._send(200, {"ok": True})

    def log_message(self, *a):
        pass

def serve(host="0.0.0.0", port=8787):
    if not os.environ.get("CLOUDPOWER_WORKER_TOKEN"):
        sys.exit("set CLOUDPOWER_WORKER_TOKEN")
    os.makedirs(DATA, exist_ok=True)
    srv = ThreadingHTTPServer((host, port), H); print(f"worker on {host}:{srv.server_port}", flush=True)
    srv.serve_forever()
    return srv

if __name__ == "__main__":
    serve(port=int(os.environ.get("PORT", 8787)))
