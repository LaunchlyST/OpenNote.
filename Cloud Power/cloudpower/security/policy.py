"""Free-only policy: hard £0 spend cap, per-provider monthly quotas, no paid upgrades,
no local fallback. Every allocation goes through `Policy.authorise`."""
import ipaddress, json, os, threading, time
from urllib.parse import urlparse

class PolicyViolation(RuntimeError):
    pass

def month_key(t=None):
    return time.strftime("%Y-%m", time.gmtime(t or time.time()))

class Policy:
    def __init__(self, limits, usage_path):
        self.limits, self.usage_path, self.lock = limits, usage_path, threading.Lock()
        self.usage = {}
        if os.path.exists(usage_path):
            with open(usage_path) as f:
                self.usage = json.load(f)

    # -- spending -------------------------------------------------------
    def check_cost(self, provider_cfg):
        cap = float(self.limits.get("monthly_spend_cap_gbp", 0))
        if cap != 0:
            raise PolicyViolation("spend cap must be £0 for Cloud Power")
        if provider_cfg.get("paid_allowed") or provider_cfg.get("billing_enabled"):
            raise PolicyViolation(f"{provider_cfg['id']}: paid/billing-enabled providers are refused")
        if provider_cfg.get("tier") == "trial" and not self.limits.get("allow_time_limited_trials", False):
            raise PolicyViolation(f"{provider_cfg['id']}: time-limited trials are disabled")

    # -- no hidden local processing ------------------------------------
    def check_remote(self, url):
        host = urlparse(url).hostname or ""
        local = host in ("localhost", "") or host.endswith(".local")
        try:
            ip = ipaddress.ip_address(host)
            local = local or ip.is_loopback or ip.is_private or ip.is_link_local
        except ValueError:
            pass
        if local and os.environ.get("CLOUDPOWER_ALLOW_LOOPBACK_TEST") != "1":
            raise PolicyViolation(f"{url}: refusing local/private endpoint (no local fallback)")
        if not url.startswith("https://") and not local:
            raise PolicyViolation(f"{url}: remote endpoints must use HTTPS")

    # -- quotas -----------------------------------------------------------
    def used(self, pid, metric):
        return self.usage.get(month_key(), {}).get(pid, {}).get(metric, 0)

    def remaining(self, provider_cfg, metric):
        q = provider_cfg.get("free_quota", {}).get(metric)
        return None if q is None else max(0, q - self.used(provider_cfg["id"], metric))

    def authorise(self, provider_cfg, **want):
        self.check_cost(provider_cfg)
        for metric, amount in want.items():
            rem = self.remaining(provider_cfg, metric)
            if rem is not None and amount > rem:
                raise PolicyViolation(f"{provider_cfg['id']}: free {metric} quota exhausted ({rem} left, {amount} wanted)")

    def record(self, pid, **amounts):
        with self.lock:
            m = self.usage.setdefault(month_key(), {}).setdefault(pid, {})
            for k, v in amounts.items():
                m[k] = m.get(k, 0) + v
            os.makedirs(os.path.dirname(os.path.abspath(self.usage_path)), exist_ok=True)
            with open(self.usage_path, "w") as f:
                json.dump(self.usage, f, indent=1)
