"""GitHub Actions as burst CPU (free: unlimited minutes on public repos; 2,000 min/month on
private repos for GitHub Free). Dispatches Automation/cloudpower-runner.yml and reads the
probe + result the run uploads as an artifact. Specs are only 'verified' once a run reported them."""
import io, json, os, time, zipfile
from .base import Provider, ProviderError, http

API = "https://api.github.com"

class GitHubActionsProvider(Provider):
    kinds = ("compute",)

    def __init__(self, cfg, policy):
        super().__init__(cfg, policy)
        self.repo, self.workflow = cfg["repo"], cfg.get("workflow", "cloudpower-runner.yml")
        self.ref = cfg.get("ref", "main")
        self.token = os.environ.get(cfg["token_env"], "")
        if not self.token:
            raise ProviderError(f"{self.id}: env {cfg['token_env']} not set")
        self.hdr = {"Accept": "application/vnd.github+json"}

    def status(self):
        r = http("GET", f"{API}/repos/{self.repo}/actions/workflows/{self.workflow}", self.token, headers=self.hdr)
        last = self.cfg.get("last_probe")
        return {"online": r.get("state") == "active", "verified": bool(last), "measured": last,
                "documented": self.cfg.get("documented")}

    def submit(self, cmd, timeout=600, **_):
        minutes = max(1, timeout // 60)
        self.policy.authorise(self.cfg, minutes=minutes)
        tag = f"cp-{int(time.time()*1000)}"
        http("POST", f"{API}/repos/{self.repo}/actions/workflows/{self.workflow}/dispatches", self.token,
             {"ref": self.ref, "inputs": {"command": json.dumps(cmd), "tag": tag, "timeout": str(timeout)}}, self.hdr)
        return tag

    def wait(self, tag, poll=10, limit=3600):
        end, run = time.time() + limit, None
        while time.time() < end:
            runs = http("GET", f"{API}/repos/{self.repo}/actions/runs?event=workflow_dispatch&per_page=20", self.token, headers=self.hdr)
            run = next((r for r in runs["workflow_runs"] if tag in (r.get("display_title") or r.get("name") or "")), None)
            if run and run["status"] == "completed":
                break
            time.sleep(poll)
        else:
            raise ProviderError(f"{self.id}: run {tag} did not complete")
        arts = http("GET", run["artifacts_url"], self.token, headers=self.hdr)["artifacts"]
        if not arts:
            raise ProviderError(f"{self.id}: run {tag} produced no result artifact ({run['conclusion']})")
        z = zipfile.ZipFile(io.BytesIO(http("GET", arts[0]["archive_download_url"], self.token, headers=self.hdr, raw=True)))
        result = json.loads(z.read("result.json"))
        self.cfg["last_probe"] = result.get("probe")
        mins = max(1, int(result.get("elapsed", 60)) // 60 + 1)
        self.policy.record(self.id, minutes=mins)
        return result
