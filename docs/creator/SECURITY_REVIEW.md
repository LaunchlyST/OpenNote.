# Creator security review (development branch, 2026-12-05)

Scope: `server/creator*.ts`, `server/blobs.ts`, `companion/`, Creator UI.
Method: code review of every route group plus live tests on the dev server.

| Area | Finding | Status |
|---|---|---|
| Pro gate | `/api/creator` behind `requirePlan('pro')`; workspace owner must also be Pro; API keys check the owner's plan (402) | OK, tested (free member refused) |
| Authorisation | Every feature route uses `can(<permission>)`; roles owner/admin/editor/operator/viewer + per-member add/remove | OK, tested (viewer refused `developer.manage`, `team.manage`) |
| Data isolation | All queries scoped by workspace owner id (`req.creatorUser`); ids from other users return 404 | OK |
| Team | Invite token random 24 bytes, stored hashed, 7-day expiry, must match the signed-in email; only owner manages admins; removal immediate | OK, tested |
| API keys | 24 random bytes, SHA-256 at rest, shown once, scopes, expiry, revocation, per-key rate limit, call log | OK, tested (bad key 401, scope limits) |
| Webhooks | HTTPS only, SSRF guard incl. DNS-rebinding check, no redirects followed, HMAC signature with timestamp, secret AES-256-GCM at rest | OK, tested (real delivery) |
| Social tokens | AES-256-GCM at rest, erased on disconnect, hashed single-use OAuth state, PKCE for X | OK |
| Companion link | Paired per computer with a one-time code; companion token hashed; WebSocket refused for non-Pro sessions | OK |
| Uploads | Size limits, per-user folders; error messages no longer leak server paths (fixed this phase) | Fixed |
| Backups | No secrets in workspace snapshots; SHA-256 checksum verified on restore; overwrite/delete need typed confirmation; safety backup before restore | OK, tested |
| Supabase | All public tables revoke anon/authenticated + RLS; new migration `20261205000000_creator_tables_rls.sql` enables RLS on creator tables | Migration written, not applied (no deploy) |
| Automation/social | No fingerprint spoofing, no anti-detection, no captcha bypass; publishing only via official APIs and user approval | OK by design |

Open items (need the owner / production):
- Apply the RLS migration when Creator is deployed.
- Set a strong `BETTER_AUTH_SECRET` (also the encryption key source) in production.
- Platform app reviews (see SOCIAL_SETUP.md).
