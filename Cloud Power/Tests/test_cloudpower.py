"""End-to-end tests. The worker runs in a separate process (in CI / this cloud container),
reached over HTTP exactly as a remote VM would be. Loopback is allowed ONLY via the explicit
CLOUDPOWER_ALLOW_LOOPBACK_TEST flag, which production configs never set."""
import io, json, os, socket, subprocess, sys, tempfile, threading, time, unittest, urllib.request
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__))); sys.path.insert(0, ROOT)
from cloudpower.security.policy import Policy, PolicyViolation
from cloudpower.security import crypto
from cloudpower.api.server import App, serve
from cloudpower.compute.scheduler import fits

TOKEN, API_KEY = "w-" + os.urandom(8).hex(), "k-" + os.urandom(8).hex()

def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p

class CloudPowerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(); cls.port = free_port()
        env = {**os.environ, "CLOUDPOWER_WORKER_TOKEN": TOKEN, "PORT": str(cls.port), "CLOUDPOWER_WORKER_DATA": cls.tmp + "/w"}
        cls.worker = subprocess.Popen([sys.executable, "-m", "cloudpower.automation.worker_agent"], cwd=ROOT, env=env, stdout=subprocess.PIPE)
        cls.worker.stdout.readline()
        os.environ.update(CLOUDPOWER_ALLOW_LOOPBACK_TEST="1", CP_TEST_TOKEN=TOKEN, CLOUDPOWER_API_KEYS=f"desknoty:{API_KEY},other:x-{API_KEY}",
                          CLOUDPOWER_ENCRYPTION_KEY="test-passphrase")
        cfg = {"limits": {"monthly_spend_cap_gbp": 0, "storage_replicas": 1, "queue_retry_seconds": 3600},
               "providers": [{"id": "w1", "type": "worker", "tier": "always_free", "url": f"http://127.0.0.1:{cls.port}",
                              "token_env": "CP_TEST_TOKEN", "free_quota": {"storage_bytes": 50_000_000, "cpu_seconds": 100000}},
                             {"id": "gh", "type": "github_actions", "repo": "x/y", "token_env": "CP_UNSET_TOKEN"}]}
        cls.app = App(cfg, cls.tmp + "/state")
        cls.srv = serve(cls.app, port=0); threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.srv.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.worker.terminate(); cls.srv.shutdown()

    def req(self, method, path, body=None, key=API_KEY, raw=False):
        data = body if isinstance(body, bytes) or body is None else json.dumps(body).encode()
        r = urllib.request.Request(self.base + path, data=data, method=method, headers={"Authorization": "Bearer " + key})
        try:
            with urllib.request.urlopen(r) as resp: b = resp.read(); return resp.status, (b if raw else json.loads(b))
        except urllib.error.HTTPError as e: return e.code, None

    def test_monitoring_reports_real_remote_specs(self):
        code, s = self.req("GET", "/api/status")
        self.assertEqual(code, 200)
        w = next(p for p in s["providers"] if p["id"] == "w1")
        self.assertTrue(w["verified"]); self.assertEqual(w["measured"]["cpu_cores"], os.cpu_count())
        self.assertGreater(s["totals"]["ram_total_bytes"], 0)
        self.assertIn("gh", s["unconfigured"])               # missing creds reported, not faked
        self.assertEqual(s["cost"]["this_month"], 0.0)

    def test_remote_cpu_and_ram_execution(self):
        code, t = self.req("POST", "/api/tasks", {"workload": "data", "cmd": [sys.executable, "-c",
            "import os;b=bytearray(200*2**20);print(os.cpu_count(), len(b))"], "timeout": 60})
        self.assertEqual(code, 202); self.assertEqual(t["provider"], "w1")
        for _ in range(100):
            _, t = self.req("GET", "/api/tasks/" + t["id"])
            if t["state"] in ("done", "failed"): break
            time.sleep(0.2)
        self.assertEqual(t["state"], "done"); self.assertIn(str(200 * 2**20), t["result"]["stdout"])

    def test_gpu_task_queues_instead_of_local_fallback(self):
        _, t = self.req("POST", "/api/tasks", {"workload": "video_render", "cmd": ["true"]})
        self.assertEqual(t["state"], "queued"); self.assertIsNone(t["provider"]); self.assertIn("reason", t["result"])

    def test_tenant_isolation_and_auth(self):
        self.assertEqual(self.req("GET", "/api/status", key="wrong")[0], 401)
        _, t = self.req("POST", "/api/tasks", {"cmd": ["true"]})
        self.assertEqual(self.req("GET", "/api/tasks/" + t["id"], key="x-" + API_KEY)[0], 404)

    def test_storage_roundtrip_encrypted_dedupe_backup_restore(self):
        data = os.urandom(3 * 2**20) + b"A" * 2**20
        self.assertEqual(self.req("PUT", "/api/files/a/one.bin", data)[0], 201)
        self.assertEqual(self.req("PUT", "/api/files/a/copy.bin", data)[0], 201)
        code, back = self.req("GET", "/api/files/a/one.bin", raw=True)
        self.assertEqual(back, data)
        _, lst = self.req("GET", "/api/files"); self.assertIn(["a/copy.bin", "a/one.bin"], [sorted(d) for d in lst["duplicates"]])
        blob = os.listdir(self.tmp + "/w/blobs/desknoty")[0]
        self.assertEqual(open(f"{self.tmp}/w/blobs/desknoty/{blob}", "rb").read()[:3], b"CP1")  # encrypted at rest
        self.assertEqual(self.req("GET", "/api/files/a/one.bin", key="x-" + API_KEY)[0], 404)    # other tenant
        src = tempfile.mkdtemp(); os.makedirs(src + "/d"); open(src + "/d/f.txt", "w").write("hello")
        snap = self.app.storage.backup_dir("desknoty", src)
        dst = tempfile.mkdtemp(); self.app.storage.restore_dir("desknoty", snap["snapshot"], dst)
        self.assertEqual(open(dst + "/d/f.txt").read(), "hello")

    def test_worker_rejects_bad_token(self):
        r = urllib.request.Request(f"http://127.0.0.1:{self.port}/health", headers={"Authorization": "Bearer nope"})
        with self.assertRaises(urllib.error.HTTPError) as e: urllib.request.urlopen(r)
        self.assertEqual(e.exception.code, 401)

class PolicyTest(unittest.TestCase):
    def setUp(self):
        self.p = Policy({"monthly_spend_cap_gbp": 0}, tempfile.mktemp())

    def test_spending_limits(self):
        with self.assertRaises(PolicyViolation): self.p.check_cost({"id": "x", "paid_allowed": True})
        with self.assertRaises(PolicyViolation): self.p.check_cost({"id": "x", "tier": "trial"})
        with self.assertRaises(PolicyViolation): Policy({"monthly_spend_cap_gbp": 5}, tempfile.mktemp()).check_cost({"id": "x"})

    def test_quota_exhaustion(self):
        c = {"id": "q", "free_quota": {"minutes": 10}}
        self.p.record("q", minutes=9); self.p.authorise(c, minutes=1)
        with self.assertRaises(PolicyViolation): self.p.authorise(c, minutes=2)

    def test_no_local_endpoints(self):
        os.environ.pop("CLOUDPOWER_ALLOW_LOOPBACK_TEST", None)
        try:
            for u in ("http://localhost:1", "https://127.0.0.1", "https://192.168.1.5", "http://worker.example.com"):
                with self.assertRaises(PolicyViolation): self.p.check_remote(u)
            self.p.check_remote("https://worker.example.com")
        finally:
            os.environ["CLOUDPOWER_ALLOW_LOOPBACK_TEST"] = "1"

    def test_crypto_and_fit(self):
        self.assertEqual(crypto.decrypt(crypto.encrypt(b"x" * 99, "k"), "k"), b"x" * 99)
        with self.assertRaises(Exception): crypto.decrypt(crypto.encrypt(b"x", "k"), "wrong")
        self.assertFalse(fits({"gpus": []}, {"gpu": True}))
        self.assertTrue(fits({"gpus": [{"vram_bytes": 16 * 2**30}]}, {"gpu": True, "min_vram_gb": 16}))

if __name__ == "__main__":
    unittest.main(verbosity=2)
