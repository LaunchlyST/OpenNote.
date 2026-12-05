/**
 * Public Creator API (/api/v1, API-key auth) and the MCP server (/api/mcp).
 *
 * /api/v1 serves the same routes as the dashboard (so behaviour never
 * drifts), limited by the key's scopes and rate limit and logged per call.
 * The MCP server exposes a curated set of tools over Streamable HTTP; tools
 * that change devices, publish or delete need `confirm: true`, which an MCP
 * client should only send after its user agreed.
 */
import { Router } from 'express'
import type { Request, Response } from 'express'
import { keyAuth, withApiKey } from './creator-core.ts'
import { creatorFeatures } from './creator.ts'
import { EVENTS } from './creator-dev.ts'

export function apiV1Router() {
  const r = Router()
  r.get('/openapi.json', (_req, res) => res.json(openapi()))
  r.use(withApiKey('api'))
  r.get('/me', (req: Request & { cw?: { owner: string; perms: Set<string> } }, res) => res.json({ workspace: req.cw!.owner, permissions: [...req.cw!.perms] }))
  r.use(creatorFeatures())
  return r
}

/* ---------------- OpenAPI ---------------- */

type Op = [method: string, path: string, summary: string, scope: string, body?: Record<string, unknown>]
const OPS: Op[] = [
  ['get', '/me', 'Who this key belongs to and what it may do', 'any'],
  ['get', '/computers', 'Connected computers (desktop companions)', 'devices:read'],
  ['post', '/computers/{computerId}/ops', 'Run a device operation on a computer', 'devices:write', { op: 'app.launch', args: { serial: 'emulator-5554', pkg: 'com.android.settings' } }],
  ['get', '/items/{kind}', 'List projects, phones, groups, browser profiles, video projects or workflows (kind)', 'devices:read / media:read / automation:read'],
  ['post', '/items/{kind}', 'Create an item', 'devices:write / media:write / automation:write', { name: 'Pixel test', data: {}, projectId: null }],
  ['patch', '/items/{kind}/{id}', 'Update an item', 'devices:write / media:write / automation:write', { name: 'New name', data: {} }],
  ['delete', '/items/{kind}/{id}', 'Move an item to the bin (restorable)', 'devices:write / media:write / automation:write'],
  ['get', '/media', 'List media (folder, q, type, sort, bin=1)', 'media:read'],
  ['post', '/media/upload', 'Upload a file (raw body; X-File-Name, X-Folder-Id headers)', 'media:write'],
  ['get', '/media/{id}/raw', 'Download / stream a file (supports Range)', 'media:read'],
  ['post', '/media/folders', 'Create a folder', 'media:write', { name: 'Clips', parentId: null }],
  ['post', '/media/{id}/convert', 'Convert, compress or resize (runs on your computer)', 'media:write', { preset: 'resize-916' }],
  ['post', '/media/transfer', 'Copy media to phones', 'media:read + devices:write', { ids: ['med_…'], computerId: '…', serials: ['emulator-5554'] }],
  ['get', '/media/usage', 'Storage use', 'media:read'],
  ['get', '/tasks', 'Tasks (status=active|history|queued|running|done|failed)', 'automation:read'],
  ['get', '/tasks/{id}', 'One task with its log', 'automation:read'],
  ['post', '/tasks/{id}/{action}', 'pause | resume | cancel | retry | restart | priority', 'automation:write'],
  ['post', '/workflows/{id}/run', 'Run a workflow (test: true skips external actions)', 'automation:write', { vars: {}, test: false }],
  ['post', '/workflows/validate', 'Check a workflow graph', 'automation:read', { graph: { nodes: [], edges: [] } }],
  ['get', '/schedules', 'Schedules', 'automation:read'],
  ['post', '/schedules', 'Create a schedule', 'automation:write', { name: 'Daily', target: { type: 'workflow', workflowId: '…' }, rule: { freq: 'daily', at: '09:00' }, tz: 'Europe/London' }],
  ['get', '/social/accounts', 'Connected social accounts (no tokens)', 'publishing:read'],
  ['get', '/social/posts', 'Posts (status, from, to)', 'publishing:read'],
  ['post', '/social/posts', 'Create a draft post', 'publishing:write', { caption: 'Hello', title: '', mediaIds: [], targets: [{ accountId: 'soc_…' }] }],
  ['post', '/social/posts/{id}/schedule', 'Schedule a post (approve: true to approve it too)', 'publishing:write', { when: '2027-01-01T09:00:00Z', approve: false }],
  ['post', '/social/posts/{id}/publish', 'Publish now', 'publishing:write'],
  ['get', '/social/analytics', 'Platform-reported metrics', 'publishing:read'],
  ['get', '/activity', 'Audit log', 'activity:read'],
]
export function openapi() {
  const paths: Record<string, Record<string, unknown>> = {}
  for (const [method, path, summary, scope, body] of OPS) {
    const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }))
    ;(paths[path] ??= {})[method] = {
      summary, description: `Scope: ${scope}`, parameters: params.length ? params : undefined,
      requestBody: body ? { content: { 'application/json': { schema: { type: 'object' }, example: body } } } : undefined,
      responses: { 200: { description: 'OK' }, 401: { description: 'Missing or invalid key' }, 403: { description: 'Scope not granted' }, 429: { description: 'Rate limited' } },
    }
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Desknoty Creator API', version: '1.0.0', description: `Authenticate with "Authorization: Bearer dsk_live_…". Webhook events: ${EVENTS.join(', ')}.` },
    servers: [{ url: '/api/v1' }],
    components: { securitySchemes: { key: { type: 'http', scheme: 'bearer' } } },
    security: [{ key: [] }],
    paths,
  }
}

/* ---------------- MCP (Streamable HTTP, JSON responses) ---------------- */

interface Tool { name: string; description: string; scope: string; confirm?: string; input: Record<string, unknown>; call: (a: Record<string, unknown>) => [string, string, unknown?] }
const s = (type: string, description: string, extra: Record<string, unknown> = {}) => ({ type, description, ...extra })
const TOOLS: Tool[] = [
  { name: 'list_computers', description: 'List computers running the Desknoty companion, and whether they are online.', scope: 'devices:read', input: {}, call: () => ['GET', '/computers'] },
  { name: 'list_phones', description: 'List saved phone profiles.', scope: 'devices:read', input: {}, call: () => ['GET', '/items/phone'] },
  { name: 'phone_action', description: 'Run an action on a phone through its computer: devices, phone.start, phone.stop, app.launch {pkg}, url.open {url}, screenshot, input.tap {nx, ny}, input.text {text}, apps.list, net.test.', scope: 'devices:write', confirm: 'This changes a phone.',
    input: { computerId: s('string', 'Computer id'), op: s('string', 'Operation'), args: s('object', 'Operation arguments, e.g. {"serial":"emulator-5554","pkg":"com.android.settings"}') },
    call: (a) => ['POST', `/computers/${encodeURIComponent(String(a.computerId))}/ops`, { op: a.op, args: a.args ?? {} }] },
  { name: 'list_media', description: 'List Media Library files and folders.', scope: 'media:read', input: { folder: s('string', 'Folder id (empty = top)'), q: s('string', 'Search text') },
    call: (a) => ['GET', `/media?folder=${encodeURIComponent(String(a.folder ?? ''))}&q=${encodeURIComponent(String(a.q ?? ''))}`] },
  { name: 'convert_media', description: 'Convert, compress or resize a media file on the user’s computer (presets: mp4-h264, mp4-compress, webm, gif, mp3, aac, wav, jpg, png, webp, image-compress, resize-916, resize-11, resize-169, thumbnail).', scope: 'media:write',
    input: { mediaId: s('string', 'Media id'), preset: s('string', 'Preset') }, call: (a) => ['POST', `/media/${encodeURIComponent(String(a.mediaId))}/convert`, { preset: a.preset }] },
  { name: 'list_workflows', description: 'List automation workflows.', scope: 'automation:read', input: {}, call: () => ['GET', '/items/workflow'] },
  { name: 'run_workflow', description: 'Run a workflow. test=true skips posting and webhooks.', scope: 'automation:write', confirm: 'A real run may change phones or create posts.',
    input: { workflowId: s('string', 'Workflow id'), test: s('boolean', 'Test run'), vars: s('object', 'Variables') }, call: (a) => ['POST', `/workflows/${encodeURIComponent(String(a.workflowId))}/run`, { test: Boolean(a.test), vars: a.vars ?? {} }] },
  { name: 'list_tasks', description: 'List tasks: status active | history | failed.', scope: 'automation:read', input: { status: s('string', 'Filter') }, call: (a) => ['GET', `/tasks?status=${encodeURIComponent(String(a.status ?? ''))}&limit=50`] },
  { name: 'get_task', description: 'One task with its log.', scope: 'automation:read', input: { id: s('string', 'Task id') }, call: (a) => ['GET', `/tasks/${encodeURIComponent(String(a.id))}`] },
  { name: 'cancel_task', description: 'Cancel a queued or running task.', scope: 'automation:write', confirm: 'Cancelling stops the work.', input: { id: s('string', 'Task id') }, call: (a) => ['POST', `/tasks/${encodeURIComponent(String(a.id))}/cancel`] },
  { name: 'list_social_accounts', description: 'Connected social accounts.', scope: 'publishing:read', input: {}, call: () => ['GET', '/social/accounts'] },
  { name: 'list_posts', description: 'Posts with status and results.', scope: 'publishing:read', input: { status: s('string', 'draft,scheduled,published,failed') }, call: (a) => ['GET', `/social/posts?status=${encodeURIComponent(String(a.status ?? ''))}`] },
  { name: 'create_draft_post', description: 'Create a draft post (not published).', scope: 'publishing:write',
    input: { caption: s('string', 'Text'), title: s('string', 'Title (YouTube, Reddit, Pinterest)'), mediaIds: s('array', 'Media ids', { items: { type: 'string' } }), accountIds: s('array', 'Account ids', { items: { type: 'string' } }) },
    call: (a) => ['POST', '/social/posts', { caption: a.caption, title: a.title ?? '', mediaIds: a.mediaIds ?? [], targets: ((a.accountIds as string[]) ?? []).map((accountId) => ({ accountId })) }] },
  { name: 'schedule_post', description: 'Schedule a draft post.', scope: 'publishing:write', confirm: 'Scheduled posts are published at that time.', input: { postId: s('string', 'Post id'), when: s('string', 'ISO date-time') }, call: (a) => ['POST', `/social/posts/${encodeURIComponent(String(a.postId))}/schedule`, { when: a.when }] },
  { name: 'publish_post', description: 'Publish a post now to its accounts.', scope: 'publishing:write', confirm: 'This publishes publicly on social networks.', input: { postId: s('string', 'Post id') }, call: (a) => ['POST', `/social/posts/${encodeURIComponent(String(a.postId))}/publish`] },
  { name: 'generate_text', description: 'Generate text with the user’s local AI model. tool: assistant | ideas | hooks | script | caption | hashtags | product | thumbnail.', scope: 'media:write',
    input: { tool: s('string', 'Tool'), inputs: s('object', 'e.g. {"topic":"…"} or {"prompt":"…"}') }, call: (a) => ['POST', '/ai/generate', { tool: a.tool ?? 'assistant', inputs: a.inputs ?? {} }] },
]

/** Tool list for the dashboard's MCP page (no handlers). */
export const mcpToolList = () => TOOLS.map((t) => ({ name: t.name, description: t.description, scope: t.scope, confirm: t.confirm ?? null, input: t.input }))

export function mcpRouter(port: number) {
  const r = Router()
  r.get('/api/mcp', (_req, res) => res.status(405).set('Allow', 'POST').json({ error: 'Use POST (MCP Streamable HTTP).' }))
  r.post('/api/mcp', async (req: Request, res: Response) => {
    const cw = await keyAuth(req.headers.authorization)
    if ('error' in cw) return void res.status(cw.status).set('WWW-Authenticate', 'Bearer').json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: cw.error } })
    const handle = async (m: { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown> }) => {
      const ok = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result })
      const err = (code: number, message: string) => ({ jsonrpc: '2.0', id: m.id ?? null, error: { code, message } })
      switch (m.method) {
        case 'initialize': return ok({ protocolVersion: String(m.params?.protocolVersion ?? '2025-06-18'), capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'desknoty-creator', version: '1.0.0' }, instructions: 'Desknoty Creator: phones, media, automation and publishing for one workspace. Ask the user before calling tools that need confirm: true.' })
        case 'ping': return ok({})
        case 'notifications/initialized': case 'notifications/cancelled': return null
        case 'tools/list': return ok({ tools: TOOLS.map((t) => ({
          name: t.name, description: `${t.description}${t.confirm ? ` Requires confirm: true (${t.confirm})` : ''} Scope: ${t.scope}.`,
          inputSchema: { type: 'object', properties: { ...t.input, ...(t.confirm ? { confirm: s('boolean', 'Set true only after the user agreed to this action.') } : {}) } },
          annotations: { readOnlyHint: !t.confirm && t.call({})[0] === 'GET', destructiveHint: Boolean(t.confirm), openWorldHint: t.name.includes('post') },
        })) })
        case 'tools/call': {
          const t = TOOLS.find((x) => x.name === m.params?.name)
          if (!t) return err(-32602, 'Unknown tool.')
          const args = (m.params?.arguments ?? {}) as Record<string, unknown>
          if (t.confirm && args.confirm !== true) return ok({ isError: true, content: [{ type: 'text', text: `Confirmation needed: ${t.confirm} Ask the user, then call ${t.name} again with confirm: true.` }] })
          const [method, path, body] = t.call(args)
          // The tool runs as a normal API call with the same key, so scopes, rate limits and audit apply.
          const resp = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, { method, headers: { Authorization: String(req.headers.authorization), 'Content-Type': 'application/json', 'X-Via': 'mcp' }, body: body ? JSON.stringify(body) : undefined })
          const text = await resp.text()
          return ok({ isError: !resp.ok, content: [{ type: 'text', text: text.slice(0, 50_000) }] })
        }
        default: return m.id === undefined ? null : err(-32601, `Unknown method ${m.method}.`)
      }
    }
    const body = req.body
    if (Array.isArray(body)) { const out = (await Promise.all(body.map(handle))).filter(Boolean); return void (out.length ? res.json(out) : res.status(202).end()) }
    const out = await handle(body ?? {})
    if (!out) return void res.status(202).end()
    res.json(out)
  })
  return r
}
