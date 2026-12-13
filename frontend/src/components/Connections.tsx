// Identity providers that can't be set up from this side alone (Porth >= 0.4.44).
//
// Shopify is the first: an admin names the store and gets a code, and the store's owner types
// that code in EMS's Shopify app and signs in. Until then the provider is saved and signs
// nobody in. Porth says which providers need this (`needs`), so the only thing here that is
// about one provider is what its organization is called.
import { useCallback, useEffect, useState } from 'react'
import { idpsApi } from '../api/idps'
import type { ConnectionCode, Hatch, TenantIdp } from '../api/types'
import { WEB_ADMIN_SURFACE } from './IdpFields'

const BUTTON = 'px-3 py-1.5 text-sm border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50 disabled:opacity-50'

interface Words {
  name: string
  /** What its organization is called, and an example of one. */
  organization: string; example: string
  /** Who connects it, and where they type the code. */
  who: string; where: string
  /** What an admin typed, as Porth stores it. */
  clean: (typed: string) => string
}

/** `porth-test`, `porth-test.myshopify.com` or the store's admin address, as `porth-test.myshopify.com`. */
function storeOf(typed: string): string {
  const t = typed.trim().toLowerCase().replace(/^https?:\/\//, '')
  const name = t.match(/^admin\.shopify\.com\/store\/([^/?#]+)/)?.[1] ?? t.replace(/[/?#].*$/, '')
  return name && !name.includes('.') ? `${name}.myshopify.com` : name
}

const WORDS: Record<string, Words> = {
  shopify: {
    name: 'Shopify', organization: 'Store name', example: 'acme or acme.myshopify.com',
    who: "the store's owner", where: 'the EMS app in their Shopify admin', clean: storeOf,
  },
}

function wordsFor(protocol: string): Words {
  return WORDS[protocol] ?? {
    name: protocol, organization: 'Organization', example: '', who: 'whoever runs it',
    where: `the EMS app in ${protocol}`, clean: typed => typed.trim(),
  }
}

/** The providers of the web admin that have to be connected; none on a Porth without them. */
export function useConnectable(): Hatch[] {
  const [hatches, setHatches] = useState<Hatch[]>([])
  useEffect(() => {
    let live = true
    idpsApi.hatches()
      .then(all => { if (live) setHatches(all.filter(h => h.surface === WEB_ADMIN_SURFACE && h.needs.includes('connection'))) })
      .catch(() => undefined)
    return () => { live = false }
  }, [])
  return hatches
}

/** One provider to be connected, as an admin has filled it in. `code` is empty until Porth
 * has made one, and it can't be saved before. */
export interface Connectable { organization: string; client_id: string; code: string; days: number }

/** Save *chosen* on a tenant, waiting to be connected with its code. */
export function saveConnectable(tenantId: string, hatch: Hatch, chosen: Connectable): Promise<TenantIdp> {
  const words = wordsFor(hatch.protocol)
  return idpsApi.put(tenantId, hatch.protocol, {
    display_name: words.name,
    config: {
      protocol: hatch.protocol as 'shopify', client_id: chosen.client_id, surface: hatch.surface,
      provider_org_id: words.clean(chosen.organization),
    },
    connection_code: chosen.code,
  })
}

function CopyableCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex items-center gap-3">
      <output data-prawfid="connection.code" className="rounded-lg bg-gray-100 px-3 py-1.5 font-mono text-lg tracking-widest text-gray-900">{code}</output>
      <button type="button" className={BUTTON}
        onClick={() => navigator.clipboard.writeText(code).then(() => setCopied(true), () => undefined)}>
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

/** What to do with a code. */
export function GiveCode({ protocol, code }: { protocol: string; code: string }) {
  const words = wordsFor(protocol)
  return (
    <div className="space-y-2">
      <CopyableCode code={code} />
      <p className="text-xs text-gray-500">
        Give this to {words.who}. They type it under Connect in {words.where}, then sign in. Until they do,
        nobody can sign in with {words.name}.
      </p>
    </div>
  )
}

function day(seconds: number | null): string {
  return seconds === null ? '' : new Date(seconds * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })
}

/** A provider's tick box, with its organization and its code when ticked. */
export function ConnectableFields({ prefix, hatch, chosen, onChange }: {
  prefix: string
  hatch: Hatch
  chosen: Connectable | undefined
  onChange: (change: (chosen: Connectable | undefined) => Connectable | undefined) => void
}) {
  const words = wordsFor(hatch.protocol)
  const id = `${prefix}-${hatch.protocol}`
  const [problem, setProblem] = useState<string | null>(null)
  const apps = hatch.client_ids ?? []

  async function tick(on: boolean) {
    setProblem(null)
    onChange(() => on ? { organization: '', client_id: apps[0] ?? '', code: '', days: 0 } : undefined)
    if (!on) return
    try {
      const { code, works_for_seconds } = await idpsApi.newCode()
      onChange(c => c && { ...c, code, days: Math.round(works_for_seconds / 86400) })
    } catch (e: unknown) {
      onChange(() => undefined)
      setProblem(`No code could be made, so ${words.name} can't be added: ${e instanceof Error ? e.message : 'failed'}`)
    }
  }

  return (
    <div className="rounded-lg border border-gray-200 p-3 space-y-3">
      <label className="flex items-center gap-2 text-sm font-medium text-gray-700">
        <input type="checkbox" checked={chosen !== undefined} disabled={apps.length === 0}
          onChange={e => tick(e.target.checked)} />
        {words.name}
      </label>
      {apps.length === 0 && <p className="text-xs text-gray-500">This environment has no {words.name} app yet.</p>}
      {problem && <p role="alert" className="text-sm text-red-700">{problem}</p>}
      {chosen && (
        <>
          <div>
            <label htmlFor={`${id}-org`} className="block text-sm font-medium text-gray-700 mb-1">{words.organization}</label>
            <input id={`${id}-org`} type="text" required value={chosen.organization} placeholder={words.example}
              onChange={e => { const organization = e.target.value; onChange(c => c && { ...c, organization }) }}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500" />
          </div>
          {apps.length > 1 && (
            <div>
              <label htmlFor={`${id}-app`} className="block text-sm font-medium text-gray-700 mb-1">{words.name} app</label>
              <select id={`${id}-app`} value={chosen.client_id}
                onChange={e => { const client_id = e.target.value; onChange(c => c && { ...c, client_id }) }}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono">
                {apps.map(app => <option key={app} value={app}>{app}</option>)}
              </select>
            </div>
          )}
          {chosen.code
            ? <>
                <GiveCode protocol={hatch.protocol} code={chosen.code} />
                <p className="text-xs text-gray-500">The code works once this is saved, for {chosen.days} days.</p>
              </>
            : <p role="status" className="text-xs text-gray-500">Making a code…</p>}
        </>
      )}
    </div>
  )
}

const STAGES = {
  connected: ['Connected', 'bg-green-100 text-green-700'],
  waiting: ['Waiting to be connected', 'bg-amber-100 text-amber-800'],
  expired: ['Code ran out', 'bg-red-100 text-red-700'],
  no_code: ['Not connected', 'bg-gray-100 text-gray-700'],
} as const

/** How far each of a tenant's providers that has to be connected has got, in the tenants
 * list. Pressing one shows it, with its code. */
export function ConnectionBadges({ tenantId, onOpen }: { tenantId: string; onOpen: () => void }) {
  const [idps, setIdps] = useState<TenantIdp[]>([])
  useEffect(() => {
    let live = true
    idpsApi.list(tenantId).then(all => { if (live) setIdps(all) }, () => undefined)
    return () => { live = false }
  }, [tenantId])
  return <>{idps.map(idp => {
    if (!idp.connection) return null
    const [says, colours] = STAGES[idp.connection.stage]
    return (
      <button key={idp.idp_id} type="button" onClick={onOpen}
        className={`px-2 py-0.5 rounded-full text-left text-xs font-medium hover:underline ${colours}`}>
        {wordsFor(idp.config.protocol ?? '').name}: {says}
      </button>
    )
  })}</>
}

/** One of a tenant's providers that has to be connected: its state, its code, and changing either. */
function Connection({ tenantId, idp, onChange }: { tenantId: string; idp: TenantIdp; onChange: () => void }) {
  const words = wordsFor(idp.config.protocol ?? '')
  const [held, setHeld] = useState<ConnectionCode | null>(null)
  const [organization, setOrganization] = useState(idp.config.provider_org_id ?? '')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const run = useCallback(async (call: () => Promise<ConnectionCode>) => {
    setBusy(true); setProblem(null)
    try { setHeld(await call()) } catch (e: unknown) { setProblem(e instanceof Error ? e.message : 'Failed') } finally { setBusy(false) }
  }, [])
  const load = useCallback(() => idpsApi.connection(tenantId, idp.idp_id), [tenantId, idp.idp_id])
  useEffect(() => { run(load) }, [run, load])

  async function disconnect() {
    if (!window.confirm(`Disconnect ${words.name}? Nobody will be able to sign in with it until it is connected again.`)) return
    await run(async () => { await idpsApi.disconnect(tenantId, idp.idp_id); return load() })
    onChange()
  }

  /** The admin named the wrong one: name another, with a code of its own. */
  async function rename(e: React.FormEvent) {
    e.preventDefault()
    await run(async () => {
      const { code } = await idpsApi.newCode()
      await idpsApi.put(tenantId, idp.idp_id, {
        display_name: idp.display_name, connection_code: code, config: {
          protocol: idp.config.protocol, client_id: idp.config.client_id, surface: idp.config.surface,
          provider_org_id: words.clean(organization),
        },
      })
      const now = await load()
      setOrganization(now.organization)
      return now
    })
    onChange()
  }

  const named = held?.organization ?? idp.config.provider_org_id
  return (
    <div className="rounded-lg border border-gray-200 p-3 space-y-3">
      <div>
        <p className="text-sm font-medium text-gray-700">{words.name}</p>
        <p className="text-xs font-mono text-gray-500">{named}</p>
      </div>
      {problem && <p role="alert" className="text-sm text-red-700">{problem}</p>}
      {held?.stage === 'connected' && <p className="text-sm text-gray-600">Connected{held.connected_at ? ` on ${day(held.connected_at)}` : ''}.</p>}
      {held?.stage === 'expired' && <p className="text-sm text-gray-600">Its code ran out on {day(held.code_expires_at)}. Make a new one.</p>}
      {held?.stage === 'no_code' && <p className="text-sm text-gray-600">Not connected. Make a code to give to {words.who}.</p>}
      {held?.stage === 'waiting' && held.code && (
        <>
          <GiveCode protocol={idp.config.protocol ?? ''} code={held.code} />
          <p className="text-xs text-gray-500">It works until {day(held.code_expires_at)}.</p>
        </>
      )}
      {held && (held.stage === 'connected'
        ? <button type="button" onClick={disconnect} disabled={busy} className={BUTTON}>Disconnect</button>
        : <button type="button" disabled={busy} className={BUTTON}
            onClick={() => run(() => idpsApi.replaceCode(tenantId, idp.idp_id)).then(onChange)}>New code</button>)}
      {held && held.stage !== 'connected' && (
        <form onSubmit={rename}>
          <label htmlFor={`${idp.idp_id}-rename`} className="block text-xs text-gray-500 mb-1">{words.organization}, if that isn't the right one</label>
          <div className="flex gap-2">
            <input id={`${idp.idp_id}-rename`} type="text" required value={organization} onChange={e => setOrganization(e.target.value)}
              className="min-w-0 flex-1 border border-gray-300 rounded-lg px-3 py-1.5 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500" />
            <button type="submit" disabled={busy || words.clean(organization) === named} className={BUTTON}>Change</button>
          </div>
        </form>
      )}
    </div>
  )
}

/** A tenant's providers that have to be connected, and adding one it doesn't have. */
export function TenantConnections({ tenantId, onChange }: { tenantId: string; onChange: () => void }) {
  const hatches = useConnectable()
  const [idps, setIdps] = useState<TenantIdp[] | null>(null)
  const [adding, setAdding] = useState<Record<string, Connectable | undefined>>({})
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const load = useCallback(() => idpsApi.list(tenantId).then(setIdps, () => undefined), [tenantId])
  useEffect(() => { load() }, [load])

  if (!idps) return null
  const held = idps.filter(i => i.connection)
  const missing = hatches.filter(h => !held.some(i => i.config.protocol === h.protocol))
  if (held.length === 0 && missing.length === 0) return null

  async function add(e: React.FormEvent, hatch: Hatch, chosen: Connectable) {
    e.preventDefault()
    setSaving(true); setProblem(null)
    try {
      await saveConnectable(tenantId, hatch, chosen)
      setAdding({})
      await load()
      onChange()
    } catch (e: unknown) { setProblem(e instanceof Error ? e.message : 'Failed') } finally { setSaving(false) }
  }

  return (
    <section aria-label="Connected sign-ins" className="space-y-3">
      {held.map(i => <Connection key={i.idp_id} tenantId={tenantId} idp={i} onChange={onChange} />)}
      {missing.map(h => {
        const chosen = adding[h.protocol]
        return (
          <form key={h.protocol} className="space-y-3" onSubmit={e => chosen && add(e, h, chosen)}>
            <ConnectableFields prefix="edit" hatch={h} chosen={chosen}
              onChange={change => setAdding(a => ({ ...a, [h.protocol]: change(a[h.protocol]) }))} />
            {chosen && problem && <p role="alert" className="text-sm text-red-700">{problem}</p>}
            {chosen && <button type="submit" disabled={saving || !chosen.code} className={BUTTON}>{saving ? 'Adding…' : `Add ${wordsFor(h.protocol).name}`}</button>}
          </form>
        )
      })}
    </section>
  )
}
