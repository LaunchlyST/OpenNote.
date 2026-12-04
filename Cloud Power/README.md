# Cloud Power

Free-only (£0) remote compute and storage manager that projects such as Desknoty can reuse.
It is cloud-only. The control API, the workers and the storage all run on remote cloud infrastructure.
Your PC is only a browser that opens the dashboard. If no suitable remote resource is available,
the task is **queued with a reason**. There is no local provider and no local fallback.

| Folder | Contents |
|---|---|
| `cloudpower/compute` | Scheduler: matches each workload to the most suitable remote CPU, RAM, GPU or VRAM; fails over when a free quota runs out; persistent queue |
| `cloudpower/providers` | Adapters: `worker` (any remote VM), `github_actions`, `supabase_storage` |
| `cloudpower/storage` | Unified storage: chunking, compression, AES-256-GCM, dedupe, replication, tenant isolation, backup and restore |
| `cloudpower/security` | £0 policy and quotas, no-local-endpoint guard, token auth, audit log, encryption |
| `cloudpower/monitoring` | Measures real hardware (runs only on remote workers) |
| `cloudpower/api` | REST API and dashboard server |
| `cloudpower/automation` | `worker_agent` that runs on each remote server |
| `Configuration` | `cloudpower.example.json` plus a **research catalogue** of free providers (documented, not live) |
| `Dashboard` | Web dashboard. It shows only verified, live measurements. |
| `Automation` | GitHub Actions runner workflow and VM install script |
| `Tests` | End-to-end and policy tests: `python3 -m unittest discover -s Tests` |
| `Documentation` | API, deployment and research notes |

Dependencies: Python 3.10 or later, standard library only. `cryptography` is optional and enables encrypted storage. Without it, encryption is refused rather than skipped.
See `Documentation/DEPLOY.md` to go live and `Documentation/API.md` to integrate a project.
