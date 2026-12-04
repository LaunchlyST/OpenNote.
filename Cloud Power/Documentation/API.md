# Cloud Power API

Every call needs the header `Authorization: Bearer <project token>`. Tokens are set with
`CLOUDPOWER_API_KEYS="desknoty:<tok>,app2:<tok>"`. Each project is an isolated tenant
for its tasks and files.

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/status` | – | Live verified totals, providers, quotas, tasks, storage, cost, health |
| GET | `/api/catalogue` | – | Research catalogue (documented allowances, not live) |
| POST | `/api/tasks` | `{"workload":"data","cmd":["python3","job.py"],"timeout":600}` | 202 with the task (`running`, or `queued` with a `reason`) |
| GET | `/api/tasks/{id}` | – | State, provider, stdout, stderr, returncode |
| PUT | `/api/files/{path}` | raw bytes | 201 with `{size, sha256, chunks}` |
| GET | `/api/files/{path}` | – | Raw bytes (integrity-checked) |
| GET | `/api/files` | – | File list and duplicate groups |

Workloads: `automation`, `data`, `testing`, `memory_heavy`, `video_render`, `ai_inference`,
`ai_image`, `ai_video`, `android`. GPU, VRAM, RAM and KVM requirements are listed in `compute/scheduler.py`.

Example from any project:
```bash
curl -H "Authorization: Bearer $TOKEN" -X POST https://power.example.com/api/tasks \
  -d '{"workload":"data","cmd":["python3","-c","print(42)"]}'
```
