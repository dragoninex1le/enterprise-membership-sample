// One tenant's hatches: what its people sign in with, on each surface of EMS. Only a platform admin
// changes a tenant's identity providers. A kind that is turned off for every tenant is turned on
// again on Surfaces, not here. A shared provider is linked to here, and changed under Shared providers.
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { idpsApi } from '../api/idps'
import { sharedIdpsApi, type SharedIdp } from '../api/sharedIdps'
import { surfacesApi } from '../api/surfaces'
import type { Surface, TenantIdp, TenantIdpWrite } from '../api/types'
import { IDP_PROVIDERS, IdpFields, detailsOf, protocolLabel, providerOf } from '../components/IdpFields'
import {
  CodesToGive, RolesClaim, STAGES, SharedBadge, SharedOrOwn, entryOf, needsRolesClaim, newEntry, ready, saveIdps, sharedFor, type IdpEntry,
} from '../components/TenantIdps'
import { useManagedTenant } from '../hooks/useManagedTenant'

/** Who comes in on the surfaces that take no identity provider. */
const USED_BY: Record<string, string> = {
  'sample-app:supplier': "Suppliers come in through SupplierLink, once the tenant's own admin links its buyer account on Supplier network.",
}

/** The providers this form can set up that *surface* takes and nobody has turned off. */
const takesOn = (surface: Surface) => (kind: string) =>
  surface.hatches.some(h => h.source === 'identity-provider' && h.name === kind && h.on)
const offeredOn = (surface: Surface) => IDP_PROVIDERS.filter(p => takesOn(surface)(p.id))

/** How many a tenant can have on *surface*, in words, or null when it says nothing. */
function limitsOf({ min_identity_providers: min, max_identity_providers: max }: Surface): string | null {
  if (max !== null && (min ?? 0) === 0) return `Up to ${max}`
  if (max !== null) return `${min} to ${max}`
  return min ? `At least ${min}` : null
}

/** What AI assistants sign in with, on the surface they sign in to. */
const mcpNote = (here: TenantIdp[]) => here.some(i => i.enabled)
  ? "AI assistants sign in with this one. It isn't offered on the web sign-in page. It needs its own client at the provider, with the tenant's /porth/oauth/callback address."
  : "AI assistants sign in with the tenant's main identity provider until one is added here. It needs its own client at the provider, not the web admin's."

const ON = ['On', 'bg-green-100 text-green-700'] as const
const OFF = 'bg-gray-100 text-gray-700'
const REFUSED = 'bg-red-100 text-red-700'
const BUTTON = 'text-xs px-2 py-1 border border-gray-300 rounded hover:bg-gray-100 text-gray-600 disabled:opacity-50'

/** Whether anybody can sign in with *idp*, or why not. */
function stateOf(idp: TenantIdp, surface?: Surface): readonly [string, string] {
  const hatch = surface?.hatches.find(h => h.hatch === `identity-provider:${idp.config.protocol ?? 'oidc'}`)
  if (!hatch) return ['Not accepted here', REFUSED]
  if (!hatch.on) return ['Turned off for every tenant', REFUSED]
  if (!idp.enabled) return idp.shared && idp.hatch_enabled ? ['Off in every tenant', OFF] : ['Off', OFF]
  return idp.connection && idp.connection.stage !== 'connected' ? STAGES[idp.connection.stage] : ON
}

/** Whether the form has the fields for it: not an OpenID Connect provider that is neither of its two. */
const editable = ({ config, shared }: TenantIdp) => !shared && (config.protocol !== 'oidc' || providerOf(config) === 'keycloak')

const asSaved = ({ display_name, description, enabled, shareable, config }: TenantIdp): TenantIdpWrite =>
  ({ display_name, description, enabled, shareable, config })

export default function TenantHatchesPage() {
  const tenantId = useManagedTenant()
  const [surfaces, setSurfaces] = useState<Surface[] | null>(null)
  const [idps, setIdps] = useState<TenantIdp[]>([])
  const [shared, setShared] = useState<SharedIdp[]>([])
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<{ entry: IdpEntry; own: boolean } | null>(null)

  const run = useCallback(async (change?: () => Promise<unknown>) => {
    setBusy(true); setProblem(null)
    try {
      await change?.()
      const [all, its, { shared_idps }] = await Promise.all([surfacesApi.list(), idpsApi.list(tenantId), sharedIdpsApi.list()])
      setSurfaces(all); setIdps(its); setShared(shared_idps)
    } catch (e: unknown) { setProblem(e instanceof Error ? e.message : 'Failed') } finally { setBusy(false) }
  }, [tenantId])
  useEffect(() => { run() }, [run])

  const turn = (idp: TenantIdp) => {
    if (idp.hatch_enabled && !window.confirm(`Turn off ${idp.display_name}? Nobody in ${tenantId} will be able to sign in with it until you turn it on again.`)) return
    const enabled = !idp.hatch_enabled
    const { surface, provider_org_id } = idp.config
    const each = shared.find(s => s.idp_id === idp.provider_id)?.org_per_tenant
    run(() => idp.shared && surface
      ? sharedIdpsApi.link(tenantId, idp.idp_id, { provider: { shared: idp.provider_id }, surface, enabled, ...(each && { provider_org_id }) })
      : idpsApi.put(tenantId, idp.idp_id, { ...asSaved(idp), enabled }))
  }
  const remove = (idp: TenantIdp) => {
    const rest = idp.shared ? 'It stays under Shared providers.' : 'Its settings are deleted.'
    if (!window.confirm(`Remove ${idp.display_name}? Nobody in ${tenantId} will be able to sign in with it. ${rest}`)) return
    run(() => idp.shared ? sharedIdpsApi.unlink(tenantId, idp.idp_id) : idpsApi.remove(tenantId, idp.idp_id))
  }

  const nowhere = idps.filter(i => !surfaces?.some(s => s.id === i.config.surface))
  /** The shared providers *surface* takes that the tenant doesn't use there yet. */
  const linkable = (surface: Surface, here: readonly TenantIdp[]) =>
    sharedFor(shared, surface.id, takesOn(surface)).filter(s => !here.some(i => i.shared && i.provider_id === s.idp_id))
  /** What an Add on *surface* starts with, or none when it takes no more. */
  const addable = (surface: Surface, here: TenantIdp[]): { entry: () => IdpEntry; own: boolean } | undefined => {
    const max = surface.max_identity_providers
    if (max !== null && here.length >= max) return undefined
    const used = here.filter(i => !i.shared).map(i => providerOf(i.config))
    const free = offeredOn(surface).find(p => !used.includes(p.id))
    const on = { id: surface.id, name: surface.display_name }
    if (free) return { entry: () => newEntry(free.id, on), own: true }
    return linkable(surface, here).length === 0 ? undefined
      : { entry: () => ({ ...newEntry(undefined, on), link: { idp: null, org: '' } }), own: false }
  }

  const rows = (some: TenantIdp[], surface?: Surface) => (
    <ul className="divide-y divide-gray-100">
      {some.map(idp => {
        const [says, colours] = stateOf(idp, surface)
        const kind = protocolLabel(idp.config.protocol)
        // Porth refuses taking one away below the surface's minimum: don't offer it.
        const atMinimum = idp.enabled && (surface?.min_identity_providers ?? 0)
          >= some.filter(i => i.enabled).length
        return (
          <li key={idp.idp_id} aria-label={idp.display_name} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
            <div className="min-w-[12rem] flex-1">
              <p className="text-sm font-medium text-gray-900">
                {idp.display_name}{idp.display_name !== kind && <span className="font-normal text-gray-500"> · {kind}</span>}
              </p>
              <p className="text-xs font-mono text-gray-500 break-all">{idp.config.protocol === 'shopify' ? idp.config.provider_org_id : idp.config.issuer}</p>
            </div>
            {idp.shared && <SharedBadge />}
            {idp.primary && <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-indigo-50 text-indigo-700">Main</span>}
            <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${colours}`}>{says}</span>
            <div className="flex gap-2">
              {editable(idp) && <button type="button" className={BUTTON} disabled={busy} onClick={() => setEditing({ entry: entryOf(idp), own: true })}>Edit</button>}
              {!idp.primary && (
                <>
                  {says === ON[0] && !surface?.mcp_sign_in && <button type="button" className={BUTTON} disabled={busy} onClick={() => run(() => idpsApi.setPrimary(tenantId, idp.idp_id))}>Make main</button>}
                  {!atMinimum && <button type="button" className={BUTTON} disabled={busy} onClick={() => turn(idp)}>{idp.hatch_enabled ? 'Turn off' : 'Turn on'}</button>}
                  {!atMinimum && <button type="button" className={`${BUTTON} text-red-600`} disabled={busy} onClick={() => remove(idp)}>Remove</button>}
                </>
              )}
            </div>
          </li>
        )
      })}
    </ul>
  )

  return (
    <div>
      <p className="mb-4 max-w-3xl text-sm text-gray-500">
        What this tenant's people sign in with, on each surface. The main one is first on its sign-in page, and
        can't be turned off or removed until another one is made the main one. A change can take five minutes
        to reach the sign-in page. A shared one is the same for every tenant that uses it: its details are under{' '}
        <Link to="/admin/platform/shared-providers" className="text-indigo-600 hover:underline">Shared providers</Link>.{' '}
        <Link to="/admin/platform/surfaces" className="text-indigo-600 hover:underline">See every surface</Link>
      </p>
      {problem && <div role="alert" className="mb-4 rounded-md bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">{problem}</div>}
      {!surfaces && !problem && <p role="status" className="text-sm text-gray-500">Loading…</p>}
      <div className="space-y-6">
        {surfaces?.map(surface => {
          const here = idps.filter(i => i.config.surface === surface.id)
          const note = surface.mcp_sign_in ? mcpNote(here) : USED_BY[surface.id]
          const add = addable(surface, here)
          const limits = limitsOf(surface)
          return (
            <section key={surface.id} aria-label={surface.display_name} className="bg-white border border-gray-200 rounded-lg">
              <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-gray-200">
                <div>
                  <h2 className="text-base font-semibold text-gray-900">{surface.display_name}</h2>
                  {limits && <p className="text-xs text-gray-500">{limits} identity provider{surface.max_identity_providers === 1 ? '' : 's'}</p>}
                </div>
                {add && (
                  <button type="button" disabled={busy}
                    onClick={() => setEditing({ entry: add.entry(), own: add.own })}
                    className="px-3 py-1.5 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50">+ Add</button>
                )}
              </div>
              {rows(here, surface)}
              {note && <p className="px-4 py-3 text-sm text-gray-500">{note}</p>}
              {here.length === 0 && !note && <p className="px-4 py-3 text-sm text-gray-500">Nothing here yet.</p>}
            </section>
          )
        })}
        {surfaces && nowhere.length > 0 && (
          <section aria-label="On no surface" className="bg-white border border-red-200 rounded-lg">
            <h2 className="px-4 py-3 border-b border-red-200 text-base font-semibold text-gray-900">On no surface</h2>
            {rows(nowhere)}
          </section>
        )}
      </div>
      {editing && surfaces && (() => {
        const { entry, own } = editing
        const on = entry.saved?.config.surface ?? entry.surface?.id
        const surface = surfaces.find(s => s.id === on)
        return (
          <EditHatch key={entry.key} tenantId={tenantId} start={entry} surface={on} own={own}
            shared={surface ? linkable(surface, idps.filter(i => i.config.surface === on)) : []}
            others={idps.filter(i => i.idp_id !== entry.saved?.idp_id)}
            offered={surface ? offeredOn(surface) : IDP_PROVIDERS} onChange={run} onClose={() => setEditing(null)} />
        )
      })()}
    </div>
  )
}

/** Add one, or change one: the same fields and the same save as New Tenant and Edit Tenant. */
function EditHatch({ tenantId, start, surface, own, shared, others, offered, onChange, onClose }: {
  tenantId: string
  start: IdpEntry
  /** The surface it is on, or goes on. */
  surface?: string
  /** Whether it can be the tenant's own, and the shared ones it can be instead. */
  own: boolean
  shared: readonly SharedIdp[]
  /** All the tenant's other providers: saved with it, so a new one's id is free. */
  others: readonly TenantIdp[]
  offered: typeof IDP_PROVIDERS
  onChange: () => void
  onClose: () => void
}) {
  const [entry, setEntry] = useState(start)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [codes, setCodes] = useState<string[]>([])
  const setForm = (fn: (f: IdpEntry['form']) => IdpEntry['form']) => setEntry(e => ({ ...e, form: fn(e.form) }))
  const { label } = detailsOf(entry.form.idp_provider)

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true); setError(null)
    try {
      const toGive = await saveIdps(tenantId, [...others.map(entryOf), entry])
      onChange()
      if (toGive.length > 0) setCodes(toGive)
      else onClose()
    } catch (e: unknown) { setError(e instanceof Error ? e.message : 'Failed') } finally { setSaving(false) }
  }

  if (codes.length > 0) return <CodesToGive title={`${label} was saved`} codes={codes} onClose={onClose} />
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div role="dialog" aria-labelledby="hatch-title" className="bg-white rounded-xl shadow-xl w-full max-w-md p-6 max-h-[90vh] overflow-y-auto">
        <h2 id="hatch-title" className="text-lg font-semibold text-gray-900 mb-4">{start.saved ? `Edit ${start.saved.display_name}` : 'Add an identity provider'}</h2>
        {error && <div role="alert" className="mb-3 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}
        <form onSubmit={save} className="space-y-4">
          <SharedOrOwn prefix="hatch" entry={entry} shared={shared} ownToo={own} onChange={link => setEntry(e => ({ ...e, link }))}>
            <IdpFields prefix="hatch" form={entry.form} setForm={setForm} saved={entry.saved} tenantId={tenantId}
              offered={offered} taken={others.filter(i => i.config.surface === surface && !i.shared).map(i => providerOf(i.config))}
              onConnectionChange={onChange} />
          </SharedOrOwn>
          {needsRolesClaim(entry) && <RolesClaim id="hatch-claim" form={entry.form} setForm={setForm} />}
          <div className="flex justify-end gap-3 pt-2">
            <button type="button" onClick={onClose} className="px-4 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={saving || !ready(entry)} className="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50">
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
