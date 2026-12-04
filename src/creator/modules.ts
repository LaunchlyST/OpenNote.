/** Every Creator module, grouped as in the sidebar. `phase` = build phase; 1 = live now. */
export interface CreatorModule { id: string; label: string; phase: number }
export interface CreatorGroup { title: string; items: CreatorModule[] }

const m = (label: string, phase: number): CreatorModule => ({ id: label.toLowerCase().replace(/[^a-z0-9]+/g, '-'), label, phase })

export const CREATOR_GROUPS: CreatorGroup[] = [
  { title: 'Workspace', items: [m('Overview', 1), m('Cloud Phones', 2), m('Browser Profiles', 2), m('Device Wall', 2), m('Synchronizer', 3), m('Device Groups', 2)] },
  { title: 'Automation', items: [m('Automation Studio', 5), m('Visual Workflow Builder', 5), m('Automation Templates', 5), m('Task Scheduler', 5), m('Running Tasks', 5), m('Task History', 5)] },
  { title: 'Social Media', items: [m('Social Accounts', 6), m('Content Publisher', 6), m('Content Calendar', 6), m('Post History', 6), m('Analytics', 6)] },
  { title: 'Creative Tools', items: [m('AI Assistant', 4), m('AI Image Generator', 4), m('AI Video Generator', 4), m('Video Editor', 4), m('Media Library', 4)] },
  { title: 'Management', items: [m('Application Manager', 3), m('File Manager', 3), m('Network Manager', 3), m('Team Members', 7), m('Permissions', 7), m('Activity Logs', 2)] },
  { title: 'Developer Tools', items: [m('API', 7), m('ADB', 3), m('MCP Integration', 7), m('Webhooks', 7), m('Developer Documentation', 7)] },
  { title: 'System', items: [m('Computer Resources', 2), m('Connected Computers', 2), m('Backups', 7), m('Settings', 1), m('Help Centre', 1)] },
]

/** Highest finished phase: modules up to this phase are switched on. */
export const LIVE_PHASE = 3

export const ALL_MODULES = CREATOR_GROUPS.flatMap((g) => g.items)

/** Modules of a later phase that are already finished and switched on. */
const LIVE_EARLY = new Set(['media-library', 'video-editor', 'ai-assistant', 'ai-image-generator', 'ai-video-generator'])
export const isLive = (x: CreatorModule) => x.phase <= LIVE_PHASE || LIVE_EARLY.has(x.id)
