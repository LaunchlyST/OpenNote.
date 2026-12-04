"""Supabase Storage (free plan: 1 GB file storage, 5 GB egress). Private bucket, service key from env."""
import os, urllib.parse
from .base import Provider, ProviderError, http

class SupabaseStorageProvider(Provider):
    kinds = ("storage",)

    def __init__(self, cfg, policy):
        super().__init__(cfg, policy)
        self.base = cfg["url"].rstrip("/") + "/storage/v1"
        policy.check_remote(cfg["url"])
        self.bucket = cfg.get("bucket", "cloudpower")
        self.token = os.environ.get(cfg["token_env"], "")
        if not self.token:
            raise ProviderError(f"{self.id}: env {cfg['token_env']} not set")
        self.hdr = {"apikey": self.token}

    def _p(self, key):
        return f"{self.base}/object/{self.bucket}/{urllib.parse.quote(key)}"

    def status(self):
        b = http("GET", f"{self.base}/bucket/{self.bucket}", self.token, headers=self.hdr, timeout=10)
        return {"online": True, "verified": True, "measured": {"bucket": b.get("name"), "public": b.get("public")}}

    def put(self, key, data):
        self.policy.authorise(self.cfg, storage_bytes=len(data))
        http("POST", self._p(key), self.token, bytes(data), {**self.hdr, "x-upsert": "true",
             "Content-Type": "application/octet-stream"})
        self.policy.record(self.id, storage_bytes=len(data))

    def get(self, key):
        self.policy.authorise(self.cfg, egress_bytes=0)
        data = http("GET", self._p(key), self.token, headers=self.hdr, raw=True)
        self.policy.record(self.id, egress_bytes=len(data))
        return data

    def delete(self, key):
        http("DELETE", self._p(key), self.token, headers=self.hdr)
