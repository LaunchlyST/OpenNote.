import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { resendWebhook } from './mail/webhook.ts'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node'
import { auth } from './auth.ts'
import { sql } from './db.ts'
import { deployRouter } from './deploy.ts'
import { env, googleConfigured, requireEmailVerification, smtpConfigured, resendConfigured } from './env.ts'
import { syncRoles } from './roles.ts'
import { devMailRouter } from './mail/dev-inbox.ts'
import { outboxLog, processOutbox, startMailWorker, transportName } from './mail/index.ts'
import { timingSafeEqual } from 'node:crypto'
import { productionMailProblem, senderProblem, verifyResend, verifySmtp } from './mail/transport.ts'
import { applyMigrations } from './schema.ts'
import { PLANS, planOf, requirePlan } from './plans.ts'
import { validateWorkspace } from './workspace.ts'
import { projectsRouter } from './projects.ts'
import { preferencesRouter } from './preferences.ts'
import { earlyAccessRouter } from './early-access.ts'
import { launchRouter } from './launch.ts'
import { sellerRouter, stripeWebhookHandler } from './seller.ts'
import { productLinksRouter } from './product-links.ts'
import { billing, billingRouter, billingWebhookHandler } from './billing.ts'
import { attachCreatorSockets, companionOwner, companionPairRouter, creatorRouter } from './creator.ts'
import { companionMediaRouter } from './creator-media.ts'
import { hooksRouter, startCreatorWorker, tick as creatorTick } from './creator-tasks.ts'
import { publishDue, socialPublicRouter } from './creator-social.ts'
import { deliverDue } from './creator-dev.ts'
import { apiV1Router, mcpRouter } from './creator-api.ts'

// Additive only: adds missing tables/columns (e.g. user.role), never drops data.
await applyMigrations({ quiet: true })
const { admins } = await syncRoles()
startMailWorker()
{
  const problem = productionMailProblem()
  if (problem) console.error(`[mail] EMAIL IS OFF: ${problem} Verification and reset emails will be marked failed, not sent.`)
  const sender = senderProblem()
  if (sender) console.error(`[mail] ${sender}`)
  // Prove the provider login works now, not when the first user signs up.
  const provider = transportName()
  if (provider === 'resend') {
    void verifyResend().then((r) =>
      r.ok
        ? console.log(`[mail] Resend API OK (from ${env.resend.from}) — transactional email goes through Resend.`)
        : console.error(`[mail] RESEND CHECK FAILED: ${r.error} — queued emails will retry and then be marked failed.`),
    )
  }
  if (provider === 'smtp') {
    void verifySmtp().then((r) =>
      r.ok
        ? console.log(`[mail] SMTP login OK (${env.smtp.host}:${env.smtp.port}, ${env.smtp.secure || env.smtp.requireTLS ? "encrypted" : "UNENCRYPTED — local catcher only"})`)
        : console.error(`[mail] SMTP LOGIN FAILED (${env.smtp.host}:${env.smtp.port}): ${r.error} — emails will retry and then be marked failed.`),
    )
  }
}

const app = express()
app.disable('x-powered-by')
// Behind a reverse proxy (a Node host, nginx, Fly…) so Secure cookies and
// client IPs for rate limiting are read from X-Forwarded-* headers.
app.set('trust proxy', 1)

// Cross-origin support: when the frontend is hosted separately from this API
// (for example a static site on GitHub Pages), the browser calls this server
// from another origin. Allow those origins and their credentials, and answer
// preflight requests, so the httpOnly session cookie can travel with them.
const allowedOrigins = new Set([env.baseURL, ...env.trustedOrigins].map((o) => o.replace(/\/+$/, '')))
app.use((req, res, next) => {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.replace(/\/+$/, '') : ''
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Credentials', 'true')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-File-Name, Accept, X-File-Name, X-Early-Access')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    res.setHeader('Access-Control-Expose-Headers', 'set-auth-token')
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end()
    return
  }
  next()
})

// Better Auth must see the raw request body, so it is mounted before any
// body parser.
// When the API's public URL has a path (Supabase serves it under
// /functions/v1), Better Auth expects that prefix on the request path too.
const authPrefix = new URL(env.baseURL).pathname.replace(/\/+$/, '')
const authHandler = toNodeHandler(auth)
app.all('/api/auth/*splat', (req, res) => {
  if (authPrefix && !req.url.startsWith(`${authPrefix}/`)) req.url = authPrefix + req.url
  return authHandler(req, res)
})

// Stripe signs the raw body, so its webhook is mounted before the JSON parser.
app.post('/api/stripe/webhook', ...stripeWebhookHandler())
// Desknoty Pro subscriptions: a separate webhook and secret from seller payments.
app.post('/api/billing/webhook', ...billingWebhookHandler())
// Resend delivery events (bounces): raw body, signature checked inside.
app.post('/api/mail/resend-webhook', express.raw({ type: () => true, limit: '1mb' }), (req, res, next) => { resendWebhook(req, res).catch(next) })

const jsonBody = express.json({ limit: '2mb' })
app.use((req, res, next) => /^\/api\/seller\/products\/[^/]+\/file$/.test(req.path) || req.path === '/api/seller/media' ? next() : jsonBody(req, res, next))

/**
 * Scheduled email run (Supabase Cron calls this every minute): hosted
 * functions do not keep a background timer alive between requests.
 * Protected by CRON_SECRET; does nothing when it is not set.
 */
app.post('/api/internal/outbox', async (req, res) => {
  const secret = process.env.CRON_SECRET ?? ''
  const got = String(req.headers['x-cron-secret'] ?? '')
  if (!secret || got.length !== secret.length || !timingSafeEqual(Buffer.from(got), Buffer.from(secret))) return void res.status(404).end()
  await processOutbox()
  res.json({ ok: true, transport: transportName() })
})

/** Which sign-in options the UI should offer. Contains no secrets. */
app.get('/api/auth-config', (_req, res) => {
  res.json({ google: googleConfigured, emailVerificationRequired: requireEmailVerification, emailEnabled: smtpConfigured || resendConfigured })
})

interface AuthedRequest extends Request {
  userId?: string
}

async function requireUser(req: AuthedRequest, res: Response, next: NextFunction) {
  try {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
    if (!session) {
      res.status(401).json({ error: 'Not signed in.' })
      return
    }
    req.userId = session.user.id
    next()
  } catch (err) {
    next(err)
  }
}

const GET_WORKSPACE = 'SELECT data, "updatedAt" FROM workspace WHERE "userId" = ?'
const PUT_WORKSPACE = `INSERT INTO workspace ("userId", data, "updatedAt") VALUES (?, ?, ?)
   ON CONFLICT ("userId") DO UPDATE SET data = excluded.data, "updatedAt" = excluded."updatedAt"`

/** The signed-in user's own workspace. There is no way to address anyone else's. */
app.get('/api/workspace', requireUser, async (req: AuthedRequest, res) => {
  const row = await sql.get<{ data: string; updatedAt: string }>(GET_WORKSPACE, req.userId!)
  res.set('Cache-Control', 'no-store')
  res.json(row ? { data: JSON.parse(row.data), updatedAt: row.updatedAt } : { data: null })
})

app.put('/api/workspace', requireUser, async (req: AuthedRequest, res) => {
  const data = (req.body as { data?: unknown } | undefined)?.data
  const problem = validateWorkspace(data)
  if (problem) {
    res.status(400).json({ error: `Invalid workspace: ${problem}.` })
    return
  }
  const updatedAt = new Date().toISOString()
  await sql.run(PUT_WORKSPACE, req.userId!, JSON.stringify(data), updatedAt)
  res.json({ ok: true, updatedAt })
})

// Each user's projects (independent calendars), filed under Free or Pro.
app.use('/api/projects', projectsRouter())

// Account-wide preferences (General, Appearance, Notifications).
app.use('/api/preferences', preferencesRouter())

// Early-access gate: the invite code for the landing page is checked here,
// on the server, and remembered in an httpOnly signed cookie.
app.use(earlyAccessRouter)
app.use(launchRouter)

// Seller Studio: stores, products, payouts, checkout and downloads.
app.use(sellerRouter())

// Short product links. Mounted before the /api 404 and the SPA fallback so
// Express can issue a real 302; GitHub Pages uses the SPA bootstrap instead.
app.use(productLinksRouter())

// Deployment controls. Gated on a signed-in account with the admin role, and inert while DEPLOY_ENABLED is not "true".
app.use('/api/deploy', deployRouter())

/** The signed-in user's plan and what it includes. */
app.get('/api/plan', requireUser, async (req: AuthedRequest, res) => {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
  const plan = planOf(session?.user as { plan?: string })
  res.set('Cache-Control', 'no-store').json({ plan, name: PLANS[plan].name, features: PLANS[plan].features, proAvailable: billing.configured, billingMode: billing.mode })
})

// Pro checkout, portal and status (Stripe test mode until live is approved).
// Without a Stripe test key, checkout is refused and nobody can be charged.
app.use(billingRouter())

// Desknoty Creator: Pro only, checked on the server for every request.
app.use(companionPairRouter())
app.use(companionMediaRouter(companionOwner))
app.use(hooksRouter())
app.use(socialPublicRouter())
app.use(mcpRouter(env.apiPort))
app.use('/api/v1', apiV1Router())
app.use('/api/creator', requirePlan('pro'), creatorRouter())
// Creator background work: task queue + schedules, scheduled posts, webhook deliveries.
startCreatorWorker()
setInterval(() => { void publishDue(); void deliverDue() }, 5000)
/** Same work for hosts without long-lived timers (Supabase Cron, every minute). */
app.post('/api/internal/creator-tick', async (req, res) => {
  const secret = process.env.CRON_SECRET ?? ''
  const got = String(req.headers['x-cron-secret'] ?? '')
  if (!secret || got.length !== secret.length || !timingSafeEqual(Buffer.from(got), Buffer.from(secret))) return void res.status(404).end()
  await creatorTick(); await publishDue(); await deliverDue()
  res.json({ ok: true })
})

// Pro-only API surface. Nothing lives here yet; the guard is in place so a
// Free account can never reach Pro functionality once it does.
app.use('/api/pro', requirePlan('pro'), (_req, res) => {
  res.status(404).json({ error: 'Not found.' })
})

// Email delivery log for administrators: status only, never bodies or links.
app.get('/api/admin/mail-log', requireUser, async (req: AuthedRequest, res) => {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
  if ((session?.user as { role?: string } | undefined)?.role !== 'admin') {
    res.status(403).json({ error: 'Administrators only.' })
    return
  }
  res.set('Cache-Control', 'no-store').json({ transport: transportName(), messages: await outboxLog(100) })
})

// Development inbox: read what OpenNote "sent", without any mail server.
// Never mounted in production.
if (!env.isProduction) app.use('/api/dev/mail', devMailRouter())

// In production the same server also serves the built single-page app.
const dist = resolve('dist')
// Unknown API paths are a 404, never the single-page app's HTML.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found.' })
})

if (env.isProduction && existsSync(dist)) {
  app.use(express.static(dist, { index: false, maxAge: '1h' }))
  // The app shell is never cached, so Back after sign-out re-checks the session.
  app.get('*splat', (_req, res) => res.set('Cache-Control', 'no-store').sendFile(resolve(dist, 'index.html')))
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err)
  res.status(500).json({ error: 'Something went wrong.' })
})

const httpServer = app.listen(env.apiPort, () => {
  console.log(`OpenNote API listening on http://localhost:${env.apiPort}`)
  console.log(`  Administrators: ${admins.length ? admins.join(', ') : 'none (set ADMIN_EMAILS and verify the address)'}`)
  console.log(`  Email delivery: ${transportName() === 'resend' ? `Resend API (from ${env.resend.from})` : transportName() === 'smtp' ? `SMTP via ${env.smtp.host}:${env.smtp.port}` : transportName() === 'local' ? 'local dev inbox → http://localhost:5173/api/dev/mail' : 'OFF — set SMTP_HOST / RESEND_API_KEY'}`)
  console.log(`  Google sign-in: ${googleConfigured ? 'on' : 'off (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)'}`)
  console.log(`  Email verification required: ${requireEmailVerification ? 'yes' : 'no'}`)
})

attachCreatorSockets(httpServer)
