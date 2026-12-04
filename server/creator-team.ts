/**
 * Creator teams: the workspace owner invites people by email and gives each a
 * role (Administrator, Editor, Operator, Viewer) with optional per-permission
 * adjustments. Members need their own Desknoty Pro plan (Creator stays
 * Pro-only) and act inside the owner's workspace; every change is audited.
 */
import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import { sql } from './db.ts'
import { enqueueEmail } from './mail/index.ts'
import { PERMISSIONS, ROLE_LABEL, ROLE_PERMS, ROLES, can, newId, now, permsFor, sha256, toJson, limit } from './creator-core.ts'
import type { CReq, Role } from './creator-core.ts'
import { logActivity } from './creator.ts'

interface MemberRow { id: string; ownerId: string; email: string; userId: string | null; role: string; perms: string; tokenHash: string | null; invitedBy: string; createdAt: string; expiresAt: string | null; acceptedAt: string | null; revokedAt: string | null }
const pub = (m: MemberRow & { name?: string | null }) => ({
  id: m.id, email: m.email, name: m.name ?? null, role: m.role, roleLabel: ROLE_LABEL[m.role as Role] ?? m.role, perms: toJson(m.perms, {}),
  effective: [...permsFor(m.role as Role, toJson(m.perms, {}))], status: m.revokedAt ? 'removed' : m.acceptedAt ? 'active' : m.expiresAt && m.expiresAt < now() ? 'expired' : 'invited',
  createdAt: m.createdAt, acceptedAt: m.acceptedAt,
})
const cleanPerms = (v: unknown) => {
  const o = (v && typeof v === 'object' ? v : {}) as { add?: unknown; remove?: unknown }
  const pick = (a: unknown) => (Array.isArray(a) ? a.filter((p) => (PERMISSIONS as readonly string[]).includes(p)) : [])
  return { add: pick(o.add), remove: pick(o.remove) }
}
const BASE = () => (process.env.CREATOR_PUBLIC_URL || process.env.BETTER_AUTH_URL || 'http://localhost:5173').replace(/\/+$/, '')

export function teamRouter() {
  const r = Router()

  r.get('/roles', (_req, res) => res.json({ roles: ROLES.filter((x) => x !== 'owner').map((x) => ({ id: x, label: ROLE_LABEL[x], perms: ROLE_PERMS[x] })), permissions: PERMISSIONS }))

  r.get('/', async (req: CReq, res) => {
    const cw = req.cw!
    const me = await sql.get<{ email: string; name: string }>('SELECT email, name FROM "user" WHERE id = ?', cw.actor)
    const owner = await sql.get<{ email: string; name: string }>('SELECT email, name FROM "user" WHERE id = ?', cw.owner)
    const members = cw.perms.has('team.manage') || cw.role !== 'viewer'
      ? await sql.all<MemberRow & { name: string | null }>('SELECT m.*, u.name FROM creator_member m LEFT JOIN "user" u ON u.id = m."userId" WHERE m."ownerId" = ? AND m."revokedAt" IS NULL ORDER BY m."createdAt"', cw.owner)
      : []
    const workspaces = await sql.all<{ ownerId: string; role: string; name: string; email: string }>(
      'SELECT m."ownerId", m.role, u.name, u.email FROM creator_member m JOIN "user" u ON u.id = m."ownerId" WHERE m."userId" = ? AND m."acceptedAt" IS NOT NULL AND m."revokedAt" IS NULL', cw.actor)
    const invites = me ? await sql.all<{ id: string; ownerId: string; role: string; name: string }>(
      'SELECT m.id, m."ownerId", m.role, u.name FROM creator_member m JOIN "user" u ON u.id = m."ownerId" WHERE lower(m.email) = lower(?) AND m."acceptedAt" IS NULL AND m."revokedAt" IS NULL AND (m."expiresAt" IS NULL OR m."expiresAt" > ?)', me.email, now()) : []
    res.json({
      workspace: { ownerId: cw.owner, ownerName: owner?.name ?? '', ownerEmail: cw.perms.has('team.manage') ? owner?.email : undefined, myRole: cw.role },
      members: members.map(pub),
      workspaces: [{ ownerId: cw.actor, name: `${me?.name ?? 'My'} workspace`, role: 'owner' }, ...workspaces.map((w) => ({ ownerId: w.ownerId, name: `${w.name}'s workspace`, role: w.role }))],
      invites: invites.map((i) => ({ id: i.id, ownerName: i.name, role: ROLE_LABEL[i.role as Role] })),
    })
  })

  r.post('/invite', can('team.manage'), limit('team-invite', 20, 3600_000), async (req: CReq, res) => {
    const cw = req.cw!
    const email = String(req.body?.email ?? '').trim().toLowerCase()
    const role = String(req.body?.role ?? 'viewer') as Role
    if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(email)) return void res.status(400).json({ error: 'Enter a valid email address.' })
    if (!ROLES.includes(role) || role === 'owner') return void res.status(400).json({ error: 'Choose a role.' })
    if (role === 'admin' && cw.role !== 'owner') return void res.status(403).json({ error: 'Only the owner can invite administrators.' })
    const owner = await sql.get<{ email: string; name: string }>('SELECT email, name FROM "user" WHERE id = ?', cw.owner)
    if (owner?.email.toLowerCase() === email) return void res.status(400).json({ error: 'That is the workspace owner.' })
    const dup = await sql.get('SELECT 1 AS x FROM creator_member WHERE "ownerId" = ? AND lower(email) = ? AND "revokedAt" IS NULL AND ("acceptedAt" IS NOT NULL OR "expiresAt" > ?)', cw.owner, email, now())
    if (dup) return void res.status(409).json({ error: 'That person is already in the team or invited.' })
    const token = randomBytes(24).toString('base64url')
    const id = newId('mem')
    await sql.run('INSERT INTO creator_member (id, "ownerId", email, role, perms, "tokenHash", "invitedBy", "createdAt", "expiresAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, cw.owner, email, role, JSON.stringify(cleanPerms(req.body?.perms)), sha256(token), cw.actor, now(), new Date(Date.now() + 7 * 86400_000).toISOString())
    const url = `${BASE()}/creator/team-members?invite=${token}`
    const mail = await enqueueEmail('creator-invite', email, { url, name: owner?.name, email, amount: ROLE_LABEL[role] }).catch(() => ({ queued: false as const }))
    await logActivity(cw.owner, 'team.invite', email, `${ROLE_LABEL[role]}${cw.actor !== cw.owner ? ` · by member ${cw.actor.slice(0, 8)}` : ''}`)
    // The link is shown once to the inviter too, so it can be shared if email is off.
    res.status(201).json({ id, url, emailed: mail.queued })
  })

  r.patch('/:id', can('team.manage'), async (req: CReq, res) => {
    const cw = req.cw!
    const m = await sql.get<MemberRow>('SELECT * FROM creator_member WHERE id = ? AND "ownerId" = ? AND "revokedAt" IS NULL', String(req.params.id), cw.owner)
    if (!m) return void res.status(404).json({ error: 'Not found.' })
    if (m.userId === cw.actor) return void res.status(400).json({ error: 'You cannot change your own role.' })
    const role = (req.body?.role ?? m.role) as Role
    if (!ROLES.includes(role) || role === 'owner') return void res.status(400).json({ error: 'Choose a role.' })
    if ((role === 'admin' || m.role === 'admin') && cw.role !== 'owner') return void res.status(403).json({ error: 'Only the owner can change administrators.' })
    const perms = req.body?.perms !== undefined ? JSON.stringify(cleanPerms(req.body.perms)) : m.perms
    await sql.run('UPDATE creator_member SET role = ?, perms = ? WHERE id = ?', role, perms, m.id)
    await logActivity(cw.owner, 'team.role', m.email, `${ROLE_LABEL[m.role as Role]} → ${ROLE_LABEL[role]}`)
    res.json({ ok: true })
  })

  /** Remove a member or cancel an invitation. Their access ends immediately. */
  r.delete('/:id', can('team.manage'), async (req: CReq, res) => {
    const cw = req.cw!
    const m = await sql.get<MemberRow>('SELECT * FROM creator_member WHERE id = ? AND "ownerId" = ? AND "revokedAt" IS NULL', String(req.params.id), cw.owner)
    if (!m) return void res.status(404).json({ error: 'Not found.' })
    if (m.role === 'admin' && cw.role !== 'owner') return void res.status(403).json({ error: 'Only the owner can remove administrators.' })
    await sql.run('UPDATE creator_member SET "revokedAt" = ?, "tokenHash" = NULL WHERE id = ?', now(), m.id)
    await logActivity(cw.owner, 'team.remove', m.email)
    res.json({ ok: true })
  })

  /** Accept with the emailed token (or by id from the invitations list) while signed in with the invited address. */
  r.post('/accept', limit('team-accept', 20), async (req: CReq, res) => {
    const actor = req.cw!.actor
    const me = await sql.get<{ email: string; plan: string | null }>('SELECT email, plan FROM "user" WHERE id = ?', actor)
    const token = typeof req.body?.token === 'string' ? req.body.token : ''
    const m = token ? await sql.get<MemberRow>('SELECT * FROM creator_member WHERE "tokenHash" = ?', sha256(token))
      : await sql.get<MemberRow>('SELECT * FROM creator_member WHERE id = ?', String(req.body?.id ?? ''))
    if (!m || m.revokedAt || m.acceptedAt || (m.expiresAt && m.expiresAt < now())) return void res.status(404).json({ error: 'This invitation is no longer valid.' })
    if (!me || me.email.toLowerCase() !== m.email.toLowerCase()) return void res.status(403).json({ error: `This invitation is for ${m.email}. Sign in with that address to accept it.` })
    if (m.ownerId === actor) return void res.status(400).json({ error: 'That is your own workspace.' })
    await sql.run('UPDATE creator_member SET "userId" = ?, "acceptedAt" = ?, "tokenHash" = NULL WHERE id = ?', actor, now(), m.id)
    await logActivity(m.ownerId, 'team.join', m.email, ROLE_LABEL[m.role as Role])
    res.json({ ok: true, ownerId: m.ownerId })
  })

  r.post('/leave', async (req: CReq, res) => {
    const actor = req.cw!.actor
    const ownerId = String(req.body?.ownerId ?? '')
    const m = await sql.get<MemberRow>('SELECT * FROM creator_member WHERE "ownerId" = ? AND "userId" = ? AND "revokedAt" IS NULL', ownerId, actor)
    if (!m) return void res.status(404).json({ error: 'You are not in that workspace.' })
    await sql.run('UPDATE creator_member SET "revokedAt" = ? WHERE id = ?', now(), m.id)
    await logActivity(ownerId, 'team.leave', m.email)
    res.json({ ok: true })
  })
  return r
}
