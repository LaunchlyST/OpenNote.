"""A Cloud Power worker agent running on any remote server you control (Oracle Always Free VM,
Google e2-micro, Kaggle/Colab session via tunnel, a friend's server, ...). Capacity is measured live."""
import os, time
from .base import Provider, ProviderError, http

class WorkerProvider(Provider):
    kinds = ("compute", "storage")

    def __init__(self, cfg, policy):
        super().__init__(cfg, policy)
        policy.check_remote(cfg["url"])
        self.url = cfg["url"].rstrip("/")
        self.token = os.environ.get(cfg["token_env"], "")
        if not self.token:
            raise ProviderError(f"{self.id}: env {cfg['token_env']} not set")

    def status(self):
        h = http("GET", self.url + "/health", self.token, timeout=10)
        return {"online": True, "verified": True, "measured": h}

    def submit(self, cmd, timeout=600, env=None, stdin=None):
        self.policy.authorise(self.cfg, cpu_seconds=timeout)
        return http("POST", self.url + "/jobs", self.token, {"cmd": cmd, "timeout": timeout, "env": env or {}, "stdin": stdin})["id"]

    def job(self, jid):
        return http("GET", f"{self.url}/jobs/{jid}", self.token)

    def wait(self, jid, poll=1.0, limit=3600):
        end = time.time() + limit
        while time.time() < end:
            j = self.job(jid)
            if j["state"] in ("done", "failed", "timeout"):
                self.policy.record(self.id, cpu_seconds=int(j.get("elapsed", 0)) + 1)
                return j
            time.sleep(poll)
        raise ProviderError(f"{self.id}: job {jid} did not finish")

    # blob storage
    def put(self, key, data):
        self.policy.authorise(self.cfg, storage_bytes=len(data))
        http("PUT", f"{self.url}/blobs/{key}", self.token, bytes(data), {"Content-Type": "application/octet-stream"})
        self.policy.record(self.id, storage_bytes=len(data), egress_bytes=len(data))

    def get(self, key):
        return http("GET", f"{self.url}/blobs/{key}", self.token, raw=True)

    def delete(self, key):
        http("DELETE", f"{self.url}/blobs/{key}", self.token)
