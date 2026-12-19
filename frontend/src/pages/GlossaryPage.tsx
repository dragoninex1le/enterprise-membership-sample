import { Fragment, useEffect, useMemo, useState } from 'react'
import { errorText, sharingAvailable } from '../api/shared'
import {
  glossaryApi, nextPoint, POINT_LABEL,
  type Appointment, type DeskEntry, type GlossaryMe, type Point, type Term, type TermBody,
  type TermPermissions,
} from '../api/glossary'
import { usersApi } from '../api/users'
import type { User } from '../api/types'
import { usePorthContext } from '../context/PorthContext'
import { PERMISSIONS } from '../constants'

// The glossary (Porth repositories, shared root, PORTH-722). A small wiki every tenant
// reads. A term is written in its writer's tenant and added through three approval
// points: the tenant, the organisation, every tenant. Each needs an approver appointed
// there; each approval widens who reads it. Once others read a term it changes by
// suggestion, decided by an approver where it reaches furthest.

const btn = 'rounded-md px-2.5 py-1 text-xs font-medium ring-1 ring-inset ring-gray-300 hover:bg-gray-50 disabled:opacity-40'
const primary = 'rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40'
const EMPTY: TermBody = { title: '', body: '', see_also: [] }

// Where a tenant admin appoints approvers, from their own tenant's people (PORTH-758):
// the tenant point, and the organisation point (glossary.appoint.organisation is a
// tenant admin's permission). A platform admin appoints every tenant's approvers.
const OWN_POINTS = ['tenant', 'organisation'] as const
const OWN_TITLE: Record<(typeof OWN_POINTS)[number], string> = {
  tenant: 'Who approves for your tenant',
  organisation: 'Who approves for your organisation',
}
const OWN_EXPLAIN: Record<(typeof OWN_POINTS)[number], string> = {
  tenant: 'They approve terms written here before the whole tenant reads them.',
  organisation: 'They approve terms a tenant\'s approver accepted before every tenant of your organisation reads them. You appoint them from your own tenant; other tenants\' admins appoint from theirs.',
}
const OWN_EMPTY: Record<(typeof OWN_POINTS)[number], string> = {
  tenant: 'Nobody yet: terms written here wait until you appoint someone.',
  organisation: 'Nobody yet: terms stop at the tenant until someone is appointed here.',
}

/** A person's name as the screens show it: display name, else first and last, else email. */
function nameOf(u: User): string {
  return u.display_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email
}

/** Body text with [[Other term]] links that open that term. */
function WikiText({ text, open }: { text: string; open: (title: string) => void }) {
  const parts = text.split(/(\[\[[^\]]+\]\])/g)
  return (
    <p className="whitespace-pre-wrap text-sm leading-6 text-gray-800">
      {parts.map((p, i) => {
        const m = p.match(/^\[\[([^\]]+)\]\]$/)
        return m
          ? <button key={i} className="text-indigo-600 underline" onClick={() => open(m[1])}>{m[1]}</button>
          : <Fragment key={i}>{p}</Fragment>
      })}
    </p>
  )
}

/** Where a term stands, in words. */
function standing(t: Term): string {
  const s = t.status
  if (t.owner_tenant_id === null) return 'Shared glossary (every tenant)'
  if (s.waiting_at.length) return `Waiting for approval for ${POINT_LABEL[s.waiting_at[0]]}`
  if (s.approved_to) return `Read by ${POINT_LABEL[s.approved_to]}`
  if (s.sent_back) return `Sent back from ${POINT_LABEL[s.sent_back.point]}`
  return 'Only you see it'
}

function tag(t: Term): string {
  if (t.owner_tenant_id === null || t.status.approved_to === 'everyone') return 'everyone'
  if (t.status.waiting_at.length) return 'waiting'
  if (t.status.approved_to) return t.status.approved_to
  if (t.status.sent_back) return 'sent back'
  return 'private'
}

/** The three points, with this term's place on the path. */
function Path({ t }: { t: Term }) {
  const points: Point[] = ['tenant', 'organisation', 'everyone']
  return (
    <ol className="mt-2 flex gap-1 text-xs">
      {points.map(p => {
        const done = t.owner_tenant_id === null || t.status.approved.includes(p)
        const waiting = t.status.waiting_at.includes(p)
        const cls = done ? 'bg-green-100 text-green-800' : waiting ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-500'
        return <li key={p} className={`rounded px-2 py-0.5 ${cls}`}>{POINT_LABEL[p]}{done ? ' ✓' : waiting ? ' …' : ''}</li>
      })}
    </ol>
  )
}

/** Old and new text side by side, for a suggested change. */
function Change({ before, after }: { before: TermBody; after: TermBody }) {
  return (
    <div className="mt-2 grid grid-cols-2 gap-3 text-xs">
      <div><p className="font-medium text-gray-500">Now</p>
        <p className="font-medium">{before.title}</p><pre className="whitespace-pre-wrap text-gray-600">{before.body}</pre></div>
      <div><p className="font-medium text-gray-500">Suggested</p>
        <p className={before.title !== after.title ? 'font-medium text-indigo-700' : 'font-medium'}>{after.title}</p>
        <pre className="whitespace-pre-wrap text-indigo-800">{after.body}</pre></div>
    </div>
  )
}

function TermForm({ initial, heading, onSave, onCancel }: {
  initial: TermBody; heading: string; onSave: (b: TermBody) => void; onCancel?: () => void
}) {
  const [form, setForm] = useState(initial)
  useEffect(() => setForm(initial), [initial])
  return (
    <form onSubmit={e => { e.preventDefault(); onSave(form) }} className="space-y-2 rounded-lg border border-gray-200 bg-white p-4">
      <h3 className="font-medium">{heading}</h3>
      <input required placeholder="Title" value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} className="w-full rounded-md border-gray-300 text-sm" />
      <textarea rows={8} placeholder="What it means. Link another term with [[Its title]]." value={form.body} onChange={e => setForm({ ...form, body: e.target.value })} className="w-full rounded-md border-gray-300 text-sm" />
      <input placeholder="See also (comma separated titles)" value={form.see_also.join(', ')} onChange={e => setForm({ ...form, see_also: e.target.value.split(',').map(s => s.trim()).filter(Boolean) })} className="w-full rounded-md border-gray-300 text-sm" />
      <div className="flex justify-end gap-2">
        {onCancel && <button type="button" className={btn} onClick={onCancel}>Cancel</button>}
        <button type="submit" className={primary}>Save</button>
      </div>
    </form>
  )
}

/** Approve, or send back with a reason. */
function Decide({ onApprove, onSendBack }: { onApprove: () => void; onSendBack: (reason: string) => void }) {
  const [reason, setReason] = useState('')
  const [sending, setSending] = useState(false)
  return sending ? (
    <div className="mt-2 space-y-1">
      <textarea rows={2} placeholder="Why it is sent back (the writer reads this)" value={reason} onChange={e => setReason(e.target.value)} className="w-full rounded-md border-gray-300 text-xs" />
      <div className="flex gap-2">
        <button className={btn} disabled={!reason.trim()} onClick={() => onSendBack(reason.trim())}>Send back</button>
        <button className={btn} onClick={() => setSending(false)}>Cancel</button>
      </div>
    </div>
  ) : (
    <div className="mt-2 flex gap-2">
      <button className={btn} onClick={onApprove}>Approve</button>
      <button className={btn} onClick={() => setSending(true)}>Send back…</button>
    </div>
  )
}

const STEP_LABEL: Record<Point, string> = {
  tenant: 'the tenant step',
  organisation: 'the organisation step',
  everyone: 'the every-tenant step',
}

/** Why the check refused, in words. */
function refusal(a: TermPermissions['you']['actions'][number]): string {
  switch (a.reason) {
    case 'permission_denied': return `Refused: ${a.detail}`
    case 'object_role_missing': return 'Refused: none of your roles on this term allows it'
    case 'object_not_reachable': return 'Refused: you hold no role on this term'
    case 'action_disabled_on_object': return 'Refused: switched off on this term'
    default: return `Refused: ${a.reason}`
  }
}

/** What a term carries and what it allows, by object role, and what Porth's check decides
 * for you on each action today. */
function PermissionsPanel({ p, who }: {
  p: TermPermissions; who: (userId: string | undefined, tenantId?: string | null) => string
}) {
  const tenant = p.owner_tenant_id
  const org = p.owner_organization_id
  const readers = () => {
    if (tenant === null || p.approved_at.includes('everyone')) return 'Every tenant'
    if (p.approved_at.includes('organisation')) return `Every tenant in ${org}`
    if (p.approved_at.includes('tenant')) return `Everyone in ${tenant}`
    return 'Nobody yet'
  }
  const holder = (role: string, point: Point | null) => {
    if (role === 'writer') return p.writer_user_id ? who(p.writer_user_id, tenant) : 'Nobody: a shared glossary term'
    if (role === 'audience') return readers()
    if (role === 'owner') return tenant ? `Anyone in ${tenant}` : 'Nobody: no tenant owns it'
    if (!point) return 'People appointed to it'
    const live = p.waiting_at.includes(point) || p.approved_at.includes(point) || (tenant === null && point === 'everyone')
    const limit = tenant === null ? '' : point === 'tenant' ? ` (today: only those in ${tenant})`
      : point === 'organisation' ? ` (today: only those in ${org})` : ''
    return `People appointed at ${STEP_LABEL[point]}${limit}${live ? '' : ', once the term is waiting there'}`
  }
  const on = p.switches.filter(s => s.on).length
  return (
    <section className="mt-4 space-y-4 border-t pt-3 text-xs text-gray-700">
      <div>
        <h4 className="text-sm font-medium text-gray-900">Stored on the term</h4>
        <dl className="mt-1 grid grid-cols-[9rem_1fr] gap-x-3 gap-y-0.5">
          <dt className="text-gray-500">Owner</dt>
          <dd>{tenant ? `${tenant}, in organisation ${org ?? '(none)'}` : 'No tenant: the shared glossary'}</dd>
          <dt className="text-gray-500">Writer</dt>
          <dd>{p.writer_user_id ? who(p.writer_user_id, tenant) : '—'}</dd>
          <dt className="text-gray-500">Access number</dt>
          <dd className="font-mono">{p.access_number}</dd>
          <dt className="text-gray-500">Approved at</dt>
          <dd>{p.approved_at.length ? p.approved_at.map(x => STEP_LABEL[x]).join(', ') : 'nowhere yet'}</dd>
          <dt className="text-gray-500">Waiting at</dt>
          <dd>{p.waiting_at.length ? p.waiting_at.map(x => STEP_LABEL[x]).join(', ') : 'nowhere'}</dd>
        </dl>
        <p className="mt-2 text-gray-500">Actions switched on for this term: {on} of {p.switches.length}</p>
        <ul className="mt-1 flex flex-wrap gap-1">
          {p.switches.map(s => (
            <li key={s.action} title={`bit ${s.bit}`}
              className={`rounded px-1.5 py-0.5 font-mono ${s.on ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-400 line-through'}`}>
              {s.action}
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h4 className="text-sm font-medium text-gray-900">What each role may do on it</h4>
        <table className="mt-1 w-full">
          <thead>
            <tr className="text-left text-gray-500"><th className="py-1 pr-3 font-normal">Role</th><th className="py-1 pr-3 font-normal">Who holds it on this term</th><th className="py-1 font-normal">May</th></tr>
          </thead>
          <tbody>
            {p.roles.map(r => (
              <tr key={r.role} className="border-t border-gray-100 align-top">
                <td className="py-1 pr-3 font-mono">{r.role}</td>
                <td className="py-1 pr-3">{holder(r.role, r.point)}</td>
                <td className="py-1 font-mono">{r.actions.length ? r.actions.join(', ') : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        <h4 className="text-sm font-medium text-gray-900">You</h4>
        <p>Your roles on this term: <span className="font-mono">{p.you.roles.length ? p.you.roles.join(', ') : 'none'}</span></p>
        <table className="mt-1 w-full">
          <tbody>
            {p.you.actions.map(a => (
              <tr key={a.action} className="border-t border-gray-100">
                <td className="py-1 pr-3 font-mono">{a.action}</td>
                <td className={`py-1 ${a.allowed ? 'text-green-700' : 'text-gray-500'}`}>{a.allowed ? 'Allowed' : refusal(a)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 text-gray-500">
          This is Porth's check alone. The order of the steps and the term's stage are checked again when you act:
          a term is not proposed to every tenant before its organisation approves it, and nobody suggests a change
          to it before it is approved somewhere.
        </p>
      </div>
    </section>
  )
}

export default function GlossaryPage() {
  const { currentUser } = usePorthContext()
  const perms = currentUser?.permissions ?? []
  const self = currentUser?.porthUser
  const canWrite = perms.includes(PERMISSIONS.GLOSSARY_WRITE)
  const sharing = sharingAvailable()

  const [reading, setReading] = useState<Term[]>([])
  const [mine, setMine] = useState<Term[]>([])
  const [me, setMe] = useState<GlossaryMe | null>(null)
  const [desk, setDesk] = useState<DeskEntry[]>([])
  const [appointed, setAppointed] = useState<Appointment[]>([])
  // Your own tenant's people: names for the desk and appointments, and the picker.
  const [people, setPeople] = useState<User[]>([])
  const [query, setQuery] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)
  const [mode, setMode] = useState<'read' | 'new' | 'edit' | 'suggest'>('read')
  const [showHistory, setShowHistory] = useState(false)
  // The open term's permissions, by object role (behind the sharing authorizer).
  const [showPerms, setShowPerms] = useState(false)
  const [termPerms, setPerms] = useState<TermPermissions | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picks, setPicks] = useState<Record<string, string>>({})

  const fail = (err: unknown) => setError(errorText(err))

  function load() {
    setError(null)
    glossaryApi.mine().then(setMine).catch(fail)
    if (!sharing) return
    glossaryApi.read().then(setReading).catch(fail)
    glossaryApi.me().then(m => {
      setMe(m)
      if (m.approves.length) glossaryApi.desk().then(setDesk).catch(fail)
      else setDesk([])
      if (m.appoints.length) glossaryApi.appointments().then(setAppointed).catch(fail)
    }).catch(fail)
  }

  useEffect(() => { if (currentUser) load() }, [currentUser])
  useEffect(() => {
    if (!self) return
    usersApi.listByTenant(self.organization_id, self.tenant_id)
      .then(us => setPeople(us.filter(u => u.status === 'active').sort((a, b) => nameOf(a).localeCompare(nameOf(b)))))
      .catch(() => setPeople([]))
  }, [self?.tenant_id])

  /** A person by id: their name if they are in your tenant, else the id. */
  const who = (userId: string | undefined, tenantId?: string | null) => {
    const u = (!tenantId || tenantId === self?.tenant_id) ? people.find(p => p.id === userId) : undefined
    return u ? nameOf(u) : `${userId ?? 'someone'}${tenantId && tenantId !== self?.tenant_id ? ` (${tenantId})` : ''}`
  }

  // Every term this person can open: what has reached them, and what they wrote.
  const all = useMemo(() => {
    const byId = new Map<string, Term>()
    for (const t of reading) byId.set(t.object_id, t)
    for (const t of mine) byId.set(t.object_id, { ...byId.get(t.object_id), ...t })
    return [...byId.values()].sort((a, b) => a.title.localeCompare(b.title))
  }, [reading, mine])
  const visible = all.filter(t => !query || `${t.title} ${t.body}`.toLowerCase().includes(query.toLowerCase()))
  const open = all.find(t => t.object_id === openId) ?? null
  const isMine = (t: Term) => mine.some(m => m.object_id === t.object_id)

  // Read again whenever the term, or anything loaded after an action, changes.
  useEffect(() => {
    setPerms(null)
    if (!showPerms || !openId || !sharing) return
    glossaryApi.permissions(openId).then(setPerms).catch(fail)
  }, [showPerms, openId, reading, mine])

  function openTitle(title: string) {
    const found = all.find(t => t.title.toLowerCase() === title.toLowerCase())
    if (found) { setOpenId(found.object_id); setMode('read'); setShowHistory(false) } else { setError(`No term called “${title}” yet.`) }
  }

  function act(p: Promise<unknown>, after?: () => void) {
    setError(null)
    p.then(() => { after?.(); load() }).catch(fail)
  }

  /** What this person may do with the open term. */
  function actions(t: Term) {
    const out: JSX.Element[] = []
    const s = t.status
    const written = isMine(t)
    const reached = s.approved.length > 0 || t.owner_tenant_id === null
    if (written && !reached && canWrite) {
      out.push(<button key="edit" className={btn} onClick={() => setMode('edit')}>Edit</button>)
      out.push(<button key="del" className={btn} onClick={() => act(glossaryApi.remove(t.object_id), () => setOpenId(null))}>Delete</button>)
    }
    const next = nextPoint(s.approved_to)
    if (written && next && !s.waiting_at.length && t.owner_tenant_id !== null) {
      out.push(<button key="propose" className={btn} onClick={() => act(glossaryApi.proposeMine(t.object_id, next))}>
        Propose for {POINT_LABEL[next]}</button>)
    }
    if (written && s.waiting_at.length) {
      out.push(<button key="withdraw" className={btn} onClick={() => act(glossaryApi.withdraw(t.object_id, s.waiting_at[0]))}>Withdraw</button>)
    }
    // An approver of the point the term has reached offers it on to the next.
    if (!written && next && s.approved_to && me?.approves.includes(s.approved_to) && !s.waiting_at.length) {
      out.push(<button key="onward" className={btn} onClick={() => act(glossaryApi.propose(t.object_id, next))}>Propose for {POINT_LABEL[next]}</button>)
    }
    if (reached && sharing && reading.some(r => r.object_id === t.object_id)) {
      out.push(<button key="suggest" className={btn} onClick={() => setMode('suggest')}>Suggest a change</button>)
    }
    if (t.owner_tenant_id === null && me?.approves.includes('everyone')) {
      out.push(<button key="rm" className={btn} onClick={() => act(glossaryApi.removeRootTerm(t.object_id), () => setOpenId(null))}>Delete</button>)
    }
    out.push(<button key="hist" className={btn} onClick={() => setShowHistory(!showHistory)}>History ({t.history?.length ?? 0})</button>)
    if (sharing) {
      out.push(<button key="perms" className={btn} onClick={() => setShowPerms(!showPerms)}>Permissions</button>)
    }
    return out
  }

  const ownPoints = OWN_POINTS.filter(p => me?.appoints.includes(p) && !me.platform_operator)
  // The service already keeps these to your tenant and your organisation.
  const appointedAt = (point: Point) =>
    appointed.filter(a => a.point === point && (point !== 'tenant' || a.tenant_id === self?.tenant_id))

  return (
    <div className="grid grid-cols-[18rem_1fr] gap-8">
      <aside className="space-y-3">
        <h1 className="text-2xl font-semibold text-gray-900">Glossary</h1>
        <input placeholder="Search terms" value={query} onChange={e => setQuery(e.target.value)} className="w-full rounded-md border-gray-300 text-sm" />
        <ul className="divide-y divide-gray-100 text-sm">
          {visible.map(t => (
            <li key={t.object_id}>
              <button className="flex w-full items-center justify-between py-1.5 text-left hover:text-indigo-600" onClick={() => { setOpenId(t.object_id); setMode('read'); setShowHistory(false) }}>
                <span>{t.title}</span>
                <span className="text-xs text-gray-400">{tag(t)}</span>
              </button>
            </li>
          ))}
          {visible.length === 0 && <li className="py-3 text-gray-400">No terms.</li>}
        </ul>
        {canWrite && <button className={btn} onClick={() => { setOpenId(null); setMode('new') }}>New term</button>}
      </aside>

      <main className="space-y-6">
        {error && <div className="rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</div>}
        {!sharing && <p className="text-sm text-gray-400">The shared glossary needs the tenant API hosts; this environment shows your own terms only.</p>}

        {mode === 'new' && (
          <TermForm initial={EMPTY} heading="New term (only you and your tenant's approvers see it until it is approved)"
            onSave={b => act(glossaryApi.write(b).then(t => { setOpenId(t.object_id); setShowPerms(true) }), () => setMode('read'))}
            onCancel={() => setMode('read')} />
        )}

        {open && mode === 'edit' && (
          <TermForm initial={{ title: open.title, body: open.body, see_also: open.see_also ?? [] }} heading={`Edit “${open.title}”`}
            onSave={b => act(glossaryApi.edit(open.object_id, b), () => setMode('read'))} onCancel={() => setMode('read')} />
        )}

        {open && mode === 'suggest' && (
          <TermForm initial={{ title: open.title, body: open.body, see_also: open.see_also ?? [] }}
            heading={`Suggest a change to “${open.title}” (everyone keeps reading the current text until an approver accepts it)`}
            onSave={b => act(glossaryApi.suggest(open.object_id, b), () => setMode('read'))} onCancel={() => setMode('read')} />
        )}

        {open && mode === 'read' && (
          <article className="rounded-lg border border-gray-200 bg-white p-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-xl font-semibold">{open.title}</h2>
                <p className="text-xs text-gray-400">
                  {standing(open)}
                  {open.owner_tenant_id && open.owner_tenant_id !== self?.tenant_id && ` · written in ${open.owner_tenant_id}`}
                  {open.contributed_by_tenant && ` · contributed by ${open.contributed_by_tenant}`}
                </p>
                <Path t={open} />
              </div>
              <div className="flex flex-wrap justify-end gap-1">{actions(open)}</div>
            </div>
            {open.status.sent_back && isMine(open) && (
              <div className="mt-3 rounded-md bg-amber-50 p-3 text-sm text-amber-900">
                Sent back from {POINT_LABEL[open.status.sent_back.point]} by {who(open.status.sent_back.by_user, open.status.sent_back.by_tenant)}:
                <span className="italic"> “{open.status.sent_back.reason}”</span>
              </div>
            )}
            <div className="mt-4"><WikiText text={open.body} open={openTitle} /></div>
            {open.see_also?.length > 0 && (
              <p className="mt-4 text-sm text-gray-500">See also: {open.see_also.map((s, i) => <Fragment key={s}>{i > 0 && ', '}<button className="text-indigo-600 underline" onClick={() => openTitle(s)}>{s}</button></Fragment>)}</p>
            )}
            {(open.my_suggestions?.length ?? 0) > 0 && (
              <p className="mt-4 text-xs text-gray-500">Your suggested change is waiting for an approver.</p>
            )}
            {open.my_returned?.map(r => (
              <div key={r.id} className="mt-3 rounded-md bg-amber-50 p-3 text-xs text-amber-900">
                Your suggested change was sent back by {who(r.declined_by, r.declined_by_tenant)}: <span className="italic">“{r.reason}”</span>
              </div>
            ))}
            {showHistory && (
              <ol className="mt-4 space-y-2 border-t pt-3 text-xs text-gray-600">
                {[...(open.history ?? [])].reverse().map((h, i) => (
                  <li key={i}><span className="font-medium">{h.at?.slice(0, 19).replace('T', ' ')}</span> {h.edited_by && `by ${who(h.edited_by)}`}<pre className="mt-1 whitespace-pre-wrap text-gray-500">{h.body}</pre></li>
                ))}
              </ol>
            )}
            {showPerms && sharing && (termPerms && termPerms.object_id === open.object_id
              ? <PermissionsPanel p={termPerms} who={who} />
              : <p className="mt-4 border-t pt-3 text-xs text-gray-400">Reading the term's permissions…</p>)}
          </article>
        )}
        {!open && mode === 'read' && <p className="text-sm text-gray-400">Pick a term.</p>}

        {me && me.approves.length > 0 && (
          <section className="rounded-lg border border-amber-200 bg-amber-50 p-4">
            <h3 className="font-medium">For you to approve</h3>
            <p className="text-xs text-gray-600">You approve for {me.approves.map(p => POINT_LABEL[p]).join(', ')}.</p>
            <ul className="mt-2 divide-y divide-amber-100 text-sm">
              {desk.map(e => (
                <li key={`${e.kind}-${e.term.object_id}-${e.suggestion?.id ?? e.point}`} className="py-3">
                  <p>
                    <span className="font-medium">{e.term.title}</span>{' '}
                    <span className="text-xs text-gray-500">
                      {e.kind === 'proposal'
                        ? `proposed for ${POINT_LABEL[e.point]} · written by ${who(e.term.writer_user_id, e.term.owner_tenant_id)} in ${e.term.owner_tenant_id}`
                        : `change suggested by ${who(e.suggestion?.by_user, e.suggestion?.by_tenant)} · read by ${POINT_LABEL[e.point]}`}
                    </span>
                  </p>
                  {e.kind === 'proposal'
                    ? <pre className="mt-1 whitespace-pre-wrap text-xs text-gray-700">{e.term.body}</pre>
                    : e.suggestion && <Change before={e.term} after={e.suggestion} />}
                  <Decide
                    onApprove={() => act(e.kind === 'proposal'
                      ? glossaryApi.approve(e.term.object_id, e.point)
                      : glossaryApi.acceptChange(e.term.object_id, e.suggestion!.id))}
                    onSendBack={reason => act(e.kind === 'proposal'
                      ? glossaryApi.sendBack(e.term.object_id, e.point, reason)
                      : glossaryApi.sendBackChange(e.term.object_id, e.suggestion!.id, reason))} />
                </li>
              ))}
              {desk.length === 0 && <li className="py-2 text-gray-500">Nothing is waiting for you.</li>}
            </ul>
          </section>
        )}

        {sharing && ownPoints.map(point => {
          const rows = appointedAt(point)
          const pick = picks[point] ?? ''
          return (
            <section key={point} className="rounded-lg border border-gray-200 p-4">
              <h3 className="font-medium">{OWN_TITLE[point]}</h3>
              <p className="text-xs text-gray-500">{OWN_EXPLAIN[point]}</p>
              <ul className="mt-2 text-sm">
                {rows.map(a => (
                  <li key={`${a.tenant_id}/${a.user_id}`} className="flex justify-between py-1">
                    <span>{who(a.user_id, a.tenant_id)}</span>
                    <button className={btn} onClick={() => act(glossaryApi.endAppointment(a))}>Remove</button>
                  </li>
                ))}
                {rows.length === 0 && <li className="text-gray-500">{OWN_EMPTY[point]}</li>}
              </ul>
              <form className="mt-2 flex gap-2" onSubmit={e => {
                e.preventDefault()
                act(glossaryApi.appoint({ point, tenant_id: self!.tenant_id, user_id: pick, organization_id: self!.organization_id }),
                  () => setPicks(p => ({ ...p, [point]: '' })))
              }}>
                <select aria-label="Person" value={pick} onChange={e => setPicks(p => ({ ...p, [point]: e.target.value }))} className="rounded-md border-gray-300 text-sm">
                  <option value="">Choose someone…</option>
                  {people.filter(u => !rows.some(a => a.tenant_id === self?.tenant_id && a.user_id === u.id)).map(u =>
                    <option key={u.id} value={u.id}>{nameOf(u)} ({u.email}){u.id === self?.id ? ' — you' : ''}</option>)}
                </select>
                <button type="submit" className={btn} disabled={!pick}>Appoint</button>
              </form>
            </section>
          )
        })}
        {sharing && ownPoints.length > 0 && (
          <p className="text-xs text-gray-500">Approvers for every tenant are appointed by a platform admin.</p>
        )}
      </main>
    </div>
  )
}
