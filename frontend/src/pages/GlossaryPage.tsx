import { Fragment, useEffect, useMemo, useState } from 'react'
import { errorText, sharingAvailable } from '../api/shared'
import {
  DESK_LABEL, glossaryApi, nextStep, STEP_LABEL, STEPS,
  type DeskEntry, type GlossaryMe, type Held, type Step, type Term, type TermBody,
  type TermPermissions,
} from '../api/glossary'
import { usersApi } from '../api/users'
import type { User } from '../api/types'
import { usePorthContext } from '../context/PorthContext'

// The glossary (Porth repositories, shared root, PORTH-779). A small wiki every tenant
// reads. A term starts as a private addition owned by its writer's group, and is proposed
// step by step: the whole tenant, the whole organisation, everyone. Each step waits for
// that step's approver group. Once others read a term, edits to it (its owner group's
// too) are held for the approver group of the widest step it is shared through.
//
// Who may do what is Porth's check, from the caller's groups; the buttons here follow
// what the page knows, and a refused act still answers with the reason.

const btn = 'rounded-md px-2.5 py-1 text-xs font-medium ring-1 ring-inset ring-gray-300 hover:bg-gray-50 disabled:opacity-40'
const primary = 'rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40'
const EMPTY: TermBody = { title: '', body: '', see_also: [] }

/** A person's name as the screens show it: display name, else first and last, else email. */
function nameOf(u: User): string {
  return u.display_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email
}

/** A group id as people read it. */
function groupName(id: string | null | undefined): string {
  if (!id) return '—'
  if (id.startsWith('root:')) return "the shared glossary's owner group"
  const [tenant, local] = id.split(':')
  return local === 'tenant' ? `the whole of ${tenant}` : `${local} (${tenant})`
}

/** What reached a reader: a group, or an audience that is not a group. */
function holderName(h: { group?: string | null; audience?: string | null }): string {
  if (h.audience === 'organisation') return 'the whole organisation (an audience)'
  if (h.audience === 'everyone') return 'everyone (an audience)'
  return groupName(h.group)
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
  if (t.owner_tenant_id === null) return 'Shared glossary (everyone)'
  if (s.waiting.length) return `Waiting for approval for ${STEP_LABEL[s.waiting[0]]}`
  if (s.widest) return `Read by ${STEP_LABEL[s.widest]}`
  if (s.sent_back) return `Sent back from ${STEP_LABEL[s.sent_back.step]}`
  if (s.taken_out) return `Taken out of ${STEP_LABEL[s.taken_out.step]}`
  return `Private to ${groupName(t.owner_group)}`
}

function tag(t: Term): string {
  if (t.owner_tenant_id === null || t.status.widest === 'everyone') return 'everyone'
  if (t.status.waiting.length) return 'waiting'
  if (t.status.widest) return t.status.widest
  return 'private'
}

/** The three steps, with this term's place on the path. */
function Path({ t }: { t: Term }) {
  return (
    <ol className="mt-2 flex gap-1 text-xs">
      {STEPS.map(p => {
        const done = t.owner_tenant_id === null || t.status.shared.includes(p)
        const waiting = t.status.waiting.includes(p)
        const skipped = p === 'organisation' && !t.owner_organization_id && t.owner_tenant_id !== null
        const cls = done ? 'bg-green-100 text-green-800' : waiting ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-500'
        return <li key={p} className={`rounded px-2 py-0.5 ${cls} ${skipped ? 'line-through' : ''}`}>
          {STEP_LABEL[p]}{done ? ' ✓' : waiting ? ' …' : ''}</li>
      })}
    </ol>
  )
}

/** Old and new text side by side, for a held edit. */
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

/** A yes, or a no with a reason the owner group (or whoever suggested it) reads. */
function Decide({ yes, no, onYes, onNo }: { yes: string; no: string; onYes: () => void; onNo: (reason: string) => void }) {
  const [reason, setReason] = useState('')
  const [asking, setAsking] = useState(false)
  return asking ? (
    <div className="mt-2 space-y-1">
      <textarea rows={2} placeholder="Why (they read this)" value={reason} onChange={e => setReason(e.target.value)} className="w-full rounded-md border-gray-300 text-xs" />
      <div className="flex gap-2">
        <button className={btn} disabled={!reason.trim()} onClick={() => onNo(reason.trim())}>{no}</button>
        <button className={btn} onClick={() => setAsking(false)}>Cancel</button>
      </div>
    </div>
  ) : (
    <div className="mt-2 flex gap-2">
      {yes && <button className={btn} onClick={onYes}>{yes}</button>}
      <button className={btn} onClick={() => setAsking(true)}>{no}…</button>
    </div>
  )
}

/** Why the check refused, in words. */
function refusal(a: TermPermissions['you']['actions'][number]): string {
  switch (a.reason) {
    case 'permission_denied': return `Refused: ${a.detail}`
    case 'object_not_reachable': return 'Refused: none of your groups reaches this term'
    case 'group_rights_missing': return 'Refused: your groups reach it without this right'
    case 'action_disabled_on_object': return 'Refused: switched off on this term'
    case 'not_approver': return 'Refused: none of your groups approves this step'
    case 'nothing_to_decide': return `Refused: ${a.detail}`
    case 'action_undeclared': return 'Refused: not declared for this step'
    case 'had_a_hand': return 'Refused by EMS: you created, proposed or edited this since it was last approved; another member of the group decides'
    default: return `Refused: ${a.reason}`
  }
}

/** What a term carries, how far it reaches, and what Porth's check decides for you on
 * every act, with the group whose rights decide it. */
function PermissionsPanel({ p }: { p: TermPermissions }) {
  const on = p.flags.filter(f => f.on).length
  return (
    <section className="mt-4 space-y-4 border-t pt-3 text-xs text-gray-700">
      <div>
        <h4 className="text-sm font-medium text-gray-900">Stored on the term</h4>
        <dl className="mt-1 grid grid-cols-[9rem_1fr] gap-x-3 gap-y-0.5">
          <dt className="text-gray-500">Owner tenant</dt>
          <dd>{p.owner_tenant_id ? `${p.owner_tenant_id}, in organisation ${p.owner_organization_id ?? '(none)'}` : 'No tenant: the shared glossary'}</dd>
          <dt className="text-gray-500">Owner group</dt>
          <dd>{groupName(p.owner_group)} <span className="font-mono text-gray-400">{p.owner_group}</span></dd>
          <dt className="text-gray-500">Access number</dt>
          <dd className="font-mono">{p.access_number}</dd>
        </dl>
        <p className="mt-2 text-gray-500">The term's own flags: {on} of {p.flags.length} on</p>
        <ul className="mt-1 flex flex-wrap gap-1">
          {p.flags.map(f => (
            <li key={f.flag} title={`bit ${f.bit}`}
              className={`rounded px-1.5 py-0.5 font-mono ${f.on ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-400 line-through'}`}>
              {f.flag}
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h4 className="text-sm font-medium text-gray-900">The steps</h4>
        <table className="mt-1 w-full">
          <thead>
            <tr className="text-left text-gray-500"><th className="py-1 pr-3 font-normal">Step</th><th className="py-1 pr-3 font-normal">Its readers may</th><th className="py-1 pr-3 font-normal">Decided by the approver group for</th><th className="py-1 font-normal">This term</th></tr>
          </thead>
          <tbody>
            {p.steps.map(s => (
              <tr key={s.group} className="border-t border-gray-100 align-top">
                <td className="py-1 pr-3">{STEP_LABEL[s.group]}</td>
                <td className="py-1 pr-3 font-mono">{s.rights.join(', ')}</td>
                <td className="py-1 pr-3 font-mono">{s.requires_approval ? (s.scope ?? 'nobody: no organisation') : 'no approval'}</td>
                <td className="py-1">{s.shared ? 'shared' : s.waiting ? 'waiting' : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        <h4 className="text-sm font-medium text-gray-900">You</h4>
        <p>Your groups that reach it: {p.you.reach.length
          ? p.you.reach.map(r => `${holderName(r)} (${r.rights.join(', ')})`).join('; ') : 'none'}</p>
        <table className="mt-1 w-full">
          <tbody>
            {p.you.actions.map(a => (
              <tr key={`${a.action}-${a.step ?? ''}`} className="border-t border-gray-100">
                <td className="py-1 pr-3 font-mono">{a.action}{a.step ? ` (${a.step})` : ''}</td>
                <td className={`py-1 ${a.allowed ? 'text-green-700' : 'text-gray-500'}`}>
                  {a.allowed ? `Allowed, through ${holderName(a)}` : refusal(a)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 text-gray-500">
          This is Porth's check alone. The order of the steps is checked again when you act: a term is
          not proposed to everyone before the organisation approves it.
        </p>
      </div>
    </section>
  )
}

export default function GlossaryPage() {
  const { currentUser } = usePorthContext()
  const self = currentUser?.porthUser
  const sharing = sharingAvailable()

  const [reading, setReading] = useState<Term[]>([])
  const [mine, setMine] = useState<Term[]>([])
  const [me, setMe] = useState<GlossaryMe | null>(null)
  const [desk, setDesk] = useState<DeskEntry[]>([])
  const [people, setPeople] = useState<User[]>([])
  const [query, setQuery] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)
  const [opened, setOpened] = useState<Term | null>(null)
  const [mode, setMode] = useState<'read' | 'new' | 'edit' | 'suggest'>('read')
  const [showHistory, setShowHistory] = useState(false)
  const [showPerms, setShowPerms] = useState(false)
  const [termPerms, setPerms] = useState<TermPermissions | null>(null)
  const [newOwner, setNewOwner] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const fail = (err: unknown) => setError(errorText(err))

  function load() {
    setError(null)
    if (!sharing) return
    glossaryApi.read().then(setReading).catch(fail)
    glossaryApi.mine().then(setMine).catch(fail)
    glossaryApi.me().then(m => {
      setMe(m)
      if (m.desks.length || m.owns_root) glossaryApi.desk().then(setDesk).catch(fail)
      else setDesk([])
    }).catch(fail)
  }

  useEffect(() => { if (currentUser) load() }, [currentUser])
  useEffect(() => {
    if (!self) return
    usersApi.listByTenant(self.organization_id, self.tenant_id)
      .then(us => setPeople(us.filter(u => u.status === 'active')))
      .catch(() => setPeople([]))
  }, [self?.tenant_id])

  /** A person by id: their name if they are in your tenant, else the id and tenant. */
  const who = (userId: string | undefined, tenantId?: string | null) => {
    const u = (!tenantId || tenantId === self?.tenant_id) ? people.find(p => p.id === userId) : undefined
    return u ? nameOf(u) : `${userId ?? 'someone'}${tenantId && tenantId !== self?.tenant_id ? ` (${tenantId})` : ''}`
  }

  // Every term this person can open from the list: what reached them, and what their groups own.
  const all = useMemo(() => {
    const byId = new Map<string, Term>()
    for (const t of reading) byId.set(t.object_id, t)
    for (const t of mine) byId.set(t.object_id, { ...byId.get(t.object_id), ...t })
    return [...byId.values()].sort((a, b) => a.title.localeCompare(b.title))
  }, [reading, mine])
  const visible = all.filter(t => !query || `${t.title} ${t.body}`.toLowerCase().includes(query.toLowerCase()))
  const isMine = (t: Term) => mine.some(m => m.object_id === t.object_id)

  // The open term, read on its own so the caller's own held edits and returns come with it.
  useEffect(() => {
    setOpened(null)
    if (!openId || !sharing) return
    glossaryApi.term(openId).then(setOpened).catch(fail)
  }, [openId, reading, mine])
  useEffect(() => {
    setPerms(null)
    if (!showPerms || !openId || !sharing) return
    glossaryApi.permissions(openId).then(setPerms).catch(fail)
  }, [showPerms, openId, reading, mine])
  const open = opened

  function openTitle(title: string) {
    const found = all.find(t => t.title.toLowerCase() === title.toLowerCase())
    if (found) { setOpenId(found.object_id); setMode('read'); setShowHistory(false) } else { setError(`No term called “${title}” yet.`) }
  }

  function act(p: Promise<unknown>, after?: () => void) {
    setError(null)
    setNotice(null)
    p.then(() => { after?.(); load() }).catch(fail)
  }

  /** The steps where one of your approver groups may take this term back out. */
  const takeOutSteps = (t: Term): Step[] => t.status.in_root ? [] : (me?.desks ?? [])
    .filter(d => t.status.shared.includes(d.tributary))
    .filter(d => d.scope === (d.tributary === 'tenant' ? t.owner_tenant_id
      : d.tributary === 'organisation' ? t.owner_organization_id : '*'))
    .map(d => d.tributary)

  /** Your own tenant's groups (the whole tenant first), for handing a term to another. */
  const ownGroups = (me?.groups ?? []).filter(g => g.startsWith(`${me?.tenant_id}:`))

  function actions(t: Term) {
    const out: JSX.Element[] = []
    const s = t.status
    const owner = isMine(t)
    if (s.in_root && me?.owns_root) {
      // The root's owner group: its edits go live, and it removes terms from the glossary.
      out.push(<button key="edit" className={btn} onClick={() => setMode('edit')}>Edit</button>)
      out.push(<button key="del" className={btn} onClick={() => act(glossaryApi.remove(t.object_id), () => setOpenId(null))}>Delete</button>)
    } else if (s.in_root) {
      out.push(<button key="suggest" className={btn} onClick={() => setMode('suggest')}>Suggest a change</button>)
    } else if (owner) {
      out.push(<button key="edit" className={btn} onClick={() => setMode('edit')}>
        {s.edits_decided_at ? 'Edit (held for approval)' : 'Edit'}</button>)
      const next = nextStep(t)
      if (next) out.push(<button key="propose" className={btn} onClick={() => act(glossaryApi.propose(t.object_id, next))}>
        Propose to {STEP_LABEL[next]}</button>)
      if (s.waiting.length) out.push(<button key="withdraw" className={btn} onClick={() => act(glossaryApi.unshare(t.object_id, s.waiting[0]))}>
        Withdraw proposal</button>)
      if (s.widest) out.push(<button key="unshare" className={btn} onClick={() => act(glossaryApi.unshare(t.object_id, s.widest!))}>
        Stop sharing with {STEP_LABEL[s.widest]}</button>)
      if (!s.shared.length && !s.waiting.length) {
        out.push(<button key="del" className={btn} onClick={() => act(glossaryApi.remove(t.object_id), () => setOpenId(null))}>Delete</button>)
      }
    } else if (s.edits_decided_at && reading.some(r => r.object_id === t.object_id)) {
      out.push(<button key="suggest" className={btn} onClick={() => setMode('suggest')}>Suggest a change</button>)
    }
    out.push(<button key="hist" className={btn} onClick={() => setShowHistory(!showHistory)}>History ({t.history?.length ?? 0})</button>)
    out.push(<button key="perms" className={btn} onClick={() => setShowPerms(!showPerms)}>Permissions</button>)
    return out
  }

  function saveEdit(t: Term, b: TermBody) {
    act(glossaryApi.edit(t.object_id, b).then(r => {
      if ((r as Held).held) setNotice(`Your edit is held for the approver group of ${STEP_LABEL[(r as Held).step]}; readers keep the current text until it is accepted.`)
    }), () => setMode('read'))
  }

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
        {me?.may_write && <button className={btn} onClick={() => { setOpenId(null); setMode('new') }}>New term</button>}
        {me && <p className="text-xs text-gray-500">New terms go to {groupName(me.default_group)}.</p>}
      </aside>

      <main className="space-y-6">
        {error && <div className="rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</div>}
        {notice && <div className="rounded-md bg-indigo-50 p-3 text-sm text-indigo-800">{notice}</div>}
        {!sharing && <p className="text-sm text-gray-400">The glossary needs the tenant API hosts; this environment has none.</p>}

        {mode === 'new' && (
          <TermForm initial={EMPTY} heading={`New term (only ${me ? groupName(me.default_group) : 'your group'} sees it until it is proposed and approved)`}
            onSave={b => act(glossaryApi.write(b).then(t => setOpenId(t.object_id)), () => setMode('read'))}
            onCancel={() => setMode('read')} />
        )}

        {open && mode === 'edit' && (
          <TermForm initial={{ title: open.title, body: open.body, see_also: open.see_also ?? [] }}
            heading={open.status.edits_decided_at
              ? `Edit “${open.title}” (held for the approver group of ${STEP_LABEL[open.status.edits_decided_at]})`
              : `Edit “${open.title}”`}
            onSave={b => saveEdit(open, b)} onCancel={() => setMode('read')} />
        )}

        {open && mode === 'suggest' && (
          <TermForm initial={{ title: open.title, body: open.body, see_also: open.see_also ?? [] }}
            heading={`Suggest a change to “${open.title}” (everyone keeps reading the current text until it is accepted)`}
            onSave={b => act(glossaryApi.suggest(open.object_id, b), () => setMode('read'))} onCancel={() => setMode('read')} />
        )}

        {open && mode === 'read' && (
          <article className="rounded-lg border border-gray-200 bg-white p-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-xl font-semibold">{open.title}</h2>
                <p className="text-xs text-gray-400">
                  {standing(open)} · owned by {groupName(open.owner_group)}
                  {open.owner_tenant_id && open.owner_tenant_id !== self?.tenant_id && ` · written in ${open.owner_tenant_id}`}
                  {open.status.promoted_from && ` · proposed by ${groupName(open.status.promoted_from.group)}`}
                </p>
                <Path t={open} />
              </div>
              <div className="flex flex-wrap justify-end gap-1">{actions(open)}</div>
            </div>
            {isMine(open) && ownGroups.length > 1 && (
              <form className="mt-3 flex items-center gap-2 text-xs" onSubmit={e => {
                e.preventDefault()
                act(glossaryApi.changeOwner(open.object_id, newOwner), () => setNewOwner(''))
              }}>
                <span className="text-gray-500">Change owner group</span>
                <select aria-label="Owner group" value={newOwner} onChange={e => setNewOwner(e.target.value)} className="rounded-md border-gray-300 text-xs">
                  <option value="">Choose a group…</option>
                  {ownGroups.filter(g => g !== open.owner_group).map(g => <option key={g} value={g}>{groupName(g)}</option>)}
                </select>
                <button type="submit" className={btn} disabled={!newOwner}>Hand over</button>
              </form>
            )}
            {open.status.sent_back && isMine(open) && (
              <div className="mt-3 rounded-md bg-amber-50 p-3 text-sm text-amber-900">
                Sent back from {STEP_LABEL[open.status.sent_back.step]} by {who(open.status.sent_back.by_user, open.status.sent_back.by_tenant)}:
                <span className="italic"> “{open.status.sent_back.reason}”</span>
              </div>
            )}
            {open.status.taken_out && isMine(open) && (
              <div className="mt-3 rounded-md bg-amber-50 p-3 text-sm text-amber-900">
                Taken out of {STEP_LABEL[open.status.taken_out.step]} by {who(open.status.taken_out.by_user, open.status.taken_out.by_tenant)}:
                <span className="italic"> “{open.status.taken_out.reason}”</span>
              </div>
            )}
            <div className="mt-4"><WikiText text={open.body} open={openTitle} /></div>
            {open.see_also?.length > 0 && (
              <p className="mt-4 text-sm text-gray-500">See also: {open.see_also.map((s, i) => <Fragment key={s}>{i > 0 && ', '}<button className="text-indigo-600 underline" onClick={() => openTitle(s)}>{s}</button></Fragment>)}</p>
            )}
            {(open.my_suggestions?.length ?? 0) > 0 && (
              <p className="mt-4 text-xs text-gray-500">Your change is waiting for {open.status.in_root ? "the shared glossary's owner group" : `the approver group of ${open.status.edits_decided_at ? STEP_LABEL[open.status.edits_decided_at] : 'its step'}`}.</p>
            )}
            {open.my_returned?.map(r => (
              <div key={r.id} className="mt-3 rounded-md bg-amber-50 p-3 text-xs text-amber-900">
                Your change was sent back by {who(r.declined_by, r.declined_by_tenant)}: <span className="italic">“{r.reason}”</span>
              </div>
            ))}
            {takeOutSteps(open).map(step => (
              <div key={step} className="mt-3 rounded-md border border-gray-200 p-3 text-xs">
                <p className="text-gray-600">Your approver group approves {STEP_LABEL[step]} for this term.</p>
                <Decide yes="" no={`Take out of ${STEP_LABEL[step]}`} onYes={() => undefined}
                  onNo={reason => act(glossaryApi.takeOut(open.object_id, step, reason))} />
              </div>
            ))}
            {showHistory && (
              <ol className="mt-4 space-y-2 border-t pt-3 text-xs text-gray-600">
                {[...(open.history ?? [])].reverse().map((h, i) => (
                  <li key={i}><span className="font-medium">{h.at?.slice(0, 19).replace('T', ' ')}</span> {h.edited_by && `by ${who(h.edited_by)}`}<pre className="mt-1 whitespace-pre-wrap text-gray-500">{h.body}</pre></li>
                ))}
              </ol>
            )}
            {showPerms && (termPerms && termPerms.object_id === open.object_id
              ? <PermissionsPanel p={termPerms} />
              : <p className="mt-4 border-t pt-3 text-xs text-gray-400">Reading the term's permissions…</p>)}
          </article>
        )}
        {!open && mode === 'read' && <p className="text-sm text-gray-400">Pick a term.</p>}

        {me && (me.desks.length > 0 || me.owns_root) && (
          <section className="rounded-lg border border-amber-200 bg-amber-50 p-4">
            <h3 className="font-medium">For your approver groups to decide</h3>
            {me.desks.length > 0 && <p className="text-xs text-gray-600">
              You approve {me.desks.map(d => `${STEP_LABEL[d.tributary]} for ${d.scope === '*' ? 'every tenant' : d.scope}, as ${groupName(d.group)}`).join('; ')}.
            </p>}
            {me.owns_root && <p className="text-xs text-gray-600">
              Your group owns the shared glossary: you edit its terms and decide what readers suggest for them.
            </p>}
            <ul className="mt-2 divide-y divide-amber-100 text-sm">
              {desk.map(e => (
                <li key={`${e.kind}-${e.term.object_id}-${e.suggestion?.id ?? e.step}`} className="py-3">
                  <p>
                    <span className="font-medium">{e.term.title}</span>{' '}
                    <span className="text-xs text-gray-500">
                      {e.kind === 'proposal'
                        ? `proposed to ${DESK_LABEL[e.step]} · owned by ${groupName(e.term.owner_group)}`
                        : `change by ${who(e.suggestion?.by_user, e.suggestion?.by_tenant)} · read by ${DESK_LABEL[e.step]}`}
                    </span>
                  </p>
                  {e.kind === 'proposal'
                    ? <pre className="mt-1 whitespace-pre-wrap text-xs text-gray-700">{e.term.body}</pre>
                    : e.suggestion && <Change before={e.term} after={e.suggestion} />}
                  <Decide yes={e.kind === 'proposal' ? 'Approve' : 'Accept'} no="Send back"
                    onYes={() => act(e.kind === 'proposal'
                      ? glossaryApi.approve(e.term.object_id, e.step as Step)
                      : glossaryApi.accept(e.term.object_id, e.suggestion!.id))}
                    onNo={reason => act(e.kind === 'proposal'
                      ? glossaryApi.decline(e.term.object_id, e.step as Step, reason)
                      : glossaryApi.reject(e.term.object_id, e.suggestion!.id, reason))} />
                </li>
              ))}
              {desk.length === 0 && <li className="py-2 text-gray-500">Nothing is waiting for you.</li>}
            </ul>
          </section>
        )}
        {me && (
          <p className="text-xs text-gray-500">
            Who approves each step is set by your tenant admin (the tenant step) or a platform admin (the organisation
            and everyone steps), under Approver groups.
          </p>
        )}
      </main>
    </div>
  )
}
