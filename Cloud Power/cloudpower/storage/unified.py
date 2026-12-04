"""Unified storage over every connected storage provider: chunking (large files), zlib compression,
AES-GCM encryption, content-addressed dedupe, replication, per-tenant isolation, backup/restore."""
import hashlib, json, os, sqlite3, threading, time, zlib
from ..security import crypto
from ..security.policy import PolicyViolation
from ..providers.base import ProviderError

CHUNK = 8 * 2**20

class StorageError(RuntimeError):
    pass

class UnifiedStorage:
    def __init__(self, providers, db_path, replicas=1, passphrase=None):
        self.providers = {k: p for k, p in providers.items() if "storage" in p.kinds}
        self.replicas, self.passphrase, self.lock = replicas, passphrase, threading.Lock()
        self.db = sqlite3.connect(db_path, check_same_thread=False)
        self.db.executescript("""create table if not exists files(tenant text, path text, size int, sha text,
            chunks text, encrypted int, updated real, primary key(tenant, path));
            create table if not exists chunks(tenant text, sha text, providers text, stored int, primary key(tenant, sha));""")

    def _ordered(self):
        return sorted(self.providers.values(), key=lambda p: -(p.policy.remaining(p.cfg, "storage_bytes") or 0))

    def _put_chunk(self, tenant, raw):
        sha = hashlib.sha256(raw).hexdigest()
        if self.db.execute("select 1 from chunks where tenant=? and sha=?", (tenant, sha)).fetchone():
            return sha                                     # duplicate -> no upload
        blob = zlib.compress(raw, 6)
        if self.passphrase:
            blob = crypto.encrypt(blob, self.passphrase)
        stored, errs = [], []
        for p in self._ordered():
            if len(stored) >= self.replicas: break
            try:
                p.put(f"{tenant}/{sha}", blob); stored.append(p.id)
            except (ProviderError, PolicyViolation) as e:
                errs.append(f"{p.id}: {e}")
        if not stored:
            raise StorageError("no remote storage accepted the chunk: " + ("; ".join(errs) or "no storage provider connected"))
        with self.lock:
            self.db.execute("insert into chunks values(?,?,?,?)", (tenant, sha, json.dumps(stored), len(blob))); self.db.commit()
        return sha

    def put(self, tenant, path, fileobj):
        h, shas, size = hashlib.sha256(), [], 0
        while True:
            raw = fileobj.read(CHUNK)
            if not raw: break
            h.update(raw); size += len(raw); shas.append(self._put_chunk(tenant, raw))
        with self.lock:
            self.db.execute("insert or replace into files values(?,?,?,?,?,?,?)",
                            (tenant, path, size, h.hexdigest(), json.dumps(shas), int(bool(self.passphrase)), time.time()))
            self.db.commit()
        return {"path": path, "size": size, "sha256": h.hexdigest(), "chunks": len(shas)}

    def get(self, tenant, path, out):
        r = self.db.execute("select chunks, sha from files where tenant=? and path=?", (tenant, path)).fetchone()
        if not r: raise StorageError("not found")
        h = hashlib.sha256()
        for sha in json.loads(r[0]):
            (provs,) = self.db.execute("select providers from chunks where tenant=? and sha=?", (tenant, sha)).fetchone()
            blob = None
            for pid in json.loads(provs):
                try: blob = self.providers[pid].get(f"{tenant}/{sha}"); break
                except (KeyError, ProviderError): continue
            if blob is None: raise StorageError(f"chunk {sha} unavailable on all replicas")
            if blob[:3] == b"CP1": blob = crypto.decrypt(blob, self.passphrase or "")
            raw = zlib.decompress(blob)
            if hashlib.sha256(raw).hexdigest() != sha: raise StorageError("integrity check failed")
            h.update(raw); out.write(raw)
        if h.hexdigest() != r[1]: raise StorageError("file integrity check failed")

    def list(self, tenant):
        return [{"path": p, "size": s, "sha256": h, "updated": u} for p, s, h, u in
                self.db.execute("select path,size,sha,updated from files where tenant=? order by path", (tenant,))]

    def duplicates(self, tenant):
        return [json.loads(x[0]) for x in self.db.execute(
            "select json_group_array(path) from files where tenant=? group by sha having count(*)>1", (tenant,))]

    def usage(self):
        logical = self.db.execute("select coalesce(sum(size),0) from files").fetchone()[0]
        stored = self.db.execute("select coalesce(sum(stored),0) from chunks").fetchone()[0]
        return {"logical_bytes": logical, "stored_bytes": stored}

    # backup / restore of a directory tree that lives on a remote worker or in a project
    def backup_dir(self, tenant, root, prefix="backup"):
        stamp, n = time.strftime("%Y%m%dT%H%M%S"), 0
        for d, _, files in os.walk(root):
            for f in files:
                full = os.path.join(d, f)
                with open(full, "rb") as fh:
                    self.put(tenant, f"{prefix}/{stamp}/{os.path.relpath(full, root)}", fh); n += 1
        return {"snapshot": f"{prefix}/{stamp}", "files": n}

    def restore_dir(self, tenant, snapshot, dest):
        n = 0
        for f in self.list(tenant):
            if f["path"].startswith(snapshot + "/"):
                target = os.path.join(dest, f["path"][len(snapshot) + 1:])
                if not os.path.abspath(target).startswith(os.path.abspath(dest)): raise StorageError("path escape")
                os.makedirs(os.path.dirname(target), exist_ok=True)
                with open(target, "wb") as out: self.get(tenant, f["path"], out)
                n += 1
        return {"restored": n}
