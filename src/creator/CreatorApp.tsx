import { TeamScreen, PermissionsScreen, ApiScreen, McpScreen, WebhooksScreen, DevDocsScreen, BackupsScreen } from './admin'
import { useEffect, useState } from 'react'
import { ChevronsLeft, ChevronsRight, ArrowLeft, Moon, Sun, Lock } from 'lucide-react'
import { useRouter } from '../router'
import { apiUrl } from '../lib/api-base'
import { Logo } from '../landing/components/primitives'
import { ALL_MODULES, CREATOR_GROUPS, isLive } from './modules'
import { MediaScreen } from './media'
import { EditorScreen } from './editor'
import { AiAssistantScreen, AiImageScreen, AiVideoScreen } from './ai'
import { AccountsScreen, PublisherScreen, CalendarScreen, PostHistoryScreen, AnalyticsScreen } from './social'
import { StudioScreen, BuilderScreen, TemplatesScreen, SchedulerScreen, RunningTasksScreen, TaskHistoryScreen } from './automation'
import { SyncScreen, AppsScreen, FilesScreen, NetworkScreen, AdbScreen } from './tools'
import { CreatorProvider, PhonesScreen, WallScreen, ComputersScreen, ResourcesScreen, GroupsScreen, BrowsersScreen, ActivityScreen } from './screens'
import { ProjectBar, useProjectId } from './projects'
import './creator.css'

type Access = 'loading' | 'ok' | 'signin' | 'upgrade' | 'error'
const THEME_KEY = 'desknoty.creator.theme'
const COLLAPSE_KEY = 'desknoty.creator.collapsed'

export default function CreatorApp() {
  const { path, navigate } = useRouter()
  const [access, setAccess] = useState<Access>('loading')
  const [dark, setDark] = useState(() => localStorage.getItem(THEME_KEY) === 'dark')
  const [collapsed, setCollapsed] = useState(() => { const v = localStorage.getItem(COLLAPSE_KEY); return v ? v === '1' : window.innerWidth < 720 })
  const [projectId, setProjectId] = useProjectId()
  const active = ALL_MODULES.find((x) => isLive(x) && path.split("?")[0] === `/creator/${x.id}`) ?? ALL_MODULES[0]

  useEffect(() => {
    let alive = true
    fetch(apiUrl('/api/creator/access'), { credentials: 'include' })
      .then((r) => alive && setAccess(r.ok ? 'ok' : r.status === 401 ? 'signin' : r.status === 403 ? 'upgrade' : 'error'))
      .catch(() => alive && setAccess('error'))
    return () => { alive = false }
  }, [])
  useEffect(() => { localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light') }, [dark])
  useEffect(() => { localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0') }, [collapsed])

  const shell = (body: React.ReactNode) => <div className={`cr-root${dark ? ' cr-dark' : ''}`} data-testid="creator">{body}</div>

  if (access !== 'ok') {
    const msg = {
      loading: ['Checking your plan…', ''],
      signin: ['Sign in to open Creator', 'Creator is part of Desknoty Pro.'],
      upgrade: ['Creator is included with Pro', 'Upgrade to Desknoty Pro to use Creator. Your Free plan stays as it is.'],
      error: ['Creator could not load', 'Check your connection and try again.'],
    }[access]
    return shell(
      <div className="cr-gate" data-testid={`creator-${access}`}>
        <Logo size="md" tone={dark ? "paper" : "ink"} />
        {access !== 'loading' && <Lock className="cr-gate-icon" />}
        <h1>{msg[0]}</h1>
        {msg[1] && <p>{msg[1]}</p>}
        <div className="cr-gate-actions">
          {access === 'signin' && <button className="cr-btn cr-btn-primary" onClick={() => navigate('/app/signin')}>Sign in</button>}
          {access === 'upgrade' && <button className="cr-btn cr-btn-primary" onClick={() => { window.location.href = '/app/billing' }}>See Pro plan</button>}
          {access === 'error' && <button className="cr-btn cr-btn-primary" onClick={() => location.reload()}>Try again</button>}
          {access !== 'loading' && <button className="cr-btn" onClick={() => navigate('/')}>Back to Desknoty</button>}
        </div>
      </div>,
    )
  }

  return shell(
    <CreatorProvider projectId={projectId}>
    <div className={`cr-layout${collapsed ? ' cr-collapsed' : ''}`}>
      <aside className="cr-side" aria-label="Creator navigation">
        <div className="cr-side-top">
          {!collapsed && <Logo size="sm" tone={dark ? "paper" : "ink"} />}
          <button className="cr-icon-btn" aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} onClick={() => setCollapsed((c) => !c)}>
            {collapsed ? <ChevronsRight size={16} /> : <ChevronsLeft size={16} />}
          </button>
        </div>
        <nav className="cr-nav">
          {CREATOR_GROUPS.map((g) => (
            <div key={g.title} className="cr-group">
              {!collapsed && <div className="cr-group-title">{g.title}</div>}
              {g.items.map((it) => {
                const live = isLive(it)
                return (
                  <button
                    key={it.id}
                    className={`cr-nav-item${it.id === active.id ? ' is-active' : ''}`}
                    disabled={!live}
                    title={live ? it.label : `${it.label}: coming in phase ${it.phase}`}
                    onClick={() => navigate(`/creator/${it.id}`)}
                  >
                    <span className="cr-nav-dot" />
                    {!collapsed && <span className="cr-nav-label">{it.label}</span>}
                    {!collapsed && !live && <span className="cr-soon">Phase {it.phase}</span>}
                  </button>
                )
              })}
            </div>
          ))}
        </nav>
        <div className="cr-side-bottom">
          <button className="cr-nav-item" onClick={() => setDark((d) => !d)}>
            {dark ? <Sun size={15} /> : <Moon size={15} />}{!collapsed && <span className="cr-nav-label">{dark ? 'Light mode' : 'Dark mode'}</span>}
          </button>
          <button className="cr-nav-item" onClick={() => navigate('/')} data-testid="creator-back">
            <ArrowLeft size={15} />{!collapsed && <span className="cr-nav-label">Back to Desknoty</span>}
          </button>
        </div>
      </aside>
      <main className="cr-main">
        <header className="cr-head"><h1>{active.label}</h1><ProjectBar projectId={projectId} setProjectId={setProjectId} /></header>
        <section className="cr-body" key={projectId ?? "none"}>
          {active.id === 'overview' && <Overview />}
          {active.id === 'settings' && <SettingsPane dark={dark} setDark={setDark} collapsed={collapsed} setCollapsed={setCollapsed} />}
          {active.id === 'help-centre' && <Help />}
          {active.id === 'cloud-phones' && <PhonesScreen />}
          {active.id === 'device-wall' && <WallScreen />}
          {active.id === 'connected-computers' && <ComputersScreen />}
          {active.id === 'computer-resources' && <ResourcesScreen />}
          {active.id === 'device-groups' && <GroupsScreen />}
          {active.id === 'browser-profiles' && <BrowsersScreen />}
          {active.id === 'activity-logs' && <ActivityScreen />}
          {active.id === 'synchronizer' && <SyncScreen />}
          {active.id === 'application-manager' && <AppsScreen />}
          {active.id === 'file-manager' && <FilesScreen />}
          {active.id === 'network-manager' && <NetworkScreen />}
          {active.id === 'adb' && <AdbScreen />}
          {active.id === 'media-library' && <MediaScreen />}
          {active.id === 'video-editor' && <EditorScreen />}
          {active.id === 'ai-assistant' && <AiAssistantScreen />}
          {active.id === 'ai-image-generator' && <AiImageScreen />}
          {active.id === 'ai-video-generator' && <AiVideoScreen />}
          {active.id === 'automation-studio' && <StudioScreen />}
          {active.id === 'visual-workflow-builder' && <BuilderScreen />}
          {active.id === 'automation-templates' && <TemplatesScreen />}
          {active.id === 'task-scheduler' && <SchedulerScreen />}
          {active.id === 'running-tasks' && <RunningTasksScreen />}
          {active.id === 'task-history' && <TaskHistoryScreen />}
          {active.id === 'social-accounts' && <AccountsScreen />}
          {active.id === 'content-publisher' && <PublisherScreen />}
          {active.id === 'content-calendar' && <CalendarScreen />}
          {active.id === 'post-history' && <PostHistoryScreen />}
          {active.id === 'analytics' && <AnalyticsScreen />}
          {active.id === 'team-members' && <TeamScreen />}
          {active.id === 'permissions' && <PermissionsScreen />}
          {active.id === 'api' && <ApiScreen />}
          {active.id === 'mcp-integration' && <McpScreen />}
          {active.id === 'webhooks' && <WebhooksScreen />}
          {active.id === 'developer-documentation' && <DevDocsScreen />}
          {active.id === 'backups' && <BackupsScreen />}
        </section>
      </main>
    </div>
    </CreatorProvider>,
  )
}

function Overview() {
  const phases = [...new Set(ALL_MODULES.map((x) => x.phase))].sort()
  return (
    <>
      <p className="cr-lead">Creator is included with your Pro plan. Modules switch on as each build phase is finished and tested.</p>
      <table className="cr-table">
        <thead><tr><th>Phase</th><th>Modules</th><th>Status</th></tr></thead>
        <tbody>
          {phases.map((p) => (
            <tr key={p}>
              <td>{p}</td>
              <td>{ALL_MODULES.filter((x) => x.phase === p).map((x) => x.label).join(', ')}</td>
              <td>{(() => { const n = ALL_MODULES.filter((x) => x.phase === p && isLive(x)).length; const all = n === ALL_MODULES.filter((x) => x.phase === p).length; return <span className={`cr-pill${n ? ' is-live' : ''}`}>{all ? 'Live' : n ? 'Partly live' : 'Planned'}</span> })()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )
}

function SettingsPane(p: { dark: boolean; setDark: (v: boolean) => void; collapsed: boolean; setCollapsed: (v: boolean) => void }) {
  return (
    <div className="cr-card">
      <label className="cr-row"><span>Dark mode</span><input type="checkbox" checked={p.dark} onChange={(e) => p.setDark(e.target.checked)} /></label>
      <label className="cr-row"><span>Collapsed sidebar</span><input type="checkbox" checked={p.collapsed} onChange={(e) => p.setCollapsed(e.target.checked)} /></label>
    </div>
  )
}

function Help() {
  return (
    <div className="cr-card cr-prose">
      <p><b>Phones run on your own computer.</b> The Desknoty Creator desktop companion runs Android emulators on your PC and streams them here, so how many run at once depends on your hardware, not your plan.</p>
      <p><b>Social publishing</b> uses each platform's official API and needs their approval before posting works.</p>
      <p>Questions? Use Account → Support in Desknoty.</p>
    </div>
  )
}
