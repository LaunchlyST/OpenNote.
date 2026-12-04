import { Router } from 'express'

/**
 * Desknoty Creator API. Mounted behind requirePlan('pro') in index.ts, so every
 * route here is already limited to signed-in Pro accounts on the server.
 */
export function creatorRouter() {
  const r = Router()
  r.get('/access', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ ok: true, plan: 'pro' })
  })
  r.use((_req, res) => res.status(404).json({ error: 'Not found.' }))
  return r
}
