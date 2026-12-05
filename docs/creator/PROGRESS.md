# Desknoty Creator — development progress

Branch: `claude/happy-rubin-hkgtwo` (never merged to main, never deployed).
Resume from this file after a context reset. Update it after each module.

## Architecture (decided)
- Server: Express (`server/creator*.ts`), all routes under `/api/creator` behind
  `requirePlan('pro')`. Workspace middleware (`server/creator-core.ts`) resolves
  the workspace owner (own account, or a team workspace via `X-Creator-Workspace`),
  checks the owner is Pro too, and the member's role permissions.
  `req.creatorUser` = workspace owner id (all data is scoped by it),
  `req.creatorActor` = signed-in user.
- Live link: WebSocket hub in `server/creator.ts`. The server can also ask a
  companion to do work (`askCompanion`) for media jobs and automation.
- Companion (`companion/`): Node, runs on the customer's PC. ADB/emulator/scrcpy
  (phases 2–3), FFmpeg media jobs + video render (phase 4), local AI (phase 4).
- Files: `server/blobs.ts` kind `creator` (private): local disk in dev,
  private Supabase Storage bucket `creator-media` when hosted.
- Scheduler/automation: DB state machine advanced by an in-process tick (2 s)
  and `/api/internal/creator-tick` (for hosts without long-lived timers).

## Phase status
| Phase | Status |
|---|---|
| 1 Shell, Pro gate | done |
| 2 Projects, phones, companion, wall | done |
| 3 Fast mirror, Sync, App/File/Network/ADB | done (audio blocked on this server) |
| Cloud Phones completion (versions, queue, resources, network, audio, apps, files, Windows) | built; cloud-tested where possible; Windows test plan pending (see below) |
| 4 Media, editor, AI | screens live (Media Library, Video Editor, AI Assistant, AI Image, AI Video); server in c5a615d |
| 5 Automation | done (7f765da): studio, visual builder, templates, scheduler, running tasks, history |
| 6 Social | done (e414767): accounts (official OAuth), publisher, calendar, history, analytics; sandbox-tested only |
| 7 API, MCP, webhooks, team, backups, security, docs | done (2ec5916 + docs commit) |

## Log
- Phase 3 report: commit b0edc33.
- Cloud Phones: 75bdd22, d29cf60, 69bbd09, de15530 (branch claude/happy-rubin-hkgtwo).
- Phases 4–7: 69bbd09, de15530, 7f765da, e414767, 2ec5916.

## Cloud Phones test log (cloud test machine: 4 vCPU, 16 GB, Linux, NO KVM → software emulation only)
| Test | Result |
|---|---|
| Android version list (`sdk.images`, API 28+ incl. Google Play) | PASS |
| Download Android 13 image with licence consent; refused without consent | PASS (16 s, progress shown) |
| Create Android 13 / 14 phones (GPU, RAM, Play Store config) | PASS |
| Two phones running at once (Android 13 + Android 14), both live on Device Wall | PASS (overloaded: "System UI isn't responding" on this CPU) |
| Start queue: limit 2 → third phone queued with reason, cancel works | PASS |
| Per-phone RAM/CPU in Computer Resources (`system.stats`) | PASS (a14 2.8 GB, a13 1.4 GB) |
| Software-mode phones now use their configured cores (`-cores`) | PASS: Android 14 cold boot 299 s (vs > 20 min on 1 core) |
| Persistence: marker file → stop → cold start from Creator → marker still there | PASS |
| Backup (320 MB, 12 s) → change config → restore → identical (md5) | PASS |
| Internet: DNS + real HTTP page load (Android 13/14) | PASS |
| Internet: Android HTTPS validation | FAIL here only: this cloud re-signs all HTTPS (egress proxy); must be tested on Windows |
| `net.repair` on Android 11+ (per-network routes, Wi-Fi rejoin) | PASS |
| Audio: scrcpy Opus stream from Android 14 (1580 packets / 31.6 s) | PIPELINE PASS; audible playback not verifiable (no host audio, Android overloaded) |
| App check: Chrome 113 + YouTube 19.17 detected installed (x86_64) | PASS |
| App check: app launch / scroll | NOT VERIFIABLE here: Android user stays in BOOTING/RUNNING_UNLOCKING under software emulation; check now reports this clearly |
| TikTok, Instagram, Pinterest, Facebook, Play Store sign-in | NOT TESTED: needs a Google account and Windows with virtualisation |
| Windows installer (`install-windows.ps1`) | NOT TESTED: no Windows machine available; see CLOUD_PHONES.md test plan |

## Phase 4 test log
| Test | Result |
|---|---|
| Media upload (video + image), thumbnails, duration, storage totals | PASS after fix (per-user folder was not created) |
| Video editor: add clip, text, export 720p (FFmpeg on companion) | PASS: H.264/AAC 720×1280 6 s; text size now matches preview |
| AI caption (Ollama qwen2.5:0.5b, CPU) | PASS (82 s) |
| Background removal RMBG-1.4 | PASS (subject 100 % kept, background 100 % transparent) |
| Image / video generation (ComfyUI) | NOT TESTED: needs ComfyUI + GPU on the customer's PC; UI explains setup |

## Phase 5 test log
| Test | Result |
|---|---|
| Template workflow created and run | PASS |
| Manual workflow with `{{date}}` test run, step log | PASS |
| Autosave (1 save per edit, no loop) | PASS after fix |
| Schedule created; fired by itself after a server restart | PASS |

## Phase 6 test log
| Test | Result |
|---|---|
| Sandbox account connect (OAuth flow end to end) | PASS |
| Publish now (confirmation) → published with result | PASS |
| Schedule (approval) → calendar shows it, drag to reschedule | PASS |
| Analytics refresh | PASS (sandbox has no metrics: 0 updates) |
| Real TikTok / Instagram / Facebook / YouTube / Pinterest / X / Reddit | NOT TESTED: needs developer apps + platform review (SOCIAL_SETUP.md) |

## Phase 7 test log
| Test | Result |
|---|---|
| API key create (one-time reveal), scopes enforced, bad key 401 | PASS |
| MCP `tools/list` + `tools/call list_phones` with the key | PASS |
| Usage log shows API + MCP calls | PASS |
| Webhook create (secret once), real test delivery to an external HTTPS URL, deliveries list, redeliver | PASS (HTTP 405 from test URL recorded, retried) |
| Team invite (link once) → second account accepts → viewer role; custom `automation.run`; refused `developer.manage` and `team.manage`; free member refused | PASS |
| Permissions matrix + per-member toggles | PASS |
| Backups: workspace backup, verify, download (.json.gz), restore overwrite (deleted + renamed item restored, safety backup made) | PASS |
| Developer docs (OpenAPI table, signature sample), Help Centre search + links | PASS |
| Mobile 390 px: Backups, Permissions, API | PASS (tables scroll sideways) |
| Supabase RLS migration for creator tables | WRITTEN, not applied (no deploy) |
