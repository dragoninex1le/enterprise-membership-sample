import { Fragment, useEffect, useMemo, useState } from 'react'
import { sampleApiClient } from '../api/sampleApp'
import { errorText, sharingApiClient, sharingAvailable } from '../api/shared'
import { usePorthContext } from '../context/PorthContext'
import { PERMISSIONS } from '../constants'

// The glossary (Porth repositories, shared root): a small wiki. Shared terms every
// tenant reads, this tenant's own private terms beside them, and a guardian desk
// where proposed terms are promoted into the shared glossary.

interface Revision { title: string; body: string; edited_by?: string; at?: string }

interface Term {
  object_id: string
  title: string
  slug: string
  body: string
  see_also: string[]
  owner_tenant_id: string | null
  contributed_by_tenant?: string
  history?: Revision[]
  tributaries: { shared: string[]; pending: string[] }
  updated_at?: string
}

interface Guardian { tenant_id: string; user_id: string }

const btn = 'rounded-md px-2.5 py-1 text-xs font-medium ring-1 ring-inset ring-gray-300 hover:bg-gray-50 disabled:opacity-40'
const EMPTY = { title: '', body: '', see_also: [] as string[] }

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

export default function GlossaryPage() {
  const { currentUser } = usePorthContext()
  const perms = currentUser?.permissions ?? []
  const canWrite = perms.includes(PERMISSIONS.GLOSSARY_WRITE)
  const mayGuard = perms.includes(PERMISSIONS.GLOSSARY_GUARD)

  const [shared, setShared] = useState<Term[]>([])
  const [mine, setMine] = useState<Term[]>([])
  const [pending, setPending] = useState<Term[]>([])
  const [guardians, setGuardians] = useState<Guardian[]>([])
  const [isGuardian, setIsGuardian] = useState(false)
  const [me, setMe] = useState<{ tenant_id: string; user_id: string } | null>(null)
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<Term | null>(null)
  const [form, setForm] = useState(EMPTY)
  const [editing, setEditing] = useState<Term | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [appoint, setAppoint] = useState({ tenant_id: '', user_id: '' })

  const fail = (err: unknown) => setError(errorText(err))

  function load() {
    setError(null)
    sampleApiClient.get<Term[]>('/sample/glossary/mine').then(r => setMine(r.data)).catch(fail)
    if (!sharingAvailable()) return
    sharingApiClient.get<Term[]>('/shared/glossary').then(r => setShared(r.data)).catch(fail)
    sharingApiClient.get<{ tenant_id: string; user_id: string; roles: string[] }>('/shared/glossary/me')
      .then(r => {
        setMe(r.data)
        setAppoint(a => (a.tenant_id ? a : { ...a, tenant_id: r.data.tenant_id }))
        const g = r.data.roles.includes('guardian')
        setIsGuardian(g)
        if (g) {
          sharingApiClient.get<Term[]>('/shared/glossary/pending').then(p => setPending(p.data)).catch(fail)
        }
        if (mayGuard) {
          sharingApiClient.get<Guardian[]>('/shared/glossary/guardians/all').then(p => setGuardians(p.data)).catch(() => setGuardians([]))
        }
      }).catch(fail)
  }

  useEffect(() => { if (currentUser) load() }, [currentUser])

  const all = useMemo(() => [...shared, ...mine], [shared, mine])
  const visible = all
    .filter(t => !query || t.title.toLowerCase().includes(query.toLowerCase()) || t.body.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => a.title.localeCompare(b.title))

  function openTitle(title: string) {
    const found = all.find(t => t.title.toLowerCase() === title.toLowerCase())
    if (found) { setOpen(found); setShowHistory(false) } else { setError(`No term called “${title}” yet.`) }
  }

  function act(p: Promise<unknown>) { p.then(() => { setOpen(null); load() }).catch(fail) }

  function save(e: React.FormEvent) {
    e.preventDefault()
    const body = { title: form.title, body: form.body, see_also: form.see_also }
    let req: Promise<unknown>
    if (!editing) req = sampleApiClient.post('/sample/glossary/mine', body)
    else if (editing.owner_tenant_id === null) req = sharingApiClient.put(`/shared/glossary/${editing.object_id}`, body)
    else req = sampleApiClient.put(`/sample/glossary/mine/${editing.object_id}`, body)
    act(req.then(() => { setForm(EMPTY); setEditing(null) }))
  }

  const isShared = (t: Term) => t.owner_tenant_id === null
  const isProposed = (t: Term) => t.tributaries.pending.length > 0

  return (
    <div className="grid grid-cols-[18rem_1fr] gap-8">
      <aside className="space-y-3">
        <h1 className="text-2xl font-semibold text-gray-900">Glossary</h1>
        <input placeholder="Search terms" value={query} onChange={e => setQuery(e.target.value)} className="w-full rounded-md border-gray-300 text-sm" />
        <ul className="divide-y divide-gray-100 text-sm">
          {visible.map(t => (
            <li key={t.object_id}>
              <button className="flex w-full items-center justify-between py-1.5 text-left hover:text-indigo-600" onClick={() => { setOpen(t); setShowHistory(false) }}>
                <span>{t.title}</span>
                <span className="text-xs text-gray-400">{isShared(t) ? 'shared' : isProposed(t) ? 'proposed' : 'ours'}</span>
              </button>
            </li>
          ))}
          {visible.length === 0 && <li className="py-3 text-gray-400">No terms.</li>}
        </ul>
        {canWrite && <button className={btn} onClick={() => { setEditing(null); setForm(EMPTY); setOpen(null) }}>New term</button>}
      </aside>

      <main className="space-y-6">
        {error && <div className="rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</div>}
        {!sharingAvailable() && <p className="text-sm text-gray-400">The shared glossary needs the tenant API hosts; this environment shows your own terms only.</p>}

        {open ? (
          <article className="rounded-lg border border-gray-200 bg-white p-6">
            <div className="flex items-start justify-between">
              <div>
                <h2 className="text-xl font-semibold">{open.title}</h2>
                <p className="text-xs text-gray-400">
                  {isShared(open) ? `Shared glossary${open.contributed_by_tenant ? ` · contributed by ${open.contributed_by_tenant}` : ''}` : isProposed(open) ? 'Your term · proposed for the shared glossary' : 'Your term · only your tenant sees it'}
                </p>
              </div>
              <div className="space-x-1">
                {((!isShared(open) && canWrite) || (isShared(open) && isGuardian)) &&
                  <button className={btn} onClick={() => { setEditing(open); setForm({ title: open.title, body: open.body, see_also: open.see_also ?? [] }) }}>Edit</button>}
                {!isShared(open) && canWrite && !isProposed(open) && <button className={btn} onClick={() => act(sampleApiClient.post(`/sample/glossary/mine/${open.object_id}/propose`))}>Propose for shared glossary</button>}
                {!isShared(open) && canWrite && isProposed(open) && <button className={btn} onClick={() => act(sampleApiClient.post(`/sample/glossary/mine/${open.object_id}/withdraw`))}>Withdraw proposal</button>}
                {!isShared(open) && canWrite && <button className={btn} onClick={() => act(sampleApiClient.delete(`/sample/glossary/mine/${open.object_id}`))}>Delete</button>}
                {isShared(open) && isGuardian && <button className={btn} onClick={() => act(sharingApiClient.delete(`/shared/glossary/${open.object_id}`))}>Delete</button>}
                <button className={btn} onClick={() => setShowHistory(!showHistory)}>History ({open.history?.length ?? 0})</button>
              </div>
            </div>
            <div className="mt-4"><WikiText text={open.body} open={openTitle} /></div>
            {open.see_also?.length > 0 && (
              <p className="mt-4 text-sm text-gray-500">See also: {open.see_also.map((s, i) => <Fragment key={s}>{i > 0 && ', '}<button className="text-indigo-600 underline" onClick={() => openTitle(s)}>{s}</button></Fragment>)}</p>
            )}
            {showHistory && (
              <ol className="mt-4 space-y-2 border-t pt-3 text-xs text-gray-600">
                {[...(open.history ?? [])].reverse().map((h, i) => (
                  <li key={i}><span className="font-medium">{h.at?.slice(0, 19).replace('T', ' ')}</span> {h.edited_by && `by ${h.edited_by}`}<pre className="mt-1 whitespace-pre-wrap text-gray-500">{h.body}</pre></li>
                ))}
              </ol>
            )}
          </article>
        ) : canWrite || editing ? null : <p className="text-sm text-gray-400">Pick a term.</p>}

        {(editing || (!open && canWrite)) && (
          <form onSubmit={save} className="space-y-2 rounded-lg border border-gray-200 bg-white p-4">
            <h3 className="font-medium">{editing ? `Edit “${editing.title}”` : 'New term (only your tenant sees it until a guardian promotes it)'}</h3>
            <input required placeholder="Title" value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} className="w-full rounded-md border-gray-300 text-sm" />
            <textarea rows={8} placeholder="What it means. Link another term with [[Its title]]." value={form.body} onChange={e => setForm({ ...form, body: e.target.value })} className="w-full rounded-md border-gray-300 text-sm" />
            <input placeholder="See also (comma separated titles)" value={form.see_also.join(', ')} onChange={e => setForm({ ...form, see_also: e.target.value.split(',').map(s => s.trim()).filter(Boolean) })} className="w-full rounded-md border-gray-300 text-sm" />
            <div className="flex justify-end gap-2">
              {editing && <button type="button" className={btn} onClick={() => { setEditing(null); setForm(EMPTY) }}>Cancel</button>}
              <button type="submit" className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white">Save</button>
            </div>
          </form>
        )}

        {isGuardian && (
          <section className="rounded-lg border border-amber-200 bg-amber-50 p-4">
            <h3 className="font-medium">Guardian desk: proposed terms</h3>
            <ul className="mt-2 divide-y divide-amber-100 text-sm">
              {pending.map(t => (
                <li key={t.object_id} className="py-2">
                  <div className="flex justify-between"><span className="font-medium">{t.title} <span className="text-xs text-gray-500">from {t.owner_tenant_id}</span></span>
                    <button className={btn} onClick={() => act(sharingApiClient.post(`/shared/glossary/${t.object_id}/promote`))}>Promote</button></div>
                  <p className="mt-1 text-xs text-gray-600">{t.body.slice(0, 300)}</p>
                </li>
              ))}
              {pending.length === 0 && <li className="py-2 text-gray-500">Nothing is waiting.</li>}
            </ul>
          </section>
        )}

        {mayGuard && sharingAvailable() && (
          <section className="rounded-lg border border-gray-200 p-4">
            <h3 className="font-medium">Guardians</h3>
            <ul className="mt-2 text-sm">
              {guardians.map(g => (
                <li key={`${g.tenant_id}/${g.user_id}`} className="flex justify-between py-1">
                  <span>{g.tenant_id} / {g.user_id}</span>
                  {(isGuardian || g.tenant_id === me?.tenant_id) && <button className={btn} onClick={() => act(sharingApiClient.delete(`/shared/glossary/guardians/${g.tenant_id}/${g.user_id}`))}>Remove</button>}
                </li>
              ))}
              {guardians.length === 0 && <li className="text-gray-500">No guardians yet. Appoint the first from your own tenant.</li>}
            </ul>
            <form className="mt-2 flex gap-2" onSubmit={e => { e.preventDefault(); act(sharingApiClient.post('/shared/glossary/guardians', appoint)) }}>
              <input placeholder="Tenant" value={appoint.tenant_id} onChange={e => setAppoint({ ...appoint, tenant_id: e.target.value })} className="rounded-md border-gray-300 text-sm" />
              <input placeholder="User id" value={appoint.user_id} onChange={e => setAppoint({ ...appoint, user_id: e.target.value })} className="rounded-md border-gray-300 text-sm" />
              {me && <button type="button" className={btn} onClick={() => setAppoint({ tenant_id: me.tenant_id, user_id: me.user_id })}>Me</button>}
              <button type="submit" className={btn}>Appoint</button>
            </form>
          </section>
        )}
      </main>
    </div>
  )
}
