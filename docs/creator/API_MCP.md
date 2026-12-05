# Desknoty Creator API, MCP and webhooks

## REST API
- Base: `https://<site>/api/v1` — reference: `/api/v1/openapi.json` (OpenAPI 3).
- Auth: `Authorization: Bearer dsk_live_…`. Create keys in **Creator → API**.
  Keys are shown once; only a SHA-256 hash is stored. Keys can expire and be revoked.
- Scopes: `devices:read|write`, `media:read|write`, `automation:read|write`,
  `publishing:read|write`, `activity:read`. A key reaches only its owner's workspace.
- Per-key rate limit (default 120/min, 429 when exceeded). Every call is logged
  (Creator → API → usage). The key owner must have Pro (402 otherwise).

## MCP
- Endpoint: `POST https://<site>/api/mcp` (Streamable HTTP, JSON responses),
  same Bearer key and scopes. `tools/list`, `tools/call`.
- Claude Code: `claude mcp add --transport http desknoty https://<site>/api/mcp --header "Authorization: Bearer dsk_live_…"`
- Tools that change things are marked (non-read-only annotations, "asks first")
  so clients confirm with the user. Publishing only schedules approved drafts.
- The tool list is visible in **Creator → MCP Integration**.

## Webhooks
- Events: `task.done`, `task.failed`, `task.cancelled`, `post.published`,
  `post.failed`, `media.uploaded`, `backup.done`, `automation.event`,
  `computer.offline` (or `*`).
- Headers: `Desknoty-Event`, `Desknoty-Delivery`, `Desknoty-Signature: t=<unix>,v1=<hex>`
  where `v1 = HMAC-SHA256(secret, "<t>.<raw body>")`. Reject timestamps older than 5 minutes.
- HTTPS only; private, loopback and `.local/.internal` addresses are refused,
  and every resolved address is re-checked at connect time (DNS rebinding).
- Retries with backoff; deliveries list with response code/body; manual redeliver;
  secret rotation; pause/resume.
