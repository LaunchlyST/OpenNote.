import { lazy, Suspense, useEffect, useRef } from 'react'
import { AuthProvider, useAuth } from './auth'
import { RouterProvider, useRouter } from './router'
import type { Screen } from './screens'
import { SITE, useDocumentMeta } from './landing/seo'
import { Button, Logo } from './landing/components/primitives'
import { LandingGate } from './landing/LandingGate'
import { HomeGate } from './landing/HomeGate'
import { isRootShortId, isShortProductId } from '../shared/short-link.ts'

/**
 * Application shell.
 *
 * `/`          → the Coming Soon entry screen; `/landing` is gated by it
 * `/landing`   → the public Desknoty landing page (invite code required)
 * `/app`       → the Desknoty calendar (also reachable at `/dashboard`)
 * `/app/signin`, `/app/signup`, `/app/account` → the existing auth screens
 *
 * The calendar is code-split so a first-time visitor to the landing page never
 * downloads it. Nothing inside `App.tsx` is rewritten — the route only chooses
 * which subtree is mounted, and passes the initial screen when the URL asks for
 * one.
 */
const App = lazy(() => import('./App'))

// Isolated design-exploration routes (`/design` and `/design/a|b|c`). Lazy so
// they never load on `/` or `/landing`. Review surface only — the production
// Coming Soon page is untouched. Safe to remove after a concept is chosen.
const DesignPreview = lazy(() => import('./design/DesignPreview'))

// Public seller storefronts at /store/<handle>. No account needed; never gated.
const PublicStore = lazy(() => import('./store/PublicStore'))
// Shared desknoty.com/p/<shortId> links. This is the GitHub Pages bootstrap;
// Express answers the same path with a real redirect when it hosts the site.
const ShortLink = lazy(() => import('./store/ShortLink'))
const CreatorApp = lazy(() => import('./creator/CreatorApp'))
const BillingPage = lazy(() => import('./components/SettingsPage').then((m) => ({ default: m.BillingPage })))
const NewHome = lazy(() => import('./landing/NewHome'))

/** desknoty.com/home-preview: the new homepage, for signed-in admins only. */
function HomePreview() {
  const { user, loading } = useAuth()
  const { navigate } = useRouter()
  useEffect(() => {
    if (!loading && user?.role !== 'admin') navigate(user ? '/' : '/app/signin', { replace: true })
  }, [loading, user, navigate])
  if (loading || user?.role !== 'admin') return <div style={{ minHeight: '100vh', background: '#000' }} />
  return <Suspense fallback={<div style={{ minHeight: '100vh', background: '#000' }} />}><NewHome mode="open" /></Suspense>
}

function screenForPath(path: string): Screen | undefined {
  if (path === '/app/signin' || path === '/signin') return 'signin'
  if (path === '/app/signup' || path === '/signup') return 'signup'
  if (path === '/app/account' || path === '/account') return 'account'
  if (path === '/app/forgot-password') return 'forgot'
  if (path === '/app/reset-password') return 'reset'
  return undefined
}

/** The workspace picker, project dashboards and project calendars share one mounted app. */
function isWorkspaceRoute(path: string): boolean {
  return (
    path === '/app' ||
    path === '/dashboard' ||
    path === '/app/free' ||
    path === '/app/pro' ||
    path === '/app/pro/video' ||
    /^\/app\/project\/[^/]+$/.test(path)
  )
}

function isAppRoute(path: string): boolean {
  return (
    isWorkspaceRoute(path) ||
    path === '/app' ||
    path === '/dashboard' ||
    path === '/app/signin' ||
    path === '/app/signup' ||
    path === '/app/account' ||
    path === '/app/forgot-password' ||
    path === '/app/reset-password'
  )
}

function RouteFallback() {
  return (
    <div className="grid h-full min-h-[60vh] w-full place-items-center bg-canvas">
      <div className="flex flex-col items-center gap-4">
        <Logo />
        <span
          className="h-1 w-24 overflow-hidden rounded-full bg-[#e4e6ec]"
          aria-hidden="true"
        >
          <span
            className="block h-full w-1/3 rounded-full bg-lime-bright"
            style={{ animation: 'lp-spin-slow 1s linear infinite', width: '40%' }}
          />
        </span>
        <span className="sr-only" role="status">
          Loading Desknoty…
        </span>
      </div>
    </div>
  )
}

function NotFound() {
  useDocumentMeta(`Page not found — ${SITE.name}`, SITE.description)
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-6 bg-lp-bg px-6 text-center">
      <Logo />
      <div>
        <h1 className="text-[28px] font-semibold tracking-[-0.03em] text-lp-ink">
          This page doesn’t exist
        </h1>
        <p className="mt-2 text-[15px] text-lp-body">
          The link may be out of date. Try the calendar or start again from the
          home page.
        </p>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row">
        <Button href="/" variant="secondary" size="lg">
          Back to home
        </Button>
        <Button href="/app" variant="primary" size="lg">
          Open calendar
        </Button>
      </div>
    </div>
  )
}

function Routes() {
  const { path } = useRouter()
  const previous = useRef(path)

  // A route change always starts at the top; in-page scrolling is handled by
  // the landing page's own anchor logic and never changes the path.
  useEffect(() => {
    if (previous.current === path) return
    previous.current = path
    window.scrollTo({ top: 0, behavior: 'auto' })
  }, [path])

  if (path.startsWith('/design')) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <DesignPreview />
      </Suspense>
    )
  }
  if (path.startsWith('/store/') && path.length > '/store/'.length) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <PublicStore path={path} />
      </Suspense>
    )
  }
  if (path === '/') return <HomeGate />
  if (path === '/landing') return <LandingGate />
  if (path === '/app/billing') {
    return (
      <Suspense fallback={<RouteFallback />}>
        <BillingPage />
      </Suspense>
    )
  }
  if (path === '/creator' || path.startsWith('/creator/')) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <CreatorApp />
      </Suspense>
    )
  }
  const bare = path.replace(/\/$/, '').slice(1)
  const shortId = path.startsWith('/p/') ? path.slice(3) : isRootShortId(bare) ? bare : ''
  if (isShortProductId(shortId)) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <ShortLink shortId={shortId} />
      </Suspense>
    )
  }
  // The new homepage before launch: admins only (everyone else goes back to the waitlist)
  if (path === '/home-preview') return <HomePreview />
  if (isAppRoute(path)) {
    // The key remounts the calendar when the path changes, so a different
    // `initialScreen` (e.g. /app → /app/signup) is honoured immediately
    // instead of being ignored by an already-mounted ScreenProvider.
    return (
      <Suspense fallback={<RouteFallback />}>
        <App key={isWorkspaceRoute(path) ? 'workspace' : path} screen={screenForPath(path)} />
      </Suspense>
    )
  }
  // A store's short address: desknoty.com/<handle> (plus /p/<id>, /thanks, /order/<id>).
  // App paths above always win; store handles can't use their names (reserved on the server).
  if (/^\/[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])(?:\/(?:p\/[^/]+|thanks|order\/[^/]+))?\/?$/.test(path)) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <PublicStore path={`/store${path}`} />
      </Suspense>
    )
  }
  return <NotFound />
}

export default function Root() {
  return (
    <AuthProvider>
      <RouterProvider>
        <Routes />
      </RouterProvider>
    </AuthProvider>
  )
}