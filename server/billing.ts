import express from 'express'
import type { Request, Response } from 'express'
import Stripe from 'stripe'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from './auth.ts'
import { sql } from './db.ts'
import { env } from './env.ts'

/**
 * Desknoty Pro subscriptions through Stripe Checkout + Customer Portal.
 *
 * Separate from the seller checkout in seller.ts: its own webhook endpoint,
 * its own webhook secret and its own table, so store payments are untouched.
 *
 * Test mode only until the owner approves going live. Live mode needs BOTH
 * PRO_BILLING_MODE=live and PRO_BILLING_LIVE_APPROVED=true; otherwise the test
 * key is used and a live key is refused.
 *
 *   STRIPE_TEST_SECRET_KEY (or STRIPE_SECRET_KEY=sk_test_…)   required
 *   STRIPE_PRO_PRICE_ID      optional: a recurring Price; else £9/month is created inline
 *   STRIPE_BILLING_WEBHOOK_SECRET   whsec_… for /api/billing/webhook
 */
const live = process.env.PRO_BILLING_MODE === 'live' && process.env.PRO_BILLING_LIVE_APPROVED === 'true'
const key = (live ? process.env.STRIPE_LIVE_SECRET_KEY : process.env.STRIPE_TEST_SECRET_KEY || process.env.STRIPE_SECRET_KEY || '')?.trim() ?? ''
const keyOk = live ? key.startsWith('sk_live_') || key.startsWith('rk_live_') : key.startsWith('sk_test_') || key.startsWith('rk_test_')
const priceId = (process.env.STRIPE_PRO_PRICE_ID ?? '').trim()
const webhookSecret = (process.env.STRIPE_BILLING_WEBHOOK_SECRET ?? '').trim()
const apiBase = env.isProduction ? '' : (process.env.STRIPE_API_BASE ?? '').trim()

export const billing = { configured: keyOk, mode: live ? 'live' : 'test' as 'live' | 'test' }

let client: Stripe | null = null
function stripe(): Stripe | null {
  if (!keyOk) return null
  if (!client) {
    const opts: Stripe.StripeConfig = { maxNetworkRetries: 2, appInfo: { name: 'Desknoty Pro' }, httpClient: Stripe.createFetchHttpClient() }
    if (apiBase) { const u = new URL(apiBase); Object.assign(opts, { host: u.hostname, port: Number(u.port), protocol: u.protocol.replace(':', '') }) }
    client = new Stripe(key, opts)
  }
  return client
}

export async function ensureBillingTables() {
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS pro_subscription (
      "userId" TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
      "customerId" TEXT,
      "subscriptionId" TEXT,
      status TEXT NOT NULL DEFAULT 'none',
      mode TEXT NOT NULL DEFAULT 'test',
      "updatedAt" TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pro_stripe_event (id TEXT PRIMARY KEY, type TEXT NOT NULL, "receivedAt" TEXT NOT NULL);
  `)
}

const ACTIVE = new Set(['active', 'trialing'])
const origin = () => env.baseURL.replace(/\/$/, '')
async function sessionUser(req: Request) {
  const s = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
  return s?.user as { id: string; email: string; plan?: string } | undefined
}

/** Sets the plan from a subscription status. Never downgrades an account granted Pro by PRO_EMAILS. */
async function applyStatus(userId: string, customerId: string | null, subscriptionId: string | null, status: string) {
  const t = new Date().toISOString()
  await sql.run(
    `INSERT INTO pro_subscription ("userId", "customerId", "subscriptionId", status, mode, "updatedAt") VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT ("userId") DO UPDATE SET "customerId" = COALESCE(excluded."customerId", pro_subscription."customerId"), "subscriptionId" = COALESCE(excluded."subscriptionId", pro_subscription."subscriptionId"), status = excluded.status, mode = excluded.mode, "updatedAt" = excluded."updatedAt"`,
    userId, customerId, subscriptionId, status, billing.mode, t,
  )
  const user = await sql.get<{ email: string }>('SELECT email FROM "user" WHERE id = ?', userId)
  const granted = user && env.proEmails.includes(user.email.toLowerCase())
  if (ACTIVE.has(status)) await sql.run(`UPDATE "user" SET plan = 'pro' WHERE id = ?`, userId)
  else if (!granted) await sql.run(`UPDATE "user" SET plan = 'free' WHERE id = ?`, userId)
}

export function billingRouter() {
  const r = express.Router()

  r.get('/api/billing/status', async (req, res) => {
    const u = await sessionUser(req)
    if (!u) return void res.status(401).json({ error: 'Not signed in.' })
    const sub = await sql.get<{ status: string; mode: string }>('SELECT status, mode FROM pro_subscription WHERE "userId" = ?', u.id)
    res.set('Cache-Control', 'no-store').json({ available: billing.configured, mode: billing.mode, status: sub?.status ?? 'none', plan: u.plan === 'pro' ? 'pro' : 'free' })
  })

  r.post('/api/billing/checkout', async (req, res) => {
    const u = await sessionUser(req)
    if (!u) return void res.status(401).json({ error: 'Not signed in.' })
    const st = stripe()
    if (!st) return void res.status(403).json({ error: 'Desknoty Pro is coming soon and cannot be purchased yet. You have not been charged.' })
    if (u.plan === 'pro') return void res.status(400).json({ error: 'You already have Pro.' })
    const existing = await sql.get<{ customerId: string | null }>('SELECT "customerId" FROM pro_subscription WHERE "userId" = ?', u.id)
    try {
      const session = await st.checkout.sessions.create({
        mode: 'subscription',
        client_reference_id: u.id,
        metadata: { desknoty: 'pro', userId: u.id },
        subscription_data: { metadata: { desknoty: 'pro', userId: u.id } },
        ...(existing?.customerId ? { customer: existing.customerId } : { customer_email: u.email }),
        line_items: [priceId ? { price: priceId, quantity: 1 } : {
          quantity: 1,
          price_data: { currency: 'gbp', unit_amount: 900, recurring: { interval: 'month' }, product_data: { name: 'Desknoty Pro', description: 'Pro workspace and Desknoty Creator' } },
        }],
        allow_promotion_codes: true,
        success_url: `${origin()}/app/account?billing=success`,
        cancel_url: `${origin()}/app/account?billing=cancelled`,
      })
      res.json({ url: session.url, mode: billing.mode })
    } catch (e) {
      res.status(502).json({ error: `Stripe refused the checkout: ${(e as Error).message}` })
    }
  })

  r.post('/api/billing/portal', async (req, res) => {
    const u = await sessionUser(req)
    if (!u) return void res.status(401).json({ error: 'Not signed in.' })
    const st = stripe(); const sub = await sql.get<{ customerId: string | null }>('SELECT "customerId" FROM pro_subscription WHERE "userId" = ?', u.id)
    if (!st || !sub?.customerId) return void res.status(400).json({ error: 'No Pro subscription to manage.' })
    const s = await st.billingPortal.sessions.create({ customer: sub.customerId, return_url: `${origin()}/app/account` })
    res.json({ url: s.url })
  })
  return r
}

/** Raw-body webhook, mounted before the JSON parser. Only events tagged desknoty=pro are acted on. */
export function billingWebhookHandler() {
  return [
    express.raw({ type: 'application/json', limit: '1mb' }),
    async (req: Request, res: Response) => {
      const st = stripe()
      if (!st || !webhookSecret) return void res.status(503).json({ error: 'Pro billing webhooks are not configured.' })
      let event: Stripe.Event
      try { event = await st.webhooks.constructEventAsync(req.body as Buffer, String(req.headers['stripe-signature'] ?? ''), webhookSecret) }
      catch { return void res.status(400).json({ error: 'Invalid signature.' }) }
      const fresh = (await sql.run('INSERT INTO pro_stripe_event (id, type, "receivedAt") VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING', event.id, event.type, new Date().toISOString())).changes
      if (!fresh) return void res.json({ received: true, duplicate: true })
      if (event.type === 'checkout.session.completed') {
        const s = event.data.object as Stripe.Checkout.Session
        if (s.metadata?.desknoty === 'pro' && s.client_reference_id) {
          const sub = typeof s.subscription === 'string' ? await st.subscriptions.retrieve(s.subscription) : s.subscription
          await applyStatus(s.client_reference_id, typeof s.customer === 'string' ? s.customer : s.customer?.id ?? null, sub?.id ?? null, sub?.status ?? 'active')
        }
      } else if (event.type.startsWith('customer.subscription.')) {
        const sub = event.data.object as Stripe.Subscription
        const userId = sub.metadata?.desknoty === 'pro' ? sub.metadata.userId : undefined
        if (userId) await applyStatus(userId, typeof sub.customer === 'string' ? sub.customer : sub.customer.id, sub.id, event.type === 'customer.subscription.deleted' ? 'canceled' : sub.status)
      }
      res.json({ received: true })
    },
  ]
}
