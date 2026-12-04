"""Smart allocation + persistent queue. Picks the best remote provider for a task's needs,
fails over when a provider's free quota is used up, queues otherwise. Never runs locally."""
import json, sqlite3, threading, time, uuid
from ..security.policy import PolicyViolation
from ..providers.base import ProviderError

# workload type -> requirement profile
PROFILES = {
    "video_render": {"gpu": True, "min_ram_gb": 8},
    "ai_inference": {"gpu": True, "min_vram_gb": 8},
    "ai_image":     {"gpu": True, "min_vram_gb": 8},
    "ai_video":     {"gpu": True, "min_vram_gb": 16},
    "memory_heavy": {"min_ram_gb": 16},
    "automation":   {},
    "data":         {"min_cores": 2},
    "testing":      {"min_cores": 2},
    "android":      {"kvm": True, "min_ram_gb": 4},
}

def fits(measured, need):
    if not measured:
        return False
    gb = 2**30
    gpus = measured.get("gpus") or []
    if need.get("gpu") and not gpus: return False
    if need.get("min_vram_gb") and max((g["vram_bytes"] for g in gpus), default=0) < need["min_vram_gb"] * gb: return False
    if need.get("min_ram_gb") and measured.get("ram_available_bytes", 0) < need["min_ram_gb"] * gb: return False
    if need.get("min_cores") and measured.get("cpu_cores", 0) < need["min_cores"]: return False
    if need.get("kvm") and not measured.get("kvm"): return False
    return True

def score(measured):
    cores = measured.get("cpu_cores", 0)
    idle = max(0.0, 1 - (measured.get("load_avg") or [0])[0] / max(cores, 1))
    vram = sum(g["vram_bytes"] for g in measured.get("gpus") or []) / 2**30
    return cores * idle + measured.get("ram_available_bytes", 0) / 2**30 / 4 + vram

class Scheduler:
    def __init__(self, providers, policy, db_path, audit=None):
        self.providers, self.policy, self.audit = providers, policy, audit
        self.db = sqlite3.connect(db_path, check_same_thread=False); self.lock = threading.Lock()
        self.db.execute("create table if not exists tasks(id text primary key, owner text, workload text,"
                        " spec text, state text, provider text, result text, created real, updated real)")
        self.db.commit()

    def candidates(self, workload):
        need = PROFILES.get(workload, {})
        out = []
        for p in self.providers.values():
            if "compute" not in p.kinds: continue
            try:
                st = p.status()
            except ProviderError:
                continue
            m = st.get("measured")
            if st.get("online") and fits(m, need):
                out.append((score(m), p))
        return [p for _, p in sorted(out, key=lambda x: -x[0])]

    def submit(self, owner, workload, cmd, timeout=600):
        tid = uuid.uuid4().hex
        self._save(tid, owner, workload, {"cmd": cmd, "timeout": timeout}, "queued")
        self.dispatch(tid)
        return tid

    def dispatch(self, tid):
        row = self.get(tid)
        if row["state"] != "queued": return row
        spec, reasons = row["spec"], []
        for p in self.candidates(row["workload"]):
            try:
                ref = p.submit(spec["cmd"], timeout=spec["timeout"])
            except (PolicyViolation, ProviderError) as e:
                reasons.append(f"{p.id}: {e}"); continue   # quota hit -> next provider
            self._update(tid, "running", p.id, {"ref": ref})
            threading.Thread(target=self._finish, args=(tid, p, ref), daemon=True).start()
            if self.audit: self.audit.log(row["owner"], "dispatch", task=tid, provider=p.id)
            return self.get(tid)
        self._update(tid, "queued", None, {"reason": reasons or [f"no connected remote provider fits '{row['workload']}'"]})
        return self.get(tid)

    def _finish(self, tid, p, ref):
        try:
            res = p.wait(ref)
            self._update(tid, res.get("state", "done"), p.id, res)
        except ProviderError as e:
            self._update(tid, "failed", p.id, {"error": str(e)})

    def retry_queued(self):
        for (tid,) in self.db.execute("select id from tasks where state='queued'").fetchall():
            self.dispatch(tid)

    def _save(self, tid, owner, wl, spec, state):
        with self.lock:
            self.db.execute("insert into tasks values(?,?,?,?,?,?,?,?,?)", (tid, owner, wl, json.dumps(spec), state, None, None, time.time(), time.time()))
            self.db.commit()

    def _update(self, tid, state, provider, result):
        with self.lock:
            self.db.execute("update tasks set state=?, provider=?, result=?, updated=? where id=?", (state, provider, json.dumps(result), time.time(), tid))
            self.db.commit()

    def get(self, tid, owner=None):
        r = self.db.execute("select * from tasks where id=?", (tid,)).fetchone()
        if not r or (owner and r[1] != owner): return None
        return {"id": r[0], "owner": r[1], "workload": r[2], "spec": json.loads(r[3]), "state": r[4],
                "provider": r[5], "result": json.loads(r[6]) if r[6] else None}

    def counts(self):
        return dict(self.db.execute("select state, count(*) from tasks group by state").fetchall())
