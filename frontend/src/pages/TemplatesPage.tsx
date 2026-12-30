import { useEffect, useState } from 'react'
import { errorText, sharingAvailable } from '../api/shared'
import { STEP_LABEL, type Step } from '../api/glossary'
import {
  nextTemplateStep, templatesApi,
  type Template, type TemplateBody, type TemplateDesk, type TemplateDeskEntry, type TemplatesMe, type TrackRow,
} from '../api/templates'
import { btn, Decide, groupName, HandOver } from '../components/Approval'
import { usePorthContext } from '../context/PorthContext'
import { PERMISSIONS } from '../constants'

// Invoice templates (Porth repositories, root-per-tenant; PORTH-780). A template is owned by
// a group: its writer's default group for templates, which is the whole tenant unless an
// admin set another (PORTH-789). "Yours" is what your groups own. This page's buttons follow
// the role's permissions, and Porth's check decides on the object, so a button the check
// would refuse still answers with the reason. A template is proposed to the whole tenant,
// the whole organisation, then everyone, and waits at each for that step's approver group
// (PORTH-790); readers there may take up a copy when allowed.

// What EMS says a template's condition bits mean; every copy taken keeps them.
const CONDITIONS = ['attribution', 'share-alike', 'no-derivatives', 'non-commercial'] as const
const EMPTY: TemplateBody = { name: '', header: '', footer: '', payment_terms: '', accent_colour: '#1f4e79' }
const NO_DESK: TemplateDesk = { desks: [], waiting: [] }

const CONTENT: [keyof TemplateBody, string][] = [
  ['name', 'Name'], ['header', 'Header'], ['footer', 'Footer'],
  ['payment_terms', 'Payment terms'], ['accent_colour', 'Accent'],
]

/** Where a template stands, in words. */
function standing(t: Template): string {
  const s = t.status
  const read = s.widest ? `Read by ${STEP_LABEL[s.widest]}` : `Private to ${groupName(t.owner_group)}`
  return s.waiting.length ? `${read}; waiting for approval for ${STEP_LABEL[s.waiting[0]]}` : read
}

/** A template's content; beside it, for a held edit, what would change. */
function Content({ now, after }: { now: TemplateBody; after?: TemplateBody }) {
  return (
    <dl className="mt-1 grid grid-cols-[7rem_1fr] gap-x-3 gap-y-0.5 text-xs text-gray-700">
      {CONTENT.filter(([k]) => (after ? after[k] !== now[k] : now[k])).map(([k, label]) => (
        <div key={k} className="contents">
          <dt className="text-gray-500">{label}</dt>
          <dd className="whitespace-pre-wrap">
            {after ? <><span className="text-gray-400 line-through">{now[k] || '(empty)'}</span>{' '}
              <span className="text-indigo-800">{after[k] || '(empty)'}</span></> : now[k]}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export default function TemplatesPage() {
  const { currentUser } = usePorthContext()
  const perms = currentUser?.permissions ?? []
  const canRead = perms.includes(PERMISSIONS.TEMPLATES_READ)
  const canWrite = perms.includes(PERMISSIONS.TEMPLATES_WRITE)
  const canShare = perms.includes(PERMISSIONS.TEMPLATES_SHARE)
  const canAdopt = perms.includes(PERMISSIONS.TEMPLATES_ADOPT)

  const [mine, setMine] = useState<Template[]>([])
  const [me, setMe] = useState<TemplatesMe | null>(null)
  const [shared, setShared] = useState<Template[]>([])
  const [desk, setDesk] = useState<TemplateDesk>(NO_DESK)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [form, setForm] = useState(EMPTY)
  const [editing, setEditing] = useState<string | null>(null)
  const [preview, setPreview] = useState<Template | null>(null)
  const [track, setTrack] = useState<{ id: string; rows: TrackRow[] } | null>(null)

  function fail(err: unknown) { setError(errorText(err)) }

  function load() {
    setError(null)
    if (canRead) {
      templatesApi.mine().then(setMine).catch(fail)
      templatesApi.me().then(setMe).catch(fail)
    }
    if (sharingAvailable()) {
      templatesApi.shared().then(setShared).catch(fail)
      templatesApi.desk().then(setDesk).catch(fail)
    }
  }

  useEffect(() => { if (currentUser) load() }, [currentUser])

  function act(p: Promise<unknown>) {
    setNotice(null)
    p.then(load).catch(fail)
  }

  function save(e: React.FormEvent) {
    e.preventDefault()
    setNotice(null)
    const saving = editing
      ? templatesApi.edit(editing, form).then(r => {
        if ('held' in r && r.held === true) {
          setNotice(`Your edit is held for the approver group of ${STEP_LABEL[(r as { step: Step }).step]}. Everybody keeps the current version until it is accepted.`)
        }
      })
      : templatesApi.create(form)
    saving.then(() => { setForm(EMPTY); setEditing(null); load() }).catch(fail)
  }

  function showTrack(id: string) {
    templatesApi.track(id).then(rows => setTrack({ id, rows })).catch(fail)
  }

  function openShared(id: string) {
    templatesApi.open(id).then(setPreview).catch(fail)
  }

  function toggleCondition(t: Template, c: string, on: boolean) {
    act(templatesApi.setConditions(t.object_id, on ? [...t.conditions, c] : t.conditions.filter(x => x !== c)))
  }

  /** The steps where one of your approver groups may take this template back out. */
  const takeOutSteps = (t: Template): Step[] => desk.desks
    .filter(d => t.status.shared.includes(d.tributary))
    .filter(d => d.scope === (d.tributary === 'tenant' ? t.owner_tenant_id
      : d.tributary === 'organisation' ? t.owner_organization_id : '*'))
    .map(d => d.tributary)

  function ownerActions(t: Template) {
    const s = t.status
    const next = nextTemplateStep(t)
    return (
      <>
        {canWrite && <button className={btn} onClick={() => { setEditing(t.object_id); setForm({ name: t.name, header: t.header, footer: t.footer, payment_terms: t.payment_terms, accent_colour: t.accent_colour }) }}>
          {s.edits_decided_at ? 'Edit (held for approval)' : 'Edit'}</button>}
        {canShare && next && <button className={btn} onClick={() => act(templatesApi.propose(t.object_id, next))}>Propose to {STEP_LABEL[next]}</button>}
        {canShare && s.waiting.length > 0 && <button className={btn} onClick={() => act(templatesApi.unshare(t.object_id, s.waiting[0]))}>Withdraw proposal</button>}
        {canShare && s.widest && <button className={btn} onClick={() => act(templatesApi.unshare(t.object_id, s.widest!))}>Stop sharing with {STEP_LABEL[s.widest]}</button>}
        {canShare && <button className={btn} onClick={() => showTrack(t.object_id)}>History</button>}
        {canShare && <button className={btn} onClick={() => act(templatesApi.recall(t.object_id))}>Recall copies</button>}
        {canWrite && <button className={btn} onClick={() => act(templatesApi.remove(t.object_id))}>Delete</button>}
      </>
    )
  }

  function deskEntry(e: TemplateDeskEntry) {
    const t = e.template
    const edit = e.suggestion
    return (
      <li key={`${e.kind}-${t.object_id}-${edit?.id ?? e.step}`} className="py-3">
        <p>
          <span className="font-medium">{t.name}</span>{' '}
          <span className="text-xs text-gray-500">
            {edit
              ? `change by ${edit.by_user} (${edit.by_tenant}) · read by ${STEP_LABEL[e.step]}`
              : `from ${t.owner_tenant_id} · proposed to ${STEP_LABEL[e.step]}`}
          </span>
        </p>
        <Content now={t} after={edit} />
        <button className={`${btn} mt-2`} onClick={() => openShared(t.object_id)}>View</button>
        <Decide yes={edit ? 'Accept' : 'Approve'} no="Send back"
          onYes={() => act(edit ? templatesApi.accept(t.object_id, edit.id) : templatesApi.approve(t.object_id, e.step))}
          onNo={reason => act(edit ? templatesApi.reject(t.object_id, edit.id, reason) : templatesApi.decline(t.object_id, e.step, reason))} />
      </li>
    )
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Invoice templates</h1>
        <p className="mt-1 text-sm text-gray-500">
          Your groups' templates, and the ones shared with you. Propose one to your whole tenant first,
          then to your organisation, then to everyone; each waits for that step's approver group. Tick
          "Copies" to let readers take up a copy of their own.
        </p>
      </div>

      {error && <div className="rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {notice && <div className="rounded-md bg-indigo-50 p-3 text-sm text-indigo-800">{notice}</div>}

      {desk.desks.length > 0 && (
        <section className="rounded-lg border border-amber-200 bg-amber-50 p-4">
          <h2 className="font-medium">For your approver groups to decide</h2>
          <p className="text-xs text-gray-600">
            You approve {desk.desks.map(d => `${STEP_LABEL[d.tributary]}, as ${groupName(d.group)}`).join('; ')}.
            What you created, proposed or edited is left to somebody else.
          </p>
          <ul className="mt-2 divide-y divide-amber-100 text-sm">
            {desk.waiting.map(deskEntry)}
            {desk.waiting.length === 0 && <li className="py-2 text-gray-500">Nothing is waiting for you.</li>}
          </ul>
        </section>
      )}

      {canWrite && (
        <form onSubmit={save} className="grid grid-cols-2 gap-3 rounded-lg border border-gray-200 bg-white p-4">
          <input required placeholder="Name" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} className="rounded-md border-gray-300 text-sm" />
          <input placeholder="Payment terms (e.g. 30 days)" value={form.payment_terms} onChange={e => setForm({ ...form, payment_terms: e.target.value })} className="rounded-md border-gray-300 text-sm" />
          <textarea placeholder="Header" value={form.header} onChange={e => setForm({ ...form, header: e.target.value })} className="rounded-md border-gray-300 text-sm" />
          <textarea placeholder="Footer" value={form.footer} onChange={e => setForm({ ...form, footer: e.target.value })} className="rounded-md border-gray-300 text-sm" />
          <label className="flex items-center gap-2 text-sm text-gray-600">Accent
            <input type="color" value={form.accent_colour} onChange={e => setForm({ ...form, accent_colour: e.target.value })} />
          </label>
          <div className="flex items-center justify-end gap-2">
            {!editing && me && <span className="mr-auto text-xs text-gray-500">New templates go to {groupName(me.default_group)}.</span>}
            {editing && <button type="button" className={btn} onClick={() => { setEditing(null); setForm(EMPTY) }}>Cancel</button>}
            <button type="submit" className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white">{editing ? 'Save' : 'Add template'}</button>
          </div>
        </form>
      )}

      {canRead && <section>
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
                <td className="space-y-1 py-2 pr-3">
                  <p>{standing(t)}</p>
                  {t.status.widest && <p className="text-xs text-gray-500">Owned by {groupName(t.owner_group)}</p>}
                  {t.status.sent_back && <p className="text-xs text-amber-800">Sent back from {STEP_LABEL[t.status.sent_back.step]}: “{t.status.sent_back.reason}”</p>}
                  {t.status.taken_out && <p className="text-xs text-amber-800">Taken out of {STEP_LABEL[t.status.taken_out.step]}: “{t.status.taken_out.reason}”</p>}
                  {(t.held?.length ?? 0) > 0 && <p className="text-xs text-gray-500">{t.held!.length === 1 ? 'One edit is' : `${t.held!.length} edits are`} waiting for approval</p>}
                  {t.returned?.filter(r => r.by_user === currentUser?.porthUser.id).slice(-1).map(r => (
                    <p key={r.id} className="text-xs text-amber-800">Your last edit was sent back: “{r.reason}”</p>
                  ))}
                </td>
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
                    onChange={e => act(templatesApi.allowCopies(t.object_id, e.target.checked))} />
                </td>
                <td className="space-x-1 whitespace-nowrap text-right">
                  {ownerActions(t)}
                  {canShare && (
                    <div className="flex justify-end">
                      <HandOver owner={t.owner_group} groups={me?.owner_groups ?? []}
                        onHandOver={g => act(templatesApi.changeOwner(t.object_id, g))} />
                    </div>
                  )}
                </td>
              </tr>
            ))}
            {mine.length === 0 && <tr><td colSpan={5} className="py-4 text-gray-400">No templates yet.</td></tr>}
          </tbody>
        </table>
      </section>}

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
            <li key={t.object_id} className="flex items-start justify-between py-2">
              <span><span className="mr-2 inline-block h-3 w-3 rounded-full" style={{ background: t.accent_colour }} />{t.name} <span className="text-xs text-gray-400">from {t.owner_tenant_id}</span></span>
              <span className="space-x-1">
                <button className={btn} onClick={() => openShared(t.object_id)}>View</button>
                {canAdopt && <button className={btn} disabled={!t.take_up_allowed} title={t.take_up_allowed ? '' : 'The owner has not allowed copies'}
                  onClick={() => act(templatesApi.copy(t.object_id))}>Copy to mine</button>}
                {takeOutSteps(t).map(step => (
                  <Decide key={step} yes="" no={`Take out of ${STEP_LABEL[step]}`} onYes={() => undefined}
                    onNo={reason => act(templatesApi.takeOut(t.object_id, step, reason))} />
                ))}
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
