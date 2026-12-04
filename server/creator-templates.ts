/**
 * Built-in automation templates. Each is an ordinary workflow graph the user
 * copies into their own workspace and then edits; nothing runs until they
 * choose a phone, folder or account where a step needs one.
 */
import type { GNode, Graph } from './creator-tasks.ts'

/** Lays steps out top-to-bottom and links them in order. */
function chain(steps: Omit<GNode, 'id' | 'x' | 'y'>[], vars: Graph['variables'] = []): Graph {
  const nodes = steps.map((s, i) => ({ ...s, id: `n${i + 1}`, x: 320, y: 60 + i * 120 }))
  const edges = nodes.slice(1).map((n, i) => ({ id: `e${i + 1}`, from: nodes[i].id, port: 'out', to: n.id }))
  return { nodes, edges, variables: vars }
}

export const TEMPLATES: { id: string; name: string; category: string; description: string; graph: Graph }[] = [
  {
    id: 'promo-launch', name: 'Product promotion week', category: 'Promotion',
    description: 'Writes a launch caption with your local AI model and schedules a post to your connected accounts. You approve the post before it goes out.',
    graph: chain([
      { type: 'trigger', config: { kind: 'manual' } },
      { type: 'set', label: 'Product', config: { name: 'product', value: 'My digital product' } },
      { type: 'ai.text', label: 'Write caption', config: { prompt: 'Write a short, honest social caption (max 200 characters) announcing {{product}}. Add 5 relevant hashtags.', saveAs: 'caption' } },
      { type: 'social.post', label: 'Schedule post', config: { caption: '{{caption}}', when: '', accountIds: [], mediaIds: [] } },
      { type: 'notify', config: { title: 'Launch post ready for review', message: '{{caption}}', level: 'success' } },
    ]),
  },
  {
    id: 'content-prep', name: 'Prepare a video for short-form', category: 'Content preparation',
    description: 'Runs when a video lands in a folder: makes a 9:16 copy, generates subtitles with Whisper and a thumbnail.',
    graph: chain([
      { type: 'trigger', config: { kind: 'file', folderId: '', fileKind: 'video' } },
      { type: 'media.convert', label: 'Resize to 9:16', config: { mediaId: '{{trigger.mediaId}}', preset: 'resize-916', saveAs: 'vertical' } },
      { type: 'ai.subtitles', label: 'Subtitles', config: { mediaId: '{{trigger.mediaId}}', saveAs: 'srt' } },
      { type: 'media.convert', label: 'Thumbnail', config: { mediaId: '{{trigger.mediaId}}', preset: 'thumbnail' } },
      { type: 'notify', config: { title: '{{trigger.name}} is ready', level: 'success' } },
    ]),
  },
  {
    id: 'batch-resize', name: 'Resize a whole folder', category: 'Video resizing',
    description: 'Converts every file in a folder to 9:16 (1080×1920) for TikTok, Reels and Shorts.',
    graph: {
      nodes: [
        { id: 'n1', type: 'trigger', config: { kind: 'manual' }, x: 320, y: 60 },
        { id: 'n2', type: 'loop', label: 'Each file in folder', config: { mode: 'media', folderId: '', as: 'file' }, x: 320, y: 180 },
        { id: 'n3', type: 'media.convert', label: 'Resize to 9:16', config: { mediaId: '{{file}}', preset: 'resize-916' }, x: 600, y: 300 },
        { id: 'n4', type: 'notify', config: { title: 'Folder resized', level: 'success' }, x: 320, y: 420 },
      ],
      edges: [{ id: 'e1', from: 'n1', port: 'out', to: 'n2' }, { id: 'e2', from: 'n2', port: 'body', to: 'n3' }, { id: 'e3', from: 'n2', port: 'done', to: 'n4' }],
    },
  },
  {
    id: 'auto-subtitles', name: 'Subtitles for new videos', category: 'Subtitles',
    description: 'Every video uploaded to a folder gets subtitles from the local Whisper model.',
    graph: chain([
      { type: 'trigger', config: { kind: 'file', folderId: '', fileKind: 'video' } },
      { type: 'ai.subtitles', config: { mediaId: '{{trigger.mediaId}}', saveAs: 'srt' } },
      { type: 'notify', config: { title: 'Subtitles ready: {{trigger.name}}', level: 'success' } },
    ]),
  },
  {
    id: 'organise', name: 'Sort uploads by type', category: 'Media organisation',
    description: 'Moves new uploads in a folder into Images / Videos / Audio folders.',
    graph: {
      nodes: [
        { id: 'n1', type: 'trigger', config: { kind: 'file', folderId: '', fileKind: 'any' }, x: 320, y: 60 },
        { id: 'n2', type: 'condition', label: 'Is it a video?', config: { left: '{{trigger.kind}}', op: '==', right: 'video' }, x: 320, y: 180 },
        { id: 'n3', type: 'media.move', label: 'To Videos', config: { mediaId: '{{trigger.mediaId}}', folderId: '' }, x: 120, y: 320 },
        { id: 'n4', type: 'condition', label: 'Is it an image?', config: { left: '{{trigger.kind}}', op: '==', right: 'image' }, x: 520, y: 320 },
        { id: 'n5', type: 'media.move', label: 'To Images', config: { mediaId: '{{trigger.mediaId}}', folderId: '' }, x: 420, y: 460 },
        { id: 'n6', type: 'media.move', label: 'To Audio', config: { mediaId: '{{trigger.mediaId}}', folderId: '' }, x: 680, y: 460 },
      ],
      edges: [
        { id: 'e1', from: 'n1', port: 'out', to: 'n2' }, { id: 'e2', from: 'n2', port: 'true', to: 'n3' }, { id: 'e3', from: 'n2', port: 'false', to: 'n4' },
        { id: 'e4', from: 'n4', port: 'true', to: 'n5' }, { id: 'e5', from: 'n4', port: 'false', to: 'n6' },
      ],
    },
  },
  {
    id: 'scheduled-publish', name: 'Weekly scheduled post', category: 'Scheduled publishing',
    description: 'Pair with a weekly schedule: writes a fresh caption and queues a post for your approval.',
    graph: chain([
      { type: 'trigger', config: { kind: 'schedule' } },
      { type: 'ai.text', config: { prompt: 'Write one short tip for creators selling digital products. Max 180 characters.', saveAs: 'tip' } },
      { type: 'social.post', config: { caption: '{{tip}}', accountIds: [], mediaIds: [] } },
    ]),
  },
  {
    id: 'device-test', name: 'App smoke test on a phone', category: 'Device testing',
    description: 'Starts a phone, opens an app, waits, takes a screenshot, checks the network and stops the phone.',
    graph: chain([
      { type: 'trigger', config: { kind: 'manual' } },
      { type: 'device', label: 'Start phone', config: { op: 'phone.start', phoneId: '' } },
      { type: 'delay', config: { seconds: 30 } },
      { type: 'device', label: 'Open app', config: { op: 'app.launch', phoneId: '', args: { pkg: 'com.android.settings' } } },
      { type: 'delay', config: { seconds: 5 } },
      { type: 'device', label: 'Screenshot', config: { op: 'screenshot', phoneId: '' } },
      { type: 'device', label: 'Network check', config: { op: 'net.test', phoneId: '', saveAs: 'net' } },
      { type: 'log', config: { message: 'Network: {{net}}' } },
      { type: 'device', label: 'Stop phone', config: { op: 'phone.stop', phoneId: '' } },
    ]),
  },
  {
    id: 'nightly-backup', name: 'Nightly workspace backup', category: 'Backups',
    description: 'Backs up projects, phone profiles, workflows and the media index. Pair with a daily schedule.',
    graph: chain([
      { type: 'trigger', config: { kind: 'schedule' } },
      { type: 'backup', config: { what: 'workspace' } },
      { type: 'notify', config: { title: 'Backup finished', level: 'success' } },
    ]),
  },
  {
    id: 'restart-group', name: 'Restart every phone in a group', category: 'Administration',
    description: 'Restarts each phone in a device group one by one, with a pause between them.',
    graph: {
      nodes: [
        { id: 'n1', type: 'trigger', config: { kind: 'manual' }, x: 320, y: 60 },
        { id: 'n2', type: 'loop', label: 'Each phone', config: { mode: 'phones', groupId: '', as: 'phone' }, x: 320, y: 180 },
        { id: 'n3', type: 'device', label: 'Restart', config: { op: 'phone.restart', phoneId: '{{phone}}' }, x: 600, y: 300 },
        { id: 'n4', type: 'delay', config: { seconds: 20 }, x: 600, y: 420 },
        { id: 'n5', type: 'notify', config: { title: 'Group restarted', level: 'success' }, x: 320, y: 540 },
      ],
      edges: [{ id: 'e1', from: 'n1', port: 'out', to: 'n2' }, { id: 'e2', from: 'n2', port: 'body', to: 'n3' }, { id: 'e3', from: 'n3', port: 'out', to: 'n4' }, { id: 'e4', from: 'n2', port: 'done', to: 'n5' }],
    },
  },
]
