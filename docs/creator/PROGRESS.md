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
| 4 Media, editor, AI | in progress |
| 5 Automation | todo |
| 6 Social | todo |
| 7 API, MCP, webhooks, team, backups, security, docs | todo |

## Log
- Phase 3 report: commit b0edc33.
