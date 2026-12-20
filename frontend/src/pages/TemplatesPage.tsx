import { useEffect, useState } from 'react'
import { sampleApiClient } from '../api/sampleApp'
import { errorText, sharingApiClient, sharingAvailable } from '../api/shared'
import { usePorthContext } from '../context/PorthContext'
import { PERMISSIONS } from '../constants'

// Invoice templates (Porth repositories, root-per-tenant; PORTH-780). A template is
// owned by the whole tenant, so every user of the tenant owns it; this page's
// buttons follow the role's permissions, and Porth's check decides on the object, so
// a button the check would refuse still answers with the reason. Shared with the
// whole organisation, then everyone; readers there may take up a copy when allowed.

interface Template {
  object_id: string
  name: string
  header: string
  footer: string
  payment_terms: string
  accent_colour: string
  owner_tenant_id: string
  source?: string
  owner_group: string
  shared: string[]
  waiting: string[]
  conditions: string[]
  take_up_allowed: boolean
  logo_url?: string | null
}

interface TrackRow { act: string; actor_tenant_id: string; actor_user_id: string; at: string; tributary?: string }

// What EMS says a template's condition bits mean; every copy taken keeps them.
const CONDITIONS = ['attribution', 'share-alike', 'no-derivatives', 'non-commercial'] as const
const STEPS = ['organisation', 'everyone'] as const
const EMPTY = { name: '', header: '', footer: '', payment_terms: '', accent_colour: '#1f4e79' }

const btn = 'rounded-md px-2.5 py-1 text-xs font-medium ring-1 ring-inset ring-gray-300 hover:bg-gray-50 disabled:opacity-40'

export default function TemplatesPage() {
  const { currentUser } = usePorthContext()
  const perms = currentUser?.permissions ?? []
  const canWrite = perms.includes(PERMISSIONS.TEMPLATES_WRITE)
  const canShare = perms.includes(PERMISSIONS.TEMPLATES_SHARE)
  const canAdopt = perms.includes(PERMISSIONS.TEMPLATES_ADOPT)

  const [mine, setMine] = useState<Template[]>([])
  const [shared, setShared] = useState<Template[]>([])
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState(EMPTY)
  const [editing, setEditing] = useState<string | null>(null)
  const [preview, setPreview] = useState<Template | null>(null)
  const [track, setTrack] = useState<{ id: string; rows: TrackRow[] } | null>(null)

  function fail(err: unknown) { setError(errorText(err)) }

  function load() {
    setError(null)
    sampleApiClient.get<Template[]>('/sample/templates').then(r => setMine(r.data)).catch(fail)
    if (sharingAvailable()) {
      sharingApiClient.get<Template[]>('/shared/templates').then(r => setShared(r.data)).catch(fail)
    }
  }

  useEffect(() => { if (currentUser) load() }, [currentUser])

  function act(p: Promise<unknown>) { p.then(load).catch(fail) }

  function save(e: React.FormEvent) {
    e.preventDefault()
    const req = editing
      ? sampleApiClient.put(`/sample/templates/${editing}`, form)
      : sampleApiClient.post('/sample/templates', form)
    act(req.then(() => { setForm(EMPTY); setEditing(null) }))
  }

  function showTrack(id: string) {
    sampleApiClient.get<TrackRow[]>(`/sample/templates/${id}/track`)
      .then(r => setTrack({ id, rows: r.data })).catch(fail)
  }

  function openShared(id: string) {
    sharingApiClient.get<Template>(`/shared/templates/${id}`).then(r => setPreview(r.data)).catch(fail)
  }

  const where = (t: Template) =>
    [...t.shared.map(s => `shared: ${s}`), ...t.waiting.map(s => `waiting: ${s}`)].join(', ') || 'your tenant only'

  function toggleCondition(t: Template, c: string, on: boolean) {
    const conditions = on ? [...t.conditions, c] : t.conditions.filter(x => x !== c)
    act(sampleApiClient.put(`/sample/templates/${t.object_id}/conditions`, { conditions }))
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Invoice templates</h1>
        <p className="mt-1 text-sm text-gray-500">
          Your tenant's templates, and the ones other tenants share with you. Share one with your
          organisation first, then with everyone; tick "Copies" to let readers take up a copy of their own.
        </p>
      </div>

      {error && <div className="rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</div>}

      {canWrite && (
        <form onSubmit={save} className="grid grid-cols-2 gap-3 rounded-lg border border-gray-200 bg-white p-4">
          <input required placeholder="Name" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} className="rounded-md border-gray-300 text-sm" />
          <input placeholder="Payment terms (e.g. 30 days)" value={form.payment_terms} onChange={e => setForm({ ...form, payment_terms: e.target.value })} className="rounded-md border-gray-300 text-sm" />
          <textarea placeholder="Header" value={form.header} onChange={e => setForm({ ...form, header: e.target.value })} className="rounded-md border-gray-300 text-sm" />
          <textarea placeholder="Footer" value={form.footer} onChange={e => setForm({ ...form, footer: e.target.value })} className="rounded-md border-gray-300 text-sm" />
          <label className="flex items-center gap-2 text-sm text-gray-600">Accent
            <input type="color" value={form.accent_colour} onChange={e => setForm({ ...form, accent_colour: e.target.value })} />
          </label>
          <div className="flex justify-end gap-2">
            {editing && <button type="button" className={btn} onClick={() => { setEditing(null); setForm(EMPTY) }}>Cancel</button>}
            <button type="submit" className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white">{editing ? 'Save' : 'Add template'}</button>
          </div>
        </form>
      )}

      <section>
        <h2 className="text-lg font-medium text-gray-900">Yours</h2>
        <table className="mt-2 min-w-full divide-y divide-gray-200 text-sm">
          <thead><tr className="text-left text-gray-500"><th className="py-2">Name</th><th>Where</th><th>Conditions</th><th>Copies</th><th /></tr></thead>
          <tbody className="divide-y divide-gray-100">
            {mine.map(t => (
              <tr key={t.object_id}>
                <td className="py-2">
                  <span className="mr-2 inline-block h-3 w-3 rounded-full" style={{ background: t.accent_colour }} />
                  {t.name}{t.source && <span className="ml-2 text-xs text-gray-400">(a copy)</span>}
                </td>
                <td>{where(t)}</td>
                <td className="space-y-0.5 text-xs">
                  {CONDITIONS.map(c => (
                    <label key={c} className="flex items-center gap-1">
                      <input type="checkbox" disabled={!canWrite} checked={t.conditions.includes(c)}
                        onChange={e => toggleCondition(t, c, e.target.checked)} />{c}
                    </label>
                  ))}
                </td>
                <td>
                  <input type="checkbox" disabled={!canShare || !!t.source} checked={t.take_up_allowed}
                    onChange={e => act(sampleApiClient.put(`/sample/templates/${t.object_id}/take-up`, { allowed: e.target.checked }))} />
                </td>
                <td className="space-x-1 whitespace-nowrap text-right">
                  {canWrite && <button className={btn} onClick={() => { setEditing(t.object_id); setForm({ name: t.name, header: t.header, footer: t.footer, payment_terms: t.payment_terms, accent_colour: t.accent_colour }) }}>Edit</button>}
                  {canShare && STEPS.map(step => t.shared.includes(step)
                    ? <button key={step} className={btn} onClick={() => act(sampleApiClient.post(`/sample/templates/${t.object_id}/unshare`, { group: step }))}>Stop sharing ({step})</button>
                    : <button key={step} className={btn} disabled={!!t.source} title={t.source ? 'A copy cannot be shared on' : ''}
                        onClick={() => act(sampleApiClient.post(`/sample/templates/${t.object_id}/share`, { group: step }))}>Share: {step}</button>)}
                  {canShare && <button className={btn} onClick={() => showTrack(t.object_id)}>History</button>}
                  {canShare && <button className={btn} onClick={() => act(sampleApiClient.post(`/sample/templates/${t.object_id}/recall`))}>Recall copies</button>}
                  {canWrite && <button className={btn} onClick={() => act(sampleApiClient.delete(`/sample/templates/${t.object_id}`))}>Delete</button>}
                </td>
              </tr>
            ))}
            {mine.length === 0 && <tr><td colSpan={5} className="py-4 text-gray-400">No templates yet.</td></tr>}
          </tbody>
        </table>
      </section>

      {track && (
        <section className="rounded-lg border border-gray-200 bg-gray-50 p-4">
          <div className="flex justify-between"><h3 className="font-medium">History</h3><button className={btn} onClick={() => setTrack(null)}>Close</button></div>
          <ul className="mt-2 space-y-1 text-xs text-gray-700">
            {track.rows.map((r, i) => <li key={i}>{r.at.slice(0, 19).replace('T', ' ')} — {r.act}{r.tributary ? ` (${r.tributary})` : ''} by {r.actor_tenant_id}/{r.actor_user_id}</li>)}
          </ul>
        </section>
      )}

      <section>
        <h2 className="text-lg font-medium text-gray-900">Shared with you</h2>
        {!sharingAvailable() && <p className="text-sm text-gray-400">Sharing needs the tenant API hosts; this environment has none.</p>}
        <ul className="mt-2 divide-y divide-gray-100 text-sm">
          {shared.map(t => (
            <li key={t.object_id} className="flex items-center justify-between py-2">
              <span><span className="mr-2 inline-block h-3 w-3 rounded-full" style={{ background: t.accent_colour }} />{t.name} <span className="text-xs text-gray-400">from {t.owner_tenant_id}</span></span>
              <span className="space-x-1">
                <button className={btn} onClick={() => openShared(t.object_id)}>View</button>
                {canAdopt && <button className={btn} disabled={!t.take_up_allowed} title={t.take_up_allowed ? '' : 'The owner has not allowed copies'}
                  onClick={() => act(sharingApiClient.post(`/shared/templates/${t.object_id}/take-up`))}>Copy to mine</button>}
              </span>
            </li>
          ))}
          {sharingAvailable() && shared.length === 0 && <li className="py-4 text-gray-400">Nothing is shared with you.</li>}
        </ul>
      </section>

      {preview && (
        <section className="rounded-lg border-2 bg-white p-6" style={{ borderColor: preview.accent_colour }}>
          <div className="flex justify-between">
            {preview.logo_url ? <img src={preview.logo_url} alt="" className="h-10" /> : <span />}
            <button className={btn} onClick={() => setPreview(null)}>Close</button>
          </div>
          <pre className="mt-4 whitespace-pre-wrap text-sm">{preview.header}</pre>
          <div className="my-6 border-y border-dashed py-6 text-center text-xs text-gray-400">invoice lines</div>
          <p className="text-sm">Payment terms: {preview.payment_terms}</p>
          <pre className="mt-4 whitespace-pre-wrap text-xs text-gray-500">{preview.footer}</pre>
        </section>
      )}
    </div>
  )
}
