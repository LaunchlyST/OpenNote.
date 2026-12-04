import { useEffect, useState } from 'react'
import { Copy, Pencil, Plus, Trash2 } from 'lucide-react'
import { link, useItems } from './api'
import type { Item } from './api'
import { confirmAction, liveOf, useCreator } from './screens'
import type { PhoneData } from './screens'

const KEY = 'desknoty.creator.project'

export function useProjectId() {
  return useState<string | null>(() => localStorage.getItem(KEY))
}

/**
 * Project switcher. Projects are unlimited. Switching projects pauses the
 * running phones of the project you leave (Android Emulator phones save a
 * Quick Boot snapshot as they stop) and resumes the phones that were paused in
 * the project you open, so each phone comes back exactly where it was.
 */
export function ProjectBar({ projectId, setProjectId }: { projectId: string | null; setProjectId: (id: string) => void }) {
  const projects = useItems('project')
  const phones = useItems<PhoneData>('phone')
  const { devices, refreshDevices } = useCreator()
  const [note, setNote] = useState<string | null>(null)

  useEffect(() => {
    if (projects.items === null) return
    if (projects.items.length === 0) { void projects.create('My first project').then((r) => choose(r[0].id)); return }
    if (!projectId || !projects.items.some((p) => p.id === projectId)) choose(projects.items[0].id)
  }, [projects.items]) // eslint-disable-line react-hooks/exhaustive-deps

  function choose(id: string) { localStorage.setItem(KEY, id); setProjectId(id) }

  async function switchTo(id: string) {
    if (id === projectId) return
    const list = phones.items ?? []
    const leaving = list.filter((p) => p.projectId === projectId)
    const opening = list.filter((p) => p.projectId === id)
    let paused = 0, resumed = 0
    setNote('Saving phones…')
    for (const p of leaving) {
      const live = liveOf(p.data, devices)
      if ((live.status !== 'Running' && live.status !== 'Paused') || !live.device || !p.data.computerId) continue
      try {
        if (p.data.frozen) await link.request(p.data.computerId, 'phone.resume', { serial: live.device.serial }) // a frozen phone must run to save its snapshot
        await link.request(p.data.computerId, 'phone.stop', { serial: live.device.serial }); await phones.update(p.id, { data: { ...p.data, state: 'paused', frozen: false }, log: 'pause' }); paused++
      } catch { /* keeps running */ }
    }
    choose(id)
    for (const p of opening) {
      if (p.data.state !== 'paused' || !p.data.computerId || !p.data.avd) continue
      try { await link.request(p.data.computerId, 'phone.start', { avd: p.data.avd }); await phones.update(p.id, { data: { ...p.data, state: 'running' }, log: 'resume' }); resumed++ } catch { /* stays paused */ }
    }
    setNote(paused || resumed ? `Paused ${paused}, resumed ${resumed} phone(s).` : null)
    void refreshDevices(); setTimeout(() => setNote(null), 5000)
  }

  const current = projects.items?.find((p) => p.id === projectId)
  return (
    <div className="cr-projectbar" data-testid="project-bar">
      <select aria-label="Project" value={projectId ?? ''} onChange={(e) => void switchTo(e.target.value)}>
        {(projects.items ?? []).map((p: Item) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <button className="cr-icon-btn" title="New project" onClick={() => { const n = prompt('Project name'); if (n) void projects.create(n).then((r) => switchTo(r[0].id)) }}><Plus size={13} /></button>
      <button className="cr-icon-btn" title="Rename project" disabled={!current} onClick={() => { const n = current && prompt('Project name', current.name); if (n && current) void projects.update(current.id, { name: n }) }}><Pencil size={13} /></button>
      <button className="cr-icon-btn" title="Duplicate project" disabled={!current} onClick={() => current && void projects.duplicate(current.id).then((p) => { void phones.reload(); void switchTo(p.id) })}><Copy size={13} /></button>
      <button className="cr-icon-btn" title="Delete project" disabled={!current || (projects.items?.length ?? 0) < 2} onClick={() => current && confirmAction(`Move project "${current.name}" to the bin? Its phones and settings stay saved and it can be restored.`) && void projects.remove(current.id).then(() => { const next = projects.items!.find((p) => p.id !== current.id); if (next) void switchTo(next.id) })}><Trash2 size={13} /></button>
      {note && <span className="cr-muted">{note}</span>}
    </div>
  )
}
