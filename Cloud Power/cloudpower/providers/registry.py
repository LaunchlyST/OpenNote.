from .worker import WorkerProvider
from .github_actions import GitHubActionsProvider
from .supabase_storage import SupabaseStorageProvider
from .base import ProviderError

TYPES = {"worker": WorkerProvider, "github_actions": GitHubActionsProvider, "supabase_storage": SupabaseStorageProvider}

def build(provider_cfgs, policy):
    """Returns (providers, errors). Disabled/unconfigured providers are reported, never faked."""
    ok, errors = {}, {}
    for c in provider_cfgs:
        if not c.get("enabled", True):
            continue
        try:
            ok[c["id"]] = TYPES[c["type"]](c, policy)
        except (ProviderError, KeyError, Exception) as e:  # noqa: B014 - report every config problem
            errors[c["id"]] = str(e)
    return ok, errors
