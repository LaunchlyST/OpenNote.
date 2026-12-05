/**
 * Creator social publishing through the platforms' OFFICIAL APIs and OAuth 2.0.
 *
 * - Each platform needs the workspace operator (Desknoty) to register an app
 *   with the platform and set its client id/secret in the environment
 *   (see docs/creator/SOCIAL_SETUP.md). Until then the platform shows as
 *   "Not configured" and cannot be connected; nothing is simulated.
 * - Tokens are encrypted at rest (AES-256-GCM, creator-core seal()).
 * - Posts are drafts until scheduled; with "approval required" (default on)
 *   a scheduled post only goes out once someone with social.publish approves.
 * - Analytics are only ever what the platform returns. No numbers are made up.
 * - A local "Sandbox" platform (development only) exercises the whole flow
 *   without touching a real network.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Router } from 'express'
import type { Request, Response } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from './auth.ts'
import { sql } from './db.ts'
import { bus, can, cleanText, getSettings, hmac, isTimeZone, limit, newId, notify, now, safeEqual, seal, sha256, toJson, unseal } from './creator-core.ts'
import type { CReq } from './creator-core.ts'
import { logActivity } from './creator.ts'
import { blobs, getMedia } from './creator-media.ts'

const BASE = () => (process.env.CREATOR_PUBLIC_URL || process.env.BETTER_AUTH_URL || 'http://localhost:5173').replace(/\/+$/, '')
const SANDBOX = () => process.env.NODE_ENV !== 'production' || process.env.CREATOR_SOCIAL_SANDBOX === '1'

export async function ensureSocialTables() {
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS creator_social_account (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      platform TEXT NOT NULL,
      "externalId" TEXT NOT NULL,
      name TEXT NOT NULL,
      handle TEXT NOT NULL DEFAULT '',
      avatar TEXT NOT NULL DEFAULT '',
      "groupName" TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      scopes TEXT NOT NULL DEFAULT '',
      "tokenBox" TEXT,
      meta TEXT NOT NULL DEFAULT '{}',
      "lastError" TEXT,
      "checkedAt" TEXT,
      "createdAt" TEXT NOT NULL,
      "updatedAt" TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS creator_social_owner ON creator_social_account ("userId");
    CREATE TABLE IF NOT EXISTS creator_oauth_state (
      "stateHash" TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "actorId" TEXT NOT NULL,
      platform TEXT NOT NULL,
      verifier TEXT NOT NULL,
      "expiresAt" TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS creator_post (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      caption TEXT NOT NULL DEFAULT '',
      "mediaIds" TEXT NOT NULL DEFAULT '[]',
      targets TEXT NOT NULL DEFAULT '[]',
      "scheduledFor" TEXT,
      tz TEXT NOT NULL DEFAULT 'UTC',
      results TEXT NOT NULL DEFAULT '{}',
      "approvedBy" TEXT,
      "approvedAt" TEXT,
      "createdBy" TEXT NOT NULL,
      "createdAt" TEXT NOT NULL,
      "updatedAt" TEXT NOT NULL,
      "deletedAt" TEXT
    );
    CREATE INDEX IF NOT EXISTS creator_post_owner ON creator_post ("userId", "scheduledFor");
    CREATE TABLE IF NOT EXISTS creator_post_metric (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "postId" TEXT NOT NULL,
      "accountId" TEXT NOT NULL,
      at TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS creator_post_metric_post ON creator_post_metric ("postId");
  `)
}

/* ------------------------------------------------------------------ */
/* Providers                                                           */
/* ------------------------------------------------------------------ */

interface Tokens { access: string; refresh?: string; expiresAt?: string; extra?: Record<string, string> }
interface Profile { externalId: string; name: string; handle?: string; avatar?: string; meta?: Record<string, unknown> }
interface Media { id: string; name: string; mime: string; kind: string; size: number; bytes: () => Promise<Buffer>; publicUrl: () => Promise<string> }
interface PostInput { title: string; caption: string; media: Media[]; options: Record<string, string> }
interface Provider {
  name: string
  env: [string, string]
  authUrl: string
  tokenUrl: string
  scopes: string[]
  pkce?: boolean
  basicAuth?: boolean
  clientParam?: string
  extraAuth?: Record<string, string>
  docs: string
  review: string
  limits: { caption: number; title?: number; needsMedia?: 'video' | 'any' | 'image-or-video'; maxImages?: number; text?: boolean }
  /** After the token exchange: one or more accounts (Facebook returns one per Page). */
  profiles(t: Tokens): Promise<(Profile & { tokens?: Tokens })[]>
  publish(t: Tokens, acct: { externalId: string; meta: Record<string, unknown> }, p: PostInput): Promise<{ externalId: string; url?: string; note?: string }>
  metrics?(t: Tokens, acct: { externalId: string }, externalId: string): Promise<Record<string, number>>
  refresh?(t: Tokens): Promise<Tokens>
}

async function j<T = Record<string, unknown>>(url: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(120_000) })
  const text = await r.text()
  let body: unknown = text
  try { body = text ? JSON.parse(text) : {} } catch { /* not json */ }
  if (!r.ok) {
    const b = body as { error?: { message?: string } | string; error_description?: string; message?: string; detail?: string; title?: string }
    const msg = typeof b === 'string' ? String(b).slice(0, 200) : (typeof b.error === 'object' ? b.error?.message : b.error_description ?? b.error) ?? b.message ?? b.detail ?? b.title ?? ''
    throw new Error(`${new URL(url).hostname} said ${r.status}${msg ? `: ${String(msg).slice(0, 300)}` : ''}`)
  }
  return body as T
}
const bearer = (t: Tokens, extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${t.access}`, ...extra })
const form = (o: Record<string, string>) => new URLSearchParams(o)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const tags = (caption: string) => caption

const PROVIDERS: Record<string, Provider> = {
  tiktok: {
    name: 'TikTok', env: ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'], clientParam: 'client_key',
    authUrl: 'https://www.tiktok.com/v2/auth/authorize/', tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
    scopes: ['user.info.basic', 'video.upload', 'video.list'], pkce: true,
    docs: 'https://developers.tiktok.com/doc/content-posting-api-get-started',
    review: 'TikTok app review for Login Kit and the Content Posting API. Videos are sent to the creator’s TikTok inbox to finish in the app; direct posting needs TikTok’s extra audit.',
    limits: { caption: 2200, needsMedia: 'video' },
    async profiles(t) {
      const r = await j<{ data: { user: { open_id: string; display_name: string; avatar_url?: string; username?: string; follower_count?: number } } }>('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url,username,follower_count', { headers: bearer(t) })
      const u = r.data.user
      return [{ externalId: u.open_id, name: u.display_name, handle: u.username ? `@${u.username}` : '', avatar: u.avatar_url, meta: { followers: u.follower_count } }]
    },
    async publish(t, _a, p) {
      const v = p.media.find((m) => m.kind === 'video'); if (!v) throw new Error('TikTok needs a video.')
      const bytes = await v.bytes()
      const chunk = Math.min(bytes.length, 10_000_000)
      const count = Math.max(1, Math.floor(bytes.length / chunk))
      const init = await j<{ data: { publish_id: string; upload_url: string } }>('https://open.tiktokapis.com/v2/post/publish/inbox/video/init/', {
        method: 'POST', headers: bearer(t, { 'Content-Type': 'application/json; charset=UTF-8' }),
        body: JSON.stringify({ source_info: { source: 'FILE_UPLOAD', video_size: bytes.length, chunk_size: chunk, total_chunk_count: count } }),
      })
      for (let i = 0; i < count; i++) {
        const start = i * chunk; const end = i === count - 1 ? bytes.length : start + chunk
        const r = await fetch(init.data.upload_url, { method: 'PUT', headers: { 'Content-Type': v.mime, 'Content-Range': `bytes ${start}-${end - 1}/${bytes.length}` }, body: bytes.subarray(start, end) })
        if (!r.ok) throw new Error(`TikTok upload failed (${r.status}).`)
      }
      return { externalId: init.data.publish_id, note: 'Sent to your TikTok inbox: open TikTok to add the caption and post.' }
    },
    async metrics(t, _a, id) {
      const r = await j<{ data: { videos?: { view_count?: number; like_count?: number; comment_count?: number; share_count?: number }[] } }>('https://open.tiktokapis.com/v2/video/query/?fields=view_count,like_count,comment_count,share_count', { method: 'POST', headers: bearer(t, { 'Content-Type': 'application/json' }), body: JSON.stringify({ filters: { video_ids: [id] } }) })
      const v = r.data.videos?.[0]; return v ? { views: v.view_count ?? 0, likes: v.like_count ?? 0, comments: v.comment_count ?? 0, shares: v.share_count ?? 0 } : ({} as Record<string, number>)
    },
  },
  instagram: {
    name: 'Instagram', env: ['INSTAGRAM_CLIENT_ID', 'INSTAGRAM_CLIENT_SECRET'],
    authUrl: 'https://www.instagram.com/oauth/authorize', tokenUrl: 'https://api.instagram.com/oauth/access_token',
    scopes: ['instagram_business_basic', 'instagram_business_content_publish', 'instagram_business_manage_insights'],
    docs: 'https://developers.facebook.com/docs/instagram-platform/content-publishing',
    review: 'Meta app review (Advanced Access) for instagram_business_content_publish. Only Instagram Business or Creator accounts can publish. Media must be reachable at a public HTTPS URL (Desknoty serves a short-lived signed link).',
    limits: { caption: 2200, needsMedia: 'image-or-video', maxImages: 10 },
    async profiles(t) {
      // Swap the short-lived token for a 60-day one.
      const long = await j<{ access_token: string; expires_in: number }>(`https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(process.env.INSTAGRAM_CLIENT_SECRET ?? '')}&access_token=${encodeURIComponent(t.access)}`)
      t.access = long.access_token; t.expiresAt = new Date(Date.now() + long.expires_in * 1000).toISOString()
      const me = await j<{ user_id: string; username: string; name?: string; profile_picture_url?: string; followers_count?: number }>(`https://graph.instagram.com/v21.0/me?fields=user_id,username,name,profile_picture_url,followers_count&access_token=${encodeURIComponent(t.access)}`)
      return [{ externalId: me.user_id, name: me.name || me.username, handle: `@${me.username}`, avatar: me.profile_picture_url, meta: { followers: me.followers_count }, tokens: t }]
    },
    async publish(t, a, p) {
      const g = 'https://graph.instagram.com/v21.0'
      const tok = `access_token=${encodeURIComponent(t.access)}`
      const container = async (m: Media, child: boolean) => {
        const body: Record<string, string> = m.kind === 'video' ? { media_type: child ? 'VIDEO' : 'REELS', video_url: await m.publicUrl() } : { image_url: await m.publicUrl() }
        if (child) body.is_carousel_item = 'true'; else body.caption = p.caption
        const c = await j<{ id: string }>(`${g}/${a.externalId}/media?${tok}`, { method: 'POST', body: form(body) })
        for (let i = 0; i < 60; i++) { // video containers process asynchronously
          const s = await j<{ status_code?: string }>(`${g}/${c.id}?fields=status_code&${tok}`)
          if (s.status_code === 'FINISHED' || !s.status_code) break
          if (s.status_code === 'ERROR') throw new Error('Instagram could not process the media.')
          await sleep(5000)
        }
        return c.id
      }
      let creation: string
      if (p.media.length > 1) {
        const kids = []; for (const m of p.media.slice(0, 10)) kids.push(await container(m, true))
        creation = (await j<{ id: string }>(`${g}/${a.externalId}/media?${tok}`, { method: 'POST', body: form({ media_type: 'CAROUSEL', children: kids.join(','), caption: p.caption }) })).id
      } else creation = await container(p.media[0], false)
      const pub = await j<{ id: string }>(`${g}/${a.externalId}/media_publish?${tok}`, { method: 'POST', body: form({ creation_id: creation }) })
      const link = await j<{ permalink?: string }>(`${g}/${pub.id}?fields=permalink&${tok}`).catch(() => ({ permalink: undefined }))
      return { externalId: pub.id, url: link.permalink }
    },
    async metrics(t, _a, id) {
      const r = await j<{ data: { name: string; values?: { value: number }[]; total_value?: { value: number } }[] }>(`https://graph.instagram.com/v21.0/${id}/insights?metric=views,reach,likes,comments,shares,saved&access_token=${encodeURIComponent(t.access)}`)
      return Object.fromEntries(r.data.map((m) => [m.name, m.total_value?.value ?? m.values?.[0]?.value ?? 0]))
    },
    async refresh(t) {
      const r = await j<{ access_token: string; expires_in: number }>(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(t.access)}`)
      return { ...t, access: r.access_token, expiresAt: new Date(Date.now() + r.expires_in * 1000).toISOString() }
    },
  },
  facebook: {
    name: 'Facebook Pages', env: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
    authUrl: 'https://www.facebook.com/v21.0/dialog/oauth', tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
    scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'read_insights'],
    docs: 'https://developers.facebook.com/docs/pages-api/posts',
    review: 'Meta app review for pages_manage_posts and pages_read_engagement. Publishes to Facebook Pages you manage (not personal profiles, which Meta does not allow).',
    limits: { caption: 63206 },
    async profiles(t) {
      const r = await j<{ data: { id: string; name: string; access_token: string; picture?: { data?: { url?: string } }; followers_count?: number }[] }>(`https://graph.facebook.com/v21.0/me/accounts?fields=id,name,access_token,picture,followers_count&access_token=${encodeURIComponent(t.access)}`)
      if (!r.data.length) throw new Error('No Facebook Pages were shared. Choose at least one Page when you connect.')
      return r.data.map((p) => ({ externalId: p.id, name: p.name, avatar: p.picture?.data?.url, meta: { followers: p.followers_count }, tokens: { access: p.access_token } }))
    },
    async publish(t, a, p) {
      const g = `https://graph.facebook.com/v21.0/${a.externalId}`
      const tok = { access_token: t.access }
      const m = p.media[0]
      let id: string
      if (!m) id = (await j<{ id: string }>(`${g}/feed`, { method: 'POST', body: form({ ...tok, message: p.caption }) })).id
      else if (m.kind === 'video') id = (await j<{ id: string }>(`${g}/videos`, { method: 'POST', body: form({ ...tok, file_url: await m.publicUrl(), description: p.caption, title: p.title }) })).id
      else id = (await j<{ post_id?: string; id: string }>(`${g}/photos`, { method: 'POST', body: form({ ...tok, url: await m.publicUrl(), caption: p.caption }) })).id
      return { externalId: id, url: `https://www.facebook.com/${id}` }
    },
    async metrics(t, _a, id) {
      const r = await j<{ likes?: { summary?: { total_count: number } }; comments?: { summary?: { total_count: number } }; shares?: { count: number } }>(`https://graph.facebook.com/v21.0/${id}?fields=likes.summary(true),comments.summary(true),shares&access_token=${encodeURIComponent(t.access)}`)
      return { likes: r.likes?.summary?.total_count ?? 0, comments: r.comments?.summary?.total_count ?? 0, shares: r.shares?.count ?? 0 }
    },
  },
  youtube: {
    name: 'YouTube', env: ['GOOGLE_YOUTUBE_CLIENT_ID', 'GOOGLE_YOUTUBE_CLIENT_SECRET'],
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'], pkce: true,
    extraAuth: { access_type: 'offline', prompt: 'consent' },
    docs: 'https://developers.google.com/youtube/v3/guides/uploading_a_video',
    review: 'Google OAuth verification for the YouTube scopes, and a YouTube API Services audit; unverified projects can only upload private videos.',
    limits: { caption: 5000, title: 100, needsMedia: 'video' },
    async profiles(t) {
      const r = await j<{ items: { id: string; snippet: { title: string; customUrl?: string; thumbnails?: { default?: { url: string } } }; statistics?: { subscriberCount?: string } }[] }>('https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true', { headers: bearer(t) })
      if (!r.items?.length) throw new Error('This Google account has no YouTube channel.')
      return r.items.map((c) => ({ externalId: c.id, name: c.snippet.title, handle: c.snippet.customUrl ?? '', avatar: c.snippet.thumbnails?.default?.url, meta: { followers: Number(c.statistics?.subscriberCount ?? 0) } }))
    },
    async publish(t, _a, p) {
      const v = p.media.find((m) => m.kind === 'video'); if (!v) throw new Error('YouTube needs a video.')
      const bytes = await v.bytes()
      const meta = { snippet: { title: (p.title || p.caption.split('\n')[0] || v.name).slice(0, 100), description: p.caption.slice(0, 5000), categoryId: p.options.categoryId || '22' }, status: { privacyStatus: ['public', 'unlisted', 'private'].includes(p.options.privacy) ? p.options.privacy : 'private', selfDeclaredMadeForKids: p.options.madeForKids === 'yes' } }
      const start = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', { method: 'POST', headers: bearer(t, { 'Content-Type': 'application/json', 'X-Upload-Content-Type': v.mime, 'X-Upload-Content-Length': String(bytes.length) }), body: JSON.stringify(meta) })
      if (!start.ok) throw new Error(`YouTube refused the upload (${start.status}): ${(await start.text()).slice(0, 200)}`)
      const loc = start.headers.get('location')!
      const done = await j<{ id: string }>(loc, { method: 'PUT', headers: { 'Content-Type': v.mime }, body: bytes })
      return { externalId: done.id, url: `https://youtu.be/${done.id}` }
    },
    async metrics(t, _a, id) {
      const r = await j<{ items: { statistics: Record<string, string> }[] }>(`https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${encodeURIComponent(id)}`, { headers: bearer(t) })
      const s = r.items?.[0]?.statistics ?? {}
      return { views: Number(s.viewCount ?? 0), likes: Number(s.likeCount ?? 0), comments: Number(s.commentCount ?? 0) }
    },
  },
  pinterest: {
    name: 'Pinterest', env: ['PINTEREST_APP_ID', 'PINTEREST_APP_SECRET'], basicAuth: true,
    authUrl: 'https://www.pinterest.com/oauth/', tokenUrl: 'https://api.pinterest.com/v5/oauth/token',
    scopes: ['boards:read', 'pins:read', 'pins:write', 'user_accounts:read'],
    docs: 'https://developers.pinterest.com/docs/api/v5/pins-create',
    review: 'Pinterest app approval (Standard access) for pins:write. Trial access only creates pins visible to you.',
    limits: { caption: 500, title: 100, needsMedia: 'image-or-video' },
    async profiles(t) {
      const u = await j<{ username: string; profile_image?: string; follower_count?: number; id?: string }>('https://api.pinterest.com/v5/user_account', { headers: bearer(t) })
      const boards = await j<{ items: { id: string; name: string }[] }>('https://api.pinterest.com/v5/boards?page_size=100', { headers: bearer(t) }).catch(() => ({ items: [] }))
      return [{ externalId: u.id ?? u.username, name: u.username, handle: `@${u.username}`, avatar: u.profile_image, meta: { followers: u.follower_count, boards: boards.items.map((b) => ({ id: b.id, name: b.name })) } }]
    },
    async publish(t, a, p) {
      const board = p.options.boardId || ((a.meta.boards as { id: string }[] | undefined)?.[0]?.id)
      if (!board) throw new Error('Choose a Pinterest board.')
      const m = p.media[0]; if (!m) throw new Error('Pinterest needs an image or video.')
      let source: Record<string, unknown>
      if (m.kind === 'video') {
        const reg = await j<{ media_id: string; upload_url: string; upload_parameters: Record<string, string> }>('https://api.pinterest.com/v5/media', { method: 'POST', headers: bearer(t, { 'Content-Type': 'application/json' }), body: JSON.stringify({ media_type: 'video' }) })
        const fd = new FormData()
        for (const [k, v] of Object.entries(reg.upload_parameters)) fd.append(k, v)
        fd.append('file', new Blob([new Uint8Array(await m.bytes())], { type: m.mime }), m.name)
        const up = await fetch(reg.upload_url, { method: 'POST', body: fd }); if (!up.ok) throw new Error(`Pinterest upload failed (${up.status}).`)
        for (let i = 0; i < 60; i++) { const s = await j<{ status: string }>(`https://api.pinterest.com/v5/media/${reg.media_id}`, { headers: bearer(t) }); if (s.status === 'succeeded') break; if (s.status === 'failed') throw new Error('Pinterest could not process the video.'); await sleep(5000) }
        source = { source_type: 'video_id', media_id: reg.media_id, cover_image_key_frame_time: 1 }
      } else source = { source_type: 'image_base64', content_type: m.mime === 'image/png' ? 'image/png' : 'image/jpeg', data: (await m.bytes()).toString('base64') }
      const pin = await j<{ id: string }>('https://api.pinterest.com/v5/pins', { method: 'POST', headers: bearer(t, { 'Content-Type': 'application/json' }), body: JSON.stringify({ board_id: board, title: (p.title || '').slice(0, 100), description: p.caption.slice(0, 500), link: p.options.link || undefined, media_source: source }) })
      return { externalId: pin.id, url: `https://www.pinterest.com/pin/${pin.id}/` }
    },
    async metrics(t, _a, id) {
      const end = new Date().toISOString().slice(0, 10); const start = new Date(Date.now() - 89 * 86400_000).toISOString().slice(0, 10)
      const r = await j<{ all?: { lifetime_metrics?: Record<string, number> } }>(`https://api.pinterest.com/v5/pins/${id}/analytics?start_date=${start}&end_date=${end}&metric_types=IMPRESSION,SAVE,PIN_CLICK,OUTBOUND_CLICK`, { headers: bearer(t) })
      const m = r.all?.lifetime_metrics ?? {}
      return { impressions: m.IMPRESSION ?? 0, saves: m.SAVE ?? 0, pinClicks: m.PIN_CLICK ?? 0, outboundClicks: m.OUTBOUND_CLICK ?? 0 }
    },
  },
  x: {
    name: 'X', env: ['X_CLIENT_ID', 'X_CLIENT_SECRET'], basicAuth: true, pkce: true,
    authUrl: 'https://x.com/i/oauth2/authorize', tokenUrl: 'https://api.x.com/2/oauth2/token',
    scopes: ['tweet.read', 'tweet.write', 'users.read', 'media.write', 'offline.access'],
    docs: 'https://docs.x.com/x-api/posts/manage-tweets/introduction',
    review: 'An X developer project. Posting and media upload need a paid X API tier (Basic or higher) — a cost charged by X, not Desknoty.',
    limits: { caption: 280, maxImages: 4 },
    async profiles(t) {
      const r = await j<{ data: { id: string; name: string; username: string; profile_image_url?: string; public_metrics?: { followers_count: number } } }>('https://api.x.com/2/users/me?user.fields=profile_image_url,public_metrics', { headers: bearer(t) })
      return [{ externalId: r.data.id, name: r.data.name, handle: `@${r.data.username}`, avatar: r.data.profile_image_url, meta: { followers: r.data.public_metrics?.followers_count, username: r.data.username } }]
    },
    async publish(t, a, p) {
      const ids: string[] = []
      for (const m of p.media.slice(0, 4)) {
        const bytes = await m.bytes()
        const cat = m.kind === 'video' ? 'tweet_video' : m.mime === 'image/gif' ? 'tweet_gif' : 'tweet_image'
        const init = await j<{ data: { id: string } }>('https://api.x.com/2/media/upload/initialize', { method: 'POST', headers: bearer(t, { 'Content-Type': 'application/json' }), body: JSON.stringify({ media_type: m.mime, total_bytes: bytes.length, media_category: cat }) })
        const id = init.data.id
        const step = 4 * 1024 * 1024
        for (let i = 0, seg = 0; i < bytes.length; i += step, seg++) {
          const fd = new FormData(); fd.append('segment_index', String(seg)); fd.append('media', new Blob([new Uint8Array(bytes.subarray(i, i + step))]))
          const r = await fetch(`https://api.x.com/2/media/upload/${id}/append`, { method: 'POST', headers: bearer(t), body: fd }); if (!r.ok) throw new Error(`X media upload failed (${r.status}).`)
        }
        let fin = await j<{ data: { processing_info?: { state: string; check_after_secs?: number } } }>(`https://api.x.com/2/media/upload/${id}/finalize`, { method: 'POST', headers: bearer(t) })
        for (let i = 0; i < 60 && fin.data.processing_info && !['succeeded', 'failed'].includes(fin.data.processing_info.state); i++) {
          await sleep((fin.data.processing_info.check_after_secs ?? 3) * 1000)
          fin = await j(`https://api.x.com/2/media/upload?command=STATUS&media_id=${id}`, { headers: bearer(t) })
        }
        if (fin.data.processing_info?.state === 'failed') throw new Error('X could not process the media.')
        ids.push(id)
      }
      const r = await j<{ data: { id: string } }>('https://api.x.com/2/tweets', { method: 'POST', headers: bearer(t, { 'Content-Type': 'application/json' }), body: JSON.stringify({ text: p.caption, ...(ids.length ? { media: { media_ids: ids } } : {}) }) })
      return { externalId: r.data.id, url: `https://x.com/${String(a.meta.username ?? 'i')}/status/${r.data.id}` }
    },
    async metrics(t, _a, id) {
      const r = await j<{ data: { public_metrics: Record<string, number> } }>(`https://api.x.com/2/tweets/${id}?tweet.fields=public_metrics`, { headers: bearer(t) })
      const m = r.data.public_metrics; return { views: m.impression_count ?? 0, likes: m.like_count ?? 0, reposts: m.retweet_count ?? 0, replies: m.reply_count ?? 0, quotes: m.quote_count ?? 0 }
    },
  },
  reddit: {
    name: 'Reddit', env: ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET'], basicAuth: true,
    authUrl: 'https://www.reddit.com/api/v1/authorize', tokenUrl: 'https://www.reddit.com/api/v1/access_token',
    scopes: ['identity', 'submit', 'read'], extraAuth: { duration: 'permanent' },
    docs: 'https://www.reddit.com/dev/api/#POST_api_submit',
    review: 'A Reddit "web app" registration and acceptance of Reddit’s Data API terms. Follow each subreddit’s rules; Desknoty posts text or link posts only.',
    limits: { caption: 40000, title: 300, text: true },
    async profiles(t) {
      const me = await j<{ id: string; name: string; icon_img?: string; total_karma?: number }>('https://oauth.reddit.com/api/v1/me', { headers: bearer(t, { 'User-Agent': 'desknoty-creator/1.0' }) })
      return [{ externalId: me.id, name: me.name, handle: `u/${me.name}`, avatar: me.icon_img?.split('?')[0], meta: { karma: me.total_karma } }]
    },
    async publish(t, _a, p) {
      const sr = (p.options.subreddit || '').replace(/^r\//, '')
      if (!/^[A-Za-z0-9_]{2,21}$/.test(sr)) throw new Error('Choose a subreddit.')
      if (!p.title) throw new Error('Reddit posts need a title.')
      const body: Record<string, string> = { sr, title: p.title.slice(0, 300), api_type: 'json', resubmit: 'true' }
      if (p.options.link) { body.kind = 'link'; body.url = p.options.link } else { body.kind = 'self'; body.text = p.caption }
      const r = await j<{ json: { errors: string[][]; data?: { id: string; url: string } } }>('https://oauth.reddit.com/api/submit', { method: 'POST', headers: bearer(t, { 'User-Agent': 'desknoty-creator/1.0' }), body: form(body) })
      if (r.json.errors?.length) throw new Error(r.json.errors.map((e) => e.join(': ')).join('; '))
      return { externalId: r.json.data!.id, url: r.json.data!.url }
    },
    async metrics(t, _a, id) {
      const r = await j<{ data: { children: { data: { score: number; num_comments: number; upvote_ratio: number } }[] } }>(`https://oauth.reddit.com/api/info?id=t3_${encodeURIComponent(id)}`, { headers: bearer(t, { 'User-Agent': 'desknoty-creator/1.0' }) })
      const d = r.data.children[0]?.data; return d ? { score: d.score, comments: d.num_comments, upvoteRatio: d.upvote_ratio } : ({} as Record<string, number>)
    },
  },
  sandbox: {
    name: 'Sandbox (test only)', env: ['', ''],
    authUrl: '/api/creator-social/sandbox/authorize', tokenUrl: 'sandbox', scopes: ['post'], pkce: true,
    docs: 'docs/creator/SOCIAL_SETUP.md', review: 'A local test platform for development. Nothing leaves this server.',
    limits: { caption: 5000 },
    async profiles(t) { return [{ externalId: `sbx_${t.access.slice(0, 8)}`, name: 'Sandbox account', handle: '@sandbox' }] },
    async publish(_t, _a, p) {
      for (const m of p.media) await m.bytes() // proves the media can be read, as a real upload would
      const id = `sbx_${randomBytes(6).toString('hex')}`
      return { externalId: id, url: `${BASE()}/creator/post-history?sandbox=${id}`, note: 'Sandbox: not sent to any real network.' }
    },
  },
}

const clientOf = (p: Provider) => ({ id: process.env[p.env[0]] ?? '', secret: process.env[p.env[1]] ?? '' })
export const configured = (key: string) => key === 'sandbox' ? SANDBOX() : Boolean(clientOf(PROVIDERS[key]).id && clientOf(PROVIDERS[key]).secret)
const redirectUri = (key: string) => `${BASE()}/api/creator-social/callback/${key}`

async function exchange(key: string, code: string, verifier: string): Promise<Tokens> {
  const p = PROVIDERS[key]
  if (key === 'sandbox') return { access: `sbx-${sha256(code).slice(0, 24)}`, refresh: 'sbx-refresh', expiresAt: new Date(Date.now() + 3600_000).toISOString() }
  const c = clientOf(p)
  const body: Record<string, string> = { grant_type: 'authorization_code', code, redirect_uri: redirectUri(key) }
  if (p.pkce) body.code_verifier = verifier
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }
  if (p.basicAuth) headers.Authorization = `Basic ${Buffer.from(`${c.id}:${c.secret}`).toString('base64')}`
  else { body[p.clientParam ?? 'client_id'] = c.id; body.client_secret = c.secret }
  if (p.basicAuth && key === 'x') body.client_id = c.id
  const r = await j<{ access_token: string; refresh_token?: string; expires_in?: number; user_id?: string | number }>(p.tokenUrl, { method: 'POST', headers, body: form(body) })
  return { access: r.access_token, refresh: r.refresh_token, expiresAt: r.expires_in ? new Date(Date.now() + r.expires_in * 1000).toISOString() : undefined }
}

async function refreshTokens(key: string, t: Tokens): Promise<Tokens> {
  const p = PROVIDERS[key]
  if (p.refresh) return p.refresh(t)
  if (key === 'sandbox') return { ...t, expiresAt: new Date(Date.now() + 3600_000).toISOString() }
  if (!t.refresh) throw new Error('This connection has expired. Reconnect the account.')
  const c = clientOf(p)
  const body: Record<string, string> = { grant_type: 'refresh_token', refresh_token: t.refresh }
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }
  if (p.basicAuth) { headers.Authorization = `Basic ${Buffer.from(`${c.id}:${c.secret}`).toString('base64')}`; if (key === 'x') body.client_id = c.id }
  else { body[p.clientParam ?? 'client_id'] = c.id; body.client_secret = c.secret }
  const r = await j<{ access_token: string; refresh_token?: string; expires_in?: number }>(p.tokenUrl, { method: 'POST', headers, body: form(body) })
  return { access: r.access_token, refresh: r.refresh_token ?? t.refresh, expiresAt: r.expires_in ? new Date(Date.now() + r.expires_in * 1000).toISOString() : undefined }
}

interface AcctRow { id: string; userId: string; platform: string; externalId: string; name: string; handle: string; avatar: string; groupName: string; status: string; scopes: string; tokenBox: string | null; meta: string; lastError: string | null; checkedAt: string | null; createdAt: string; updatedAt: string }
const pubAcct = (a: AcctRow) => ({ id: a.id, platform: a.platform, platformName: PROVIDERS[a.platform]?.name ?? a.platform, externalId: a.externalId, name: a.name, handle: a.handle, avatar: a.avatar, group: a.groupName, status: a.status, scopes: a.scopes.split(' ').filter(Boolean), meta: toJson(a.meta, {}), lastError: a.lastError, checkedAt: a.checkedAt, createdAt: a.createdAt })

/** Valid tokens for an account, refreshing them if they are about to expire. */
async function tokensFor(a: AcctRow): Promise<Tokens> {
  if (!a.tokenBox) throw new Error('This account is disconnected.')
  let t = JSON.parse(unseal(a.tokenBox)) as Tokens
  if (t.expiresAt && Date.parse(t.expiresAt) - Date.now() < 5 * 60_000) {
    try {
      t = await refreshTokens(a.platform, t)
      await sql.run(`UPDATE creator_social_account SET "tokenBox" = ?, status = 'connected', "lastError" = NULL, "updatedAt" = ? WHERE id = ?`, seal(JSON.stringify(t)), now(), a.id)
    } catch (e) {
      await sql.run(`UPDATE creator_social_account SET status = 'expired', "lastError" = ?, "updatedAt" = ? WHERE id = ?`, (e as Error).message.slice(0, 300), now(), a.id)
      throw new Error(`${a.name}: the connection expired and could not be renewed. Reconnect it.`)
    }
  }
  return t
}

/* ------------------------------------------------------------------ */
/* Posts                                                               */
/* ------------------------------------------------------------------ */

interface Target { accountId: string; options?: Record<string, string> }
interface Result { status: 'pending' | 'publishing' | 'published' | 'failed'; externalId?: string; url?: string; error?: string; at?: string; note?: string; attempts?: number }
interface PostRow { id: string; userId: string; status: string; title: string; caption: string; mediaIds: string; targets: string; scheduledFor: string | null; tz: string; results: string; approvedBy: string | null; approvedAt: string | null; createdBy: string; createdAt: string; updatedAt: string; deletedAt: string | null }
const pubPost = (p: PostRow) => ({ id: p.id, status: p.status, title: p.title, caption: p.caption, mediaIds: toJson<string[]>(p.mediaIds, []), targets: toJson<Target[]>(p.targets, []), scheduledFor: p.scheduledFor, tz: p.tz, results: toJson<Record<string, Result>>(p.results, {}), approvedBy: p.approvedBy, approvedAt: p.approvedAt, createdBy: p.createdBy, createdAt: p.createdAt, updatedAt: p.updatedAt, deletedAt: p.deletedAt })

async function mediaFor(userId: string, ids: string[]): Promise<Media[]> {
  const out: Media[] = []
  for (const id of ids) {
    const m = await getMedia(userId, id)
    if (!m || m.isFolder || !m.blobId) throw new Error('A media file in this post was deleted.')
    const blobId = m.blobId
    out.push({
      id: m.id, name: m.name, mime: m.mime, kind: m.kind, size: m.size,
      bytes: async () => { const p = blobs().pathOf('creator', blobId); if (p) return readFileSync(p); const u = await blobs().signed('creator', blobId, 600); if (!u) throw new Error('Media unavailable.'); return Buffer.from(await (await fetch(u)).arrayBuffer()) },
      publicUrl: async () => (await blobs().signed('creator', blobId, 3600)) ?? signedPublicUrl(userId, m.id),
    })
  }
  return out
}
/** Platforms that fetch media themselves (Instagram, Facebook) get a one-hour signed link. */
function signedPublicUrl(userId: string, mediaId: string) {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const sig = hmac(signKey(), `${userId}.${mediaId}.${exp}`).slice(0, 32)
  return `${BASE()}/api/creator-public/m/${encodeURIComponent(userId)}/${mediaId}/${exp}/${sig}`
}
const signKey = () => `${process.env.CREATOR_ENCRYPTION_KEY || process.env.BETTER_AUTH_SECRET || ''}:media-link`

export async function validatePost(userId: string, p: { title: string; caption: string; mediaIds: string[]; targets: Target[] }) {
  const problems: { accountId?: string; message: string }[] = []
  if (!p.targets.length) problems.push({ message: 'Choose at least one account.' })
  const media = await Promise.all(p.mediaIds.map((id) => getMedia(userId, id)))
  if (media.some((m) => !m || m.isFolder)) problems.push({ message: 'A selected media file no longer exists.' })
  const kinds = media.filter(Boolean).map((m) => m!.kind)
  for (const t of p.targets) {
    const a = await sql.get<AcctRow>('SELECT * FROM creator_social_account WHERE id = ? AND "userId" = ?', t.accountId, userId)
    if (!a) { problems.push({ accountId: t.accountId, message: 'An account was disconnected.' }); continue }
    const pr = PROVIDERS[a.platform]; const L = pr.limits; const who = `${pr.name} (${a.name})`
    if (a.status !== 'connected') problems.push({ accountId: a.id, message: `${who}: reconnect this account first.` })
    if (p.caption.length > L.caption) problems.push({ accountId: a.id, message: `${who}: text is ${p.caption.length}/${L.caption} characters.` })
    if (L.title && p.title.length > L.title) problems.push({ accountId: a.id, message: `${who}: title is longer than ${L.title}.` })
    if (L.needsMedia === 'video' && !kinds.includes('video')) problems.push({ accountId: a.id, message: `${who}: needs a video.` })
    if (L.needsMedia === 'image-or-video' && !kinds.some((k) => k === 'image' || k === 'video')) problems.push({ accountId: a.id, message: `${who}: needs an image or video.` })
    if (L.text && kinds.length) problems.push({ accountId: a.id, message: `${who}: Desknoty posts text or link posts to Reddit; remove the media or post it elsewhere.` })
    if (L.maxImages && kinds.filter((k) => k === 'image').length > L.maxImages) problems.push({ accountId: a.id, message: `${who}: at most ${L.maxImages} images.` })
    if (a.platform === 'x' && kinds.includes('video') && kinds.length > 1) problems.push({ accountId: a.id, message: `${who}: one video, or up to 4 images.` })
    if (a.platform === 'reddit' && (!p.title || !t.options?.subreddit)) problems.push({ accountId: a.id, message: `${who}: needs a title and a subreddit.` })
    if (a.platform === 'youtube' && !p.title) problems.push({ accountId: a.id, message: `${who}: needs a title.` })
  }
  return problems
}

/** Used by the automation "Create post" step. Never publishes by itself. */
export async function createPostFromAutomation(userId: string, c: Record<string, unknown>, createdBy: string) {
  const id = newId('pst'); const t = now()
  const targets = (Array.isArray(c.accountIds) ? c.accountIds : []).filter((x): x is string => typeof x === 'string').map((accountId) => ({ accountId }))
  const when = typeof c.when === 'string' && !Number.isNaN(Date.parse(c.when)) ? new Date(c.when).toISOString() : null
  await sql.run('INSERT INTO creator_post (id, "userId", status, title, caption, "mediaIds", targets, "scheduledFor", tz, "createdBy", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, userId, when ? 'scheduled' : 'draft', String(c.title ?? '').slice(0, 300), String(c.caption ?? '').slice(0, 40000), JSON.stringify((Array.isArray(c.mediaIds) ? c.mediaIds : typeof c.mediaIds === 'string' ? c.mediaIds.split(/[\s,]+/) : []).filter((x): x is string => typeof x === 'string' && /^med_[\w-]{4,40}$/.test(x)).slice(0, 20)), JSON.stringify(targets), when, (await getSettings(userId)).timezone, `automation (${createdBy})`, t, t)
  bus.emit(userId, 'post', { id, status: when ? 'scheduled' : 'draft' })
  return id
}

async function publishPost(post: PostRow, onlyFailed = false) {
  const u = post.userId
  const results = toJson<Record<string, Result>>(post.results, {})
  const targets = toJson<Target[]>(post.targets, [])
  await sql.run(`UPDATE creator_post SET status = 'publishing', "updatedAt" = ? WHERE id = ?`, now(), post.id)
  bus.emit(u, 'post', { id: post.id, status: 'publishing' })
  let media: Media[] = []
  try { media = await mediaFor(u, toJson<string[]>(post.mediaIds, [])) } catch (e) { for (const t of targets) results[t.accountId] = { status: 'failed', error: (e as Error).message, at: now() } }
  for (const t of targets) {
    if (onlyFailed && results[t.accountId]?.status === 'published') continue
    if (results[t.accountId]?.status === 'failed' && !media.length && toJson<string[]>(post.mediaIds, []).length) continue
    const a = await sql.get<AcctRow>('SELECT * FROM creator_social_account WHERE id = ? AND "userId" = ?', t.accountId, u)
    const attempts = (results[t.accountId]?.attempts ?? 0) + 1
    if (!a) { results[t.accountId] = { status: 'failed', error: 'The account was disconnected.', at: now(), attempts }; continue }
    try {
      const tok = await tokensFor(a)
      const r = await PROVIDERS[a.platform].publish(tok, { externalId: a.externalId, meta: toJson(a.meta, {}) }, { title: post.title, caption: tags(post.caption), media, options: t.options ?? {} })
      results[t.accountId] = { status: 'published', externalId: r.externalId, url: r.url, note: r.note, at: now(), attempts }
      await logActivity(u, 'social.published', `${PROVIDERS[a.platform].name}: ${a.name}`, r.url ?? r.externalId)
    } catch (e) {
      results[t.accountId] = { status: 'failed', error: (e as Error).message.slice(0, 500), at: now(), attempts }
      await sql.run(`UPDATE creator_social_account SET "lastError" = ? WHERE id = ?`, (e as Error).message.slice(0, 300), a.id)
    }
  }
  const vals = targets.map((t) => results[t.accountId]?.status)
  const status = vals.every((v) => v === 'published') ? 'published' : vals.some((v) => v === 'published') ? 'partial' : 'failed'
  await sql.run('UPDATE creator_post SET status = ?, results = ?, "updatedAt" = ? WHERE id = ?', status, JSON.stringify(results), now(), post.id)
  bus.emit(u, 'post', { id: post.id, status })
  bus.emit(u, status === 'failed' ? 'post.failed' : 'post.published', { id: post.id, status, results })
  if (status !== 'published') await notify(u, status === 'failed' ? 'error' : 'warning', status === 'failed' ? 'A post could not be published' : 'A post was only partly published', Object.values(results).filter((r) => r.status === 'failed').map((r) => r.error).join(' · '), `post-history?post=${post.id}`)
  else await notify(u, 'success', 'Post published', post.caption.slice(0, 120), `post-history?post=${post.id}`)
  return status
}

/** Scheduled posts that are due and approved (when approval is required). */
let posting = false
export async function publishDue() {
  if (posting) return
  posting = true
  try {
    const due = await sql.all<PostRow>(`SELECT * FROM creator_post WHERE status = 'scheduled' AND "deletedAt" IS NULL AND "scheduledFor" <= ? LIMIT 20`, now())
    for (const p of due) {
      const s = await getSettings(p.userId)
      if (s.requirePublishApproval && !p.approvedAt) {
        if (!toJson<Record<string, unknown>>(p.results, {}).__waiting) {
          await sql.run('UPDATE creator_post SET results = ? WHERE id = ?', JSON.stringify({ ...toJson(p.results, {}), __waiting: now() }), p.id)
          await notify(p.userId, 'warning', 'A scheduled post is waiting for approval', p.caption.slice(0, 120), `content-publisher?post=${p.id}`)
        }
        continue
      }
      const claimed = await sql.run(`UPDATE creator_post SET status = 'publishing' WHERE id = ? AND status = 'scheduled'`, p.id)
      if (claimed.changes) await publishPost(p)
    }
  } catch (e) { console.error('creator publish', e) } finally { posting = false }
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export function socialRouter() {
  const r = Router()
  const V = can('social.view'), E = can('social.edit'), P = can('social.publish')

  r.get('/platforms', V, (_req, res) => res.json({
    items: Object.entries(PROVIDERS).filter(([k]) => k !== 'sandbox' || SANDBOX()).map(([key, p]) => ({
      key, name: p.name, configured: configured(key), scopes: p.scopes, docs: p.docs, review: p.review, limits: p.limits,
      env: p.env.filter(Boolean), redirectUri: redirectUri(key),
    })),
  }))

  r.get('/accounts', V, async (req: CReq, res) => {
    const rows = await sql.all<AcctRow>('SELECT * FROM creator_social_account WHERE "userId" = ? ORDER BY platform, name', req.creatorUser!)
    res.json({ items: rows.map(pubAcct) })
  })

  /** Starts OAuth: returns the platform's consent URL (state + PKCE are kept server-side). */
  r.post('/connect/:platform', E, limit('social-connect', 20), async (req: CReq, res) => {
    const key = String(req.params.platform)
    const p = PROVIDERS[key]
    if (!p || (key === 'sandbox' && !SANDBOX())) return void res.status(404).json({ error: 'Unknown platform.' })
    if (!configured(key)) return void res.status(409).json({ error: `${p.name} is not set up on this Desknoty server yet. ${p.env.filter(Boolean).join(' and ')} must be configured (see Help → Social setup).` })
    const state = randomBytes(24).toString('base64url')
    const verifier = randomBytes(48).toString('base64url')
    await sql.run('DELETE FROM creator_oauth_state WHERE "expiresAt" < ?', now())
    await sql.run('INSERT INTO creator_oauth_state ("stateHash", "userId", "actorId", platform, verifier, "expiresAt") VALUES (?, ?, ?, ?, ?, ?)',
      sha256(state), req.creatorUser!, req.cw!.actor, key, seal(verifier), new Date(Date.now() + 15 * 60_000).toISOString())
    const q: Record<string, string> = { response_type: 'code', redirect_uri: redirectUri(key), state, scope: p.scopes.join(key === 'tiktok' || key === 'instagram' || key === 'facebook' ? ',' : ' '), ...p.extraAuth }
    q[p.clientParam ?? 'client_id'] = key === 'sandbox' ? 'sandbox' : clientOf(p).id
    if (p.pkce) { q.code_challenge = createHash('sha256').update(verifier).digest('base64url'); q.code_challenge_method = 'S256' }
    const url = `${key === 'sandbox' ? BASE() : ''}${p.authUrl}?${new URLSearchParams(q)}`
    res.json({ url })
  })

  r.patch('/accounts/:id', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const a = await sql.get<AcctRow>('SELECT * FROM creator_social_account WHERE id = ? AND "userId" = ?', String(req.params.id), u)
    if (!a) return void res.status(404).json({ error: 'Not found.' })
    const name = req.body?.name !== undefined ? cleanText(req.body.name, 80) ?? a.name : a.name
    const group = req.body?.group !== undefined ? (cleanText(req.body.group, 60) ?? '') : a.groupName
    await sql.run('UPDATE creator_social_account SET name = ?, "groupName" = ?, "updatedAt" = ? WHERE id = ?', name, group, now(), a.id)
    res.json({ ok: true })
  })

  /** Checks the connection now (profile call), refreshing tokens when needed; updates name, picture and followers. */
  r.post('/accounts/:id/check', V, async (req: CReq, res) => {
    const a = await sql.get<AcctRow>('SELECT * FROM creator_social_account WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!a) return void res.status(404).json({ error: 'Not found.' })
    try {
      const t = await tokensFor(a)
      const profiles = await PROVIDERS[a.platform].profiles(t)
      const me = profiles.find((x) => x.externalId === a.externalId) ?? profiles[0]
      await sql.run(`UPDATE creator_social_account SET status = 'connected', "lastError" = NULL, "checkedAt" = ?, avatar = ?, meta = ?, handle = ? WHERE id = ?`, now(), me.avatar ?? a.avatar, JSON.stringify({ ...toJson(a.meta, {}), ...me.meta }), me.handle ?? a.handle, a.id)
      res.json({ ok: true, status: 'connected' })
    } catch (e) {
      await sql.run(`UPDATE creator_social_account SET status = CASE WHEN status = 'expired' THEN 'expired' ELSE 'error' END, "lastError" = ?, "checkedAt" = ? WHERE id = ?`, (e as Error).message.slice(0, 300), now(), a.id)
      res.json({ ok: false, error: (e as Error).message })
    }
  })

  /** Disconnect: tokens are erased immediately. Post history keeps the account's name. */
  r.delete('/accounts/:id', E, async (req: CReq, res) => {
    const a = await sql.get<AcctRow>('SELECT * FROM creator_social_account WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!a) return void res.status(404).json({ error: 'Not found.' })
    await sql.run(`UPDATE creator_social_account SET status = 'disconnected', "tokenBox" = NULL, "updatedAt" = ? WHERE id = ?`, now(), a.id)
    await logActivity(req.creatorUser!, 'social.disconnect', `${PROVIDERS[a.platform]?.name}: ${a.name}`, 'Stored tokens erased. Revoke Desknoty in the platform’s app settings too if you like.')
    res.json({ ok: true })
  })

  /* ---- posts ---- */
  r.get('/posts', V, async (req: CReq, res) => {
    const u = req.creatorUser!
    const from = typeof req.query.from === 'string' ? req.query.from : null
    const to = typeof req.query.to === 'string' ? req.query.to : null
    let rows = await sql.all<PostRow>(`SELECT * FROM creator_post WHERE "userId" = ? AND "deletedAt" IS ${req.query.bin === '1' ? 'NOT ' : ''}NULL ORDER BY COALESCE("scheduledFor", "createdAt") DESC LIMIT 2000`, u)
    if (from) rows = rows.filter((p) => (p.scheduledFor ?? p.createdAt) >= from)
    if (to) rows = rows.filter((p) => (p.scheduledFor ?? p.createdAt) < to)
    if (typeof req.query.status === 'string' && req.query.status) { const st = req.query.status.split(','); rows = rows.filter((p) => st.includes(p.status)) }
    res.json({ items: rows.map(pubPost) })
  })
  r.get('/posts/:id', V, async (req: CReq, res) => {
    const p = await sql.get<PostRow>('SELECT * FROM creator_post WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!p) return void res.status(404).json({ error: 'Not found.' })
    res.json({ item: pubPost(p) })
  })

  const readPost = async (req: CReq, res: Response, cur?: PostRow) => {
    const b = req.body ?? {}
    const caption = typeof b.caption === 'string' ? b.caption.slice(0, 40000) : cur?.caption ?? ''
    const title = typeof b.title === 'string' ? b.title.slice(0, 300) : cur?.title ?? ''
    const mediaIds = Array.isArray(b.mediaIds) ? b.mediaIds.filter((x: unknown) => typeof x === 'string').slice(0, 20) : toJson<string[]>(cur?.mediaIds, [])
    const targets: Target[] = Array.isArray(b.targets) ? b.targets.filter((t: Target) => t && typeof t.accountId === 'string').slice(0, 50).map((t: Target) => ({ accountId: t.accountId, options: Object.fromEntries(Object.entries(t.options ?? {}).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k.slice(0, 30), String(v).slice(0, 300)])) })) : toJson<Target[]>(cur?.targets, [])
    const tz = typeof b.tz === 'string' && isTimeZone(b.tz) ? b.tz : cur?.tz ?? (await getSettings(req.creatorUser!)).timezone
    let scheduledFor = cur?.scheduledFor ?? null
    if (b.scheduledFor !== undefined) {
      if (b.scheduledFor === null || b.scheduledFor === '') scheduledFor = null
      else if (Number.isNaN(Date.parse(b.scheduledFor))) return void res.status(400).json({ error: 'Invalid date.' })
      else scheduledFor = new Date(b.scheduledFor).toISOString()
    }
    return { caption, title, mediaIds, targets, tz, scheduledFor }
  }

  r.post('/posts', E, async (req: CReq, res) => {
    const v = await readPost(req, res); if (!v) return
    const id = newId('pst'); const t = now()
    await sql.run('INSERT INTO creator_post (id, "userId", status, title, caption, "mediaIds", targets, "scheduledFor", tz, "createdBy", "createdAt", "updatedAt") VALUES (?, ?, \'draft\', ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, req.creatorUser!, v.title, v.caption, JSON.stringify(v.mediaIds), JSON.stringify(v.targets), v.scheduledFor, v.tz, req.cw!.actor, t, t)
    await logActivity(req.creatorUser!, 'social.draft', v.caption.slice(0, 80))
    res.status(201).json({ item: pubPost((await sql.get<PostRow>('SELECT * FROM creator_post WHERE id = ?', id))!) })
  })

  r.patch('/posts/:id', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const cur = await sql.get<PostRow>('SELECT * FROM creator_post WHERE id = ? AND "userId" = ? AND "deletedAt" IS NULL', String(req.params.id), u)
    if (!cur) return void res.status(404).json({ error: 'Not found.' })
    if (!['draft', 'scheduled', 'failed'].includes(cur.status)) return void res.status(409).json({ error: 'Published posts cannot be edited here. Duplicate it to make a new one.' })
    const v = await readPost(req, res, cur); if (!v) return
    // Any change to a scheduled post needs approving again.
    const changed = v.caption !== cur.caption || v.title !== cur.title || JSON.stringify(v.mediaIds) !== cur.mediaIds || JSON.stringify(v.targets) !== cur.targets
    await sql.run('UPDATE creator_post SET title = ?, caption = ?, "mediaIds" = ?, targets = ?, "scheduledFor" = ?, tz = ?, "approvedAt" = ?, "approvedBy" = ?, "updatedAt" = ? WHERE id = ?',
      v.title, v.caption, JSON.stringify(v.mediaIds), JSON.stringify(v.targets), v.scheduledFor, v.tz, changed ? null : cur.approvedAt, changed ? null : cur.approvedBy, now(), cur.id)
    bus.emit(u, 'post', { id: cur.id })
    res.json({ item: pubPost((await sql.get<PostRow>('SELECT * FROM creator_post WHERE id = ?', cur.id))!) })
  })

  r.post('/posts/validate', V, async (req: CReq, res) => {
    const v = await readPost(req, res); if (!v) return
    res.json({ problems: await validatePost(req.creatorUser!, v) })
  })

  /** Schedule (or unschedule) a post. Scheduling validates it first. */
  r.post('/posts/:id/schedule', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const cur = await sql.get<PostRow>('SELECT * FROM creator_post WHERE id = ? AND "userId" = ? AND "deletedAt" IS NULL', String(req.params.id), u)
    if (!cur || !['draft', 'scheduled', 'failed'].includes(cur.status)) return void res.status(404).json({ error: 'Not found.' })
    if (req.body?.when === null) {
      await sql.run(`UPDATE creator_post SET status = 'draft', "scheduledFor" = NULL, "approvedAt" = NULL, "approvedBy" = NULL, "updatedAt" = ? WHERE id = ?`, now(), cur.id)
      return void res.json({ ok: true })
    }
    const when = Date.parse(req.body?.when)
    if (Number.isNaN(when) || when < Date.now() - 60_000) return void res.status(400).json({ error: 'Pick a time in the future.' })
    const problems = await validatePost(u, { title: cur.title, caption: cur.caption, mediaIds: toJson(cur.mediaIds, []), targets: toJson(cur.targets, []) })
    if (problems.length) return void res.status(400).json({ error: problems.map((p) => p.message).join(' '), problems })
    const approve = req.body?.approve === true && req.cw!.perms.has('social.publish')
    await sql.run(`UPDATE creator_post SET status = 'scheduled', "scheduledFor" = ?, "approvedAt" = ?, "approvedBy" = ?, "updatedAt" = ? WHERE id = ?`,
      new Date(when).toISOString(), approve ? now() : cur.approvedAt, approve ? req.cw!.actor : cur.approvedBy, now(), cur.id)
    await logActivity(u, 'social.schedule', cur.caption.slice(0, 80), new Date(when).toISOString())
    bus.emit(u, 'post', { id: cur.id, status: 'scheduled' })
    res.json({ ok: true })
  })

  r.post('/posts/:id/approve', P, async (req: CReq, res) => {
    const cur = await sql.get<PostRow>('SELECT * FROM creator_post WHERE id = ? AND "userId" = ? AND "deletedAt" IS NULL', String(req.params.id), req.creatorUser!)
    if (!cur || cur.status !== 'scheduled') return void res.status(409).json({ error: 'Only scheduled posts can be approved.' })
    const results = toJson<Record<string, unknown>>(cur.results, {}); delete results.__waiting
    await sql.run('UPDATE creator_post SET "approvedAt" = ?, "approvedBy" = ?, results = ? WHERE id = ?', now(), req.cw!.actor, JSON.stringify(results), cur.id)
    await logActivity(req.creatorUser!, 'social.approve', cur.caption.slice(0, 80))
    res.json({ ok: true })
  })

  /** Publish now (an explicit, approved action by someone allowed to publish). */
  r.post('/posts/:id/publish', P, limit('social-publish', 20), async (req: CReq, res) => {
    const cur = await sql.get<PostRow>('SELECT * FROM creator_post WHERE id = ? AND "userId" = ? AND "deletedAt" IS NULL', String(req.params.id), req.creatorUser!)
    if (!cur) return void res.status(404).json({ error: 'Not found.' })
    const retry = req.body?.retryFailed === true
    if (!retry && !['draft', 'scheduled'].includes(cur.status)) return void res.status(409).json({ error: `This post is ${cur.status}.` })
    if (retry && !['failed', 'partial'].includes(cur.status)) return void res.status(409).json({ error: 'Nothing to retry.' })
    const problems = await validatePost(req.creatorUser!, { title: cur.title, caption: cur.caption, mediaIds: toJson(cur.mediaIds, []), targets: toJson(cur.targets, []).filter((t: Target) => !retry || toJson<Record<string, Result>>(cur.results, {})[t.accountId]?.status !== 'published') })
    if (problems.length) return void res.status(400).json({ error: problems.map((p) => p.message).join(' '), problems })
    const claimed = await sql.run(`UPDATE creator_post SET status = 'publishing', "approvedAt" = ?, "approvedBy" = ? WHERE id = ? AND status = ?`, now(), req.cw!.actor, cur.id, cur.status)
    if (!claimed.changes) return void res.status(409).json({ error: 'This post is already being published.' })
    await logActivity(req.creatorUser!, retry ? 'social.retry' : 'social.publish', cur.caption.slice(0, 80))
    res.status(202).json({ ok: true })
    void publishPost({ ...cur, approvedAt: now() }, retry)
  })

  r.post('/posts/:id/duplicate', E, async (req: CReq, res) => {
    const cur = await sql.get<PostRow>('SELECT * FROM creator_post WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!cur) return void res.status(404).json({ error: 'Not found.' })
    const id = newId('pst'); const t = now()
    await sql.run('INSERT INTO creator_post (id, "userId", status, title, caption, "mediaIds", targets, tz, "createdBy", "createdAt", "updatedAt") VALUES (?, ?, \'draft\', ?, ?, ?, ?, ?, ?, ?, ?)',
      id, cur.userId, cur.title, cur.caption, cur.mediaIds, cur.targets, cur.tz, req.cw!.actor, t, t)
    res.status(201).json({ item: pubPost((await sql.get<PostRow>('SELECT * FROM creator_post WHERE id = ?', id))!) })
  })

  r.delete('/posts/:id', E, async (req: CReq, res) => {
    const cur = await sql.get<PostRow>('SELECT * FROM creator_post WHERE id = ? AND "userId" = ? AND "deletedAt" IS NULL', String(req.params.id), req.creatorUser!)
    if (!cur) return void res.status(404).json({ error: 'Not found.' })
    if (cur.status === 'publishing') return void res.status(409).json({ error: 'Wait until publishing has finished.' })
    await sql.run('UPDATE creator_post SET "deletedAt" = ?, status = CASE WHEN status = \'scheduled\' THEN \'draft\' ELSE status END WHERE id = ?', now(), cur.id)
    await logActivity(req.creatorUser!, 'social.delete', cur.caption.slice(0, 80), 'Removed from Desknoty only; anything already published stays on the platform.')
    res.json({ ok: true })
  })
  r.post('/posts/:id/restore', E, async (req: CReq, res) => {
    const r2 = await sql.run('UPDATE creator_post SET "deletedAt" = NULL WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    res.status(r2.changes ? 200 : 404).json({ ok: Boolean(r2.changes) })
  })

  /* ---- analytics: only what platforms report ---- */
  r.get('/analytics', V, async (req: CReq, res) => {
    const u = req.creatorUser!
    const posts = await sql.all<PostRow>(`SELECT * FROM creator_post WHERE "userId" = ? AND status IN ('published', 'partial') AND "deletedAt" IS NULL ORDER BY "updatedAt" DESC LIMIT 500`, u)
    const metrics = await sql.all<{ postId: string; accountId: string; at: string; data: string }>('SELECT "postId", "accountId", at, data FROM creator_post_metric WHERE "userId" = ? ORDER BY at', u)
    const latest = new Map<string, { at: string; data: Record<string, number> }>()
    for (const m of metrics) latest.set(`${m.postId}|${m.accountId}`, { at: m.at, data: toJson(m.data, {}) })
    const accounts = (await sql.all<AcctRow>('SELECT * FROM creator_social_account WHERE "userId" = ?', u)).map(pubAcct)
    res.json({
      accounts: accounts.map((a) => ({ id: a.id, name: a.name, platform: a.platform, platformName: a.platformName, followers: (a.meta as { followers?: number }).followers ?? null, checkedAt: a.checkedAt })),
      posts: posts.map((p) => ({ id: p.id, caption: p.caption.slice(0, 140), at: p.scheduledFor ?? p.updatedAt, results: Object.entries(toJson<Record<string, Result>>(p.results, {})).filter(([k, r]) => !k.startsWith('__') && r.status === 'published').map(([accountId, r]) => ({ accountId, url: r.url, metrics: latest.get(`${p.id}|${accountId}`) ?? null })) })),
    })
  })
  r.post('/analytics/refresh', V, limit('social-metrics', 6), async (req: CReq, res) => {
    const u = req.creatorUser!
    const posts = await sql.all<PostRow>(`SELECT * FROM creator_post WHERE "userId" = ? AND status IN ('published', 'partial') AND "deletedAt" IS NULL ORDER BY "updatedAt" DESC LIMIT 100`, u)
    let updated = 0; const errors: string[] = []
    for (const p of posts) for (const [accountId, r] of Object.entries(toJson<Record<string, Result>>(p.results, {}))) {
      if (accountId.startsWith('__') || r.status !== 'published' || !r.externalId) continue
      const a = await sql.get<AcctRow>('SELECT * FROM creator_social_account WHERE id = ? AND "userId" = ?', accountId, u)
      const pr = a && PROVIDERS[a.platform]
      if (!a || !pr?.metrics || a.status !== 'connected') continue
      try {
        const data = await pr.metrics(await tokensFor(a), { externalId: a.externalId }, r.externalId)
        await sql.run('INSERT INTO creator_post_metric (id, "userId", "postId", "accountId", at, data) VALUES (?, ?, ?, ?, ?, ?)', newId('met'), u, p.id, accountId, now(), JSON.stringify(data))
        updated++
      } catch (e) { errors.push(`${pr.name}: ${(e as Error).message}`) }
    }
    res.json({ updated, errors: [...new Set(errors)].slice(0, 10) })
  })
  return r
}

/** Public OAuth callback, sandbox consent page and signed media links (no Creator session guard). */
export function socialPublicRouter() {
  const r = Router()
  r.get('/api/creator-social/callback/:platform', async (req: Request, res: Response) => {
    const key = String(req.params.platform)
    const back = (msg: string, ok = false) => res.redirect(302, `/creator/social-accounts?${ok ? 'connected' : 'error'}=${encodeURIComponent(msg)}`)
    const state = String(req.query.state ?? '')
    const row = state ? await sql.get<{ userId: string; actorId: string; platform: string; verifier: string; expiresAt: string }>('SELECT "userId", "actorId", platform, verifier, "expiresAt" FROM creator_oauth_state WHERE "stateHash" = ?', sha256(state)) : undefined
    if (!row || row.platform !== key || row.expiresAt < now()) return back('That sign-in link expired. Try connecting again.')
    await sql.run('DELETE FROM creator_oauth_state WHERE "stateHash" = ?', sha256(state))
    // The browser finishing the flow must be the person who started it.
    const s = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) }).catch(() => null)
    if (!s || s.user.id !== row.actorId) return back('Please finish connecting in the same browser you started from.')
    if (req.query.error) return back(`${PROVIDERS[key]?.name ?? key} said: ${String(req.query.error_description ?? req.query.error).slice(0, 200)}`)
    try {
      const tokens = await exchange(key, String(req.query.code ?? ''), unseal(row.verifier))
      const profiles = await PROVIDERS[key].profiles(tokens)
      for (const p of profiles) {
        const box = seal(JSON.stringify(p.tokens ?? tokens))
        const existing = await sql.get<{ id: string }>('SELECT id FROM creator_social_account WHERE "userId" = ? AND platform = ? AND "externalId" = ?', row.userId, key, p.externalId)
        const t = now()
        if (existing) await sql.run(`UPDATE creator_social_account SET name = ?, handle = ?, avatar = ?, status = 'connected', scopes = ?, "tokenBox" = ?, meta = ?, "lastError" = NULL, "checkedAt" = ?, "updatedAt" = ? WHERE id = ?`, p.name, p.handle ?? '', p.avatar ?? '', PROVIDERS[key].scopes.join(' '), box, JSON.stringify(p.meta ?? {}), t, t, existing.id)
        else await sql.run(`INSERT INTO creator_social_account (id, "userId", platform, "externalId", name, handle, avatar, status, scopes, "tokenBox", meta, "checkedAt", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, 'connected', ?, ?, ?, ?, ?, ?)`,
          newId('soc'), row.userId, key, p.externalId, p.name, p.handle ?? '', p.avatar ?? '', PROVIDERS[key].scopes.join(' '), box, JSON.stringify(p.meta ?? {}), t, t, t)
      }
      await logActivity(row.userId, 'social.connect', `${PROVIDERS[key].name}: ${profiles.map((p) => p.name).join(', ')}`)
      back(`${PROVIDERS[key].name} connected`, true)
    } catch (e) { back(`Could not connect ${PROVIDERS[key]?.name ?? key}: ${(e as Error).message}`) }
  })

  r.get('/api/creator-social/sandbox/authorize', async (req: Request, res: Response) => {
    if (!SANDBOX()) return void res.status(404).end()
    const redirect = String(req.query.redirect_uri ?? '')
    if (!redirect.startsWith(`${BASE()}/api/creator-social/callback/sandbox`)) return void res.status(400).send('Bad redirect.')
    const u = new URL(redirect); u.searchParams.set('code', randomBytes(12).toString('hex')); u.searchParams.set('state', String(req.query.state ?? ''))
    res.set('Content-Type', 'text/html').send(`<!doctype html><meta name="viewport" content="width=device-width"><title>Sandbox consent</title><body style="font-family:system-ui;max-width:420px;margin:60px auto"><h1>Sandbox platform</h1><p>This is Desknoty's local test platform. Approving creates a test account; nothing is posted anywhere.</p><p><a href="${u.toString().replace(/"/g, '&quot;')}" id="approve" style="background:#2563eb;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Approve</a></p></body>`)
  })

  r.get('/api/creator-public/m/:user/:id/:exp/:sig', async (req: Request, res: Response) => {
    const { user, id, exp, sig } = req.params as Record<string, string>
    if (Number(exp) < Date.now() / 1000 || !safeEqual(sig, hmac(signKey(), `${user}.${id}.${exp}`).slice(0, 32))) return void res.status(403).end()
    const m = await getMedia(user, id)
    if (!m || m.isFolder || !m.blobId) return void res.status(404).end()
    const { streamFile } = await import('./creator-media.ts')
    await streamFile(req, res, m)
  })
  return r
}
