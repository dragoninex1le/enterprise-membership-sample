// Identity providers defined once, for any tenant to use: a support partner's, or one application
// that holds an organization for each tenant (PORTH-669). A platform admin defines them here; a
// tenant is linked to one on its Hatches tab, or in New Tenant. Nothing is copied to the tenant.
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { claimConfigsApi } from '../api/claimConfigs'
import { idpsApi } from '../api/idps'
import { sharedIdpsApi, type CallbackAddresses, type SharedIdp, type SharedIdpUse } from '../api/sharedIdps'
import { surfacesApi } from '../api/surfaces'
import type { Surface, TenantIdp } from '../api/types'
import {
  AddressFields, AudienceField, EMPTY_IDP, HINT, IDP_PROVIDERS, INPUT, LABEL, idpFormOf, idpFromForm, protocolLabel,
  rolesClaimFor, type IdpForm, type IdpProvider,
} from '../components/IdpFields'
import { RolesClaim, freeId } from '../components/TenantIdps'
import { DEFAULT_CLAIM_MAPPING } from '../constants'
import { PLATFORM_TENANT_ID, tenantPagePath } from '../hooks/useManagedTenant'

const BUTTON = 'text-xs px-2 py-1 border border-gray-300 rounded hover:bg-gray-100 text-gray-600 disabled:opacity-50'
const SELECT = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:bg-gray-50'
const message = (e: unknown) => e instanceof Error ? e.message : 'Failed'

/** The kinds that can be shared. A Shopify store is one tenant's. */
const KINDS = IDP_PROVIDERS.filter(p => p.id !== 'shopify')
const takes = (surface: Surface, kind: string) =>
  surface.hatches.some(h => h.hatch === `identity-provider:${kind}` && h.on)

interface Held { shared: SharedIdp[]; own: TenantIdp[]; surfaces: Surface[]; addresses: CallbackAddresses }

export default function SharedProvidersPage() {
  const [held, setHeld] = useState<Held | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<SharedIdp | 'new' | null>(null)
  const [open, setOpen] = useState<Record<string, SharedIdpUse[]>>({})

  const run = useCallback(async (change?: () => Promise<unknown>) => {
    setBusy(true); setProblem(null)
    try {
      await change?.()
      const [{ shared_idps, callback_addresses }, own, surfaces] = await Promise.all(
        [sharedIdpsApi.list(), idpsApi.list(PLATFORM_TENANT_ID), surfacesApi.list()])
      setHeld({ shared: shared_idps, own: own.filter(i => !i.shared && i.config.protocol !== 'shopify'), surfaces, addresses: callback_addresses })
      setOpen({})
    } catch (e: unknown) { setProblem(message(e)) } finally { setBusy(false) }
  }, [])
  useEffect(() => { run() }, [run])

  const surfaceName = (id: string) => held?.surfaces.find(s => s.id === id)?.display_name ?? id

  async function show(idp: SharedIdp) {
    if (open[idp.idp_id]) { setOpen(all => Object.fromEntries(Object.entries(all).filter(([id]) => id !== idp.idp_id))); return }
    setProblem(null)
    try {
      const { used_by } = await sharedIdpsApi.get(idp.idp_id)
      setOpen(all => ({ ...all, [idp.idp_id]: used_by }))
    } catch (e: unknown) { setProblem(message(e)) }
  }

  async function remove(idp: SharedIdp) {
    setProblem(null)
    try {
      const tenants = [...new Set((await sharedIdpsApi.get(idp.idp_id)).used_by.map(u => u.tenant_id))]
      const who = tenants.length > 0
        ? `It is removed from ${tenants.join(', ')}. People who sign in with it are signed out, and can't come back in with it.`
        : 'No tenant uses it.'
      if (!window.confirm(`Delete ${idp.display_name}?\n\n${who}`)) return
      await run(() => sharedIdpsApi.remove(idp.idp_id))
    } catch (e: unknown) { setProblem(message(e)) }
  }

  function share(idp: TenantIdp) {
    if (!window.confirm(`Share ${idp.display_name}? The platform goes on signing in with it, and you can link tenants to it too.`)) return
    run(() => sharedIdpsApi.put(idp.idp_id, { display_name: idp.display_name, description: idp.description, enabled: idp.enabled }))
  }

  return (
    <div>
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">Shared providers</h1>
        <button type="button" disabled={!held || busy} onClick={() => setEditing('new')}
          className="px-4 py-2 bg-indigo-600 text-white text-sm rounded-lg hover:bg-indigo-700 disabled:opacity-50">+ Add</button>
      </div>
      <p className="mt-1 mb-6 max-w-3xl text-sm text-gray-500">
        An identity provider that any tenant can use, such as a support partner's. It lets nobody in until you link a
        tenant to it, on that tenant's Hatches tab. A change here reaches every tenant that uses it, in about five minutes.
      </p>
      {problem && <div role="alert" className="mb-4 rounded-md bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">{problem}</div>}
      {!held && !problem && <p role="status" className="text-sm text-gray-500">Loading…</p>}
      {held && (
        <div className="space-y-6">
          <ul className="bg-white border border-gray-200 rounded-lg divide-y divide-gray-100">
            {held.shared.length === 0 && <li className="px-4 py-3 text-sm text-gray-500">None yet.</li>}
            {held.shared.map(idp => (
              <li key={idp.idp_id} aria-label={idp.display_name} className="px-4 py-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <div className="min-w-[12rem] flex-1">
                    <p className="text-sm font-medium text-gray-900">
                      {idp.display_name}<span className="font-normal text-gray-500"> · {protocolLabel(idp.config.protocol)}</span>
                    </p>
                    {idp.description && <p className="text-xs text-gray-500">{idp.description}</p>}
                    <p className="text-xs text-gray-500">For {idp.surfaces.map(surfaceName).join(', ') || 'no surface yet'}</p>
                  </div>
                  <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${idp.enabled ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-700'}`}>{idp.enabled ? 'On' : 'Off'}</span>
                  <div className="flex gap-2">
                    <button type="button" className={BUTTON} disabled={busy || idp.hatches === 0} aria-expanded={!!open[idp.idp_id]} onClick={() => show(idp)}>
                      {idp.hatches === 0 ? 'Not used' : `Used on ${idp.hatches} hatch${idp.hatches === 1 ? '' : 'es'}`}
                    </button>
                    <button type="button" className={BUTTON} disabled={busy} onClick={() => setEditing(idp)}>Edit</button>
                    <button type="button" className={`${BUTTON} text-red-600`} disabled={busy} onClick={() => remove(idp)}>Delete</button>
                  </div>
                </div>
                {open[idp.idp_id] && (
                  <ul aria-label={`Where ${idp.display_name} is used`} className="mt-2 space-y-1 text-xs text-gray-600">
                    {open[idp.idp_id].map(u => (
                      <li key={`${u.tenant_id}/${u.hatch_id}`}>
                        {u.tenant_id === PLATFORM_TENANT_ID ? u.tenant_id
                          : <Link to={tenantPagePath(u.tenant_id, 'hatches')} className="font-mono text-indigo-600 hover:underline">{u.tenant_id}</Link>}
                        {' '}· {surfaceName(u.surface)}{u.primary && ' · its main one'}{!u.enabled && ' · off'}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
          {held.own.length > 0 && (
            <section aria-label="The platform's own" className="bg-white border border-gray-200 rounded-lg">
              <h2 className="px-4 pt-3 text-base font-semibold text-gray-900">The platform's own</h2>
              <p className="px-4 pb-3 text-sm text-gray-500">Only platform admins sign in with these now. Share one to use it for support in tenants too.</p>
              <ul className="divide-y divide-gray-100 border-t border-gray-100">
                {held.own.map(idp => (
                  <li key={idp.idp_id} className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-gray-900">
                    <span>{idp.display_name}<span className="text-gray-500"> · {protocolLabel(idp.config.protocol)}</span></span>
                    <button type="button" className={BUTTON} disabled={busy} onClick={() => share(idp)}>Share</button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
      {editing && held && (
        <EditShared saved={editing === 'new' ? undefined : editing} surfaces={held.surfaces} addresses={held.addresses}
          taken={[...held.shared, ...held.own].map(i => i.idp_id)}
          onSaved={() => { setEditing(null); run() }} onClose={() => setEditing(null)} />
      )}
    </div>
  )
}

/** Where a provider's people belong there: nowhere in particular, one organization, or each tenant's own. */
type Organization = 'none' | 'one' | 'each'
interface Client { id: string; secret: string }

/** What a saved provider's claim mapping reads roles from, if it is of the kind this form makes. */
function rolesSource(mapping: Record<string, unknown>): string | null {
  const fields = Array.isArray(mapping.fields) ? mapping.fields as Record<string, unknown>[] : []
  const source = fields.find(f => f.name === 'roles')?.source
  return typeof source === 'string' ? source : null
}

function EditShared({ saved, surfaces, addresses, taken, onSaved, onClose }: {
  saved?: SharedIdp
  surfaces: readonly Surface[]
  addresses: CallbackAddresses
  /** The ids that are used already, one of which a new provider must not take. */
  taken: string[]
  onSaved: () => void
  onClose: () => void
}) {
  const [name, setName] = useState(saved?.display_name ?? '')
  const [description, setDescription] = useState(saved?.description ?? '')
  const [enabled, setEnabled] = useState(saved?.enabled ?? true)
  const [form, setForm] = useState<IdpForm>(() => idpFormOf(saved?.config))
  const [org, setOrg] = useState<Organization>(saved?.org_per_tenant ? 'each' : saved?.config.provider_org_id ? 'one' : 'none')
  const [clients, setClients] = useState<Record<string, Client>>(() => Object.fromEntries((saved?.surfaces ?? []).map(s =>
    [s, { id: saved?.clients[s]?.client_id ?? saved?.config.client_id ?? '', secret: '' }])))
  // Its mapping as it is saved: undefined until read, and null when the form can't show it.
  const [mapping, setMapping] = useState<Record<string, unknown> | null | undefined>(saved ? undefined : DEFAULT_CLAIM_MAPPING)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!saved) return
    let live = true
    claimConfigsApi.getLatest(saved.tenant_id, saved.idp_id).then(
      ({ mapping_source }) => {
        const source = rolesSource(mapping_source)
        if (!live) return
        setMapping(source === null ? null : mapping_source)
        if (source !== null) setForm(f => ({ ...f, roles_claim: source }))
      },
      (e: { status?: number }) => { if (live) setMapping(e.status === 404 ? DEFAULT_CLAIM_MAPPING : null) })
    return () => { live = false }
  }, [saved])

  const kind = form.idp_provider
  const auth0 = kind === 'auth0'
  const shown = surfaces.filter(s => takes(s, kind) || saved?.surfaces.includes(s.id))
  const served = shown.filter(s => clients[s.id]?.id.trim())
  const setClient = (surface: string, change: Partial<Client>) =>
    setClients(all => ({ ...all, [surface]: { ...{ id: '', secret: '' }, ...all[surface], ...change } }))
  const hasSecret = (surface: string) => saved?.config.surface === surface
    ? saved.client_secret_set : saved?.clients[surface]?.client_secret_set

  async function save(e: React.FormEvent) {
    e.preventDefault()
    // The first client is the provider's own one; it stays that while it has one.
    const first = served.find(s => s.id === saved?.config.surface) ?? served[0]
    if (!first) { setError('Give it a client for at least one surface.'); return }
    setSaving(true); setError(null)
    const secret = (surface: string) => clients[surface].secret ? { client_secret: clients[surface].secret } : {}
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
    try {
      const now = await sharedIdpsApi.put(saved?.idp_id ?? freeId(slug || kind, [...taken]), {
        display_name: name.trim(), description: description.trim(), enabled, org_per_tenant: org === 'each',
        config: {
          ...idpFromForm({ ...form, idp_client_id: clients[first.id].id.trim(), idp_org_id: org === 'one' ? form.idp_org_id : '' }, saved?.config),
          surface: first.id,
        },
        ...secret(first.id),
        clients: Object.fromEntries(served.filter(s => s !== first).map(s => [s.id, {
          client_id: clients[s.id].id.trim(), ...secret(s.id),
          ...(saved?.clients[s.id]?.audience && { audience: saved.clients[s.id].audience ?? undefined }),
        }])),
      })
      const source = form.roles_claim?.trim()
      if (mapping && (!saved || mapping === DEFAULT_CLAIM_MAPPING || (source && source !== rolesSource(mapping)))) {
        const fields = (mapping.fields as Record<string, unknown>[]).map(f =>
          f.name === 'roles' ? { ...f, source: source || rolesClaimFor(form) } : f)
        await claimConfigsApi.create({ tenant_id: now.tenant_id, idp_id: now.idp_id, mapping_source: { ...mapping, fields } })
      }
      onSaved()
    } catch (e: unknown) { setError(message(e)) } finally { setSaving(false) }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div role="dialog" aria-labelledby="shared-title" className="bg-white rounded-xl shadow-xl w-full max-w-lg p-6 max-h-[90vh] overflow-y-auto">
        <h2 id="shared-title" className="text-lg font-semibold text-gray-900 mb-4">{saved ? `Edit ${saved.display_name}` : 'Add a shared provider'}</h2>
        {error && <div role="alert" className="mb-3 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}
        <form onSubmit={save} className="space-y-4">
          <div>
            <label htmlFor="shared-name" className={LABEL}>Name</label>
            <input id="shared-name" type="text" required maxLength={100} value={name} onChange={e => setName(e.target.value)} className={SELECT} />
            <p className={HINT}>People see this on the sign-in page of every tenant that uses it.</p>
          </div>
          <div>
            <label htmlFor="shared-description" className={LABEL}>Description <span className="text-gray-400 font-normal">(optional)</span></label>
            <input id="shared-description" type="text" maxLength={500} value={description} onChange={e => setDescription(e.target.value)} className={SELECT} />
          </div>
          <div>
            <label htmlFor="shared-kind" className={LABEL}>Identity Provider</label>
            <select id="shared-kind" value={kind} disabled={!!saved} className={SELECT}
              onChange={e => { setForm({ ...EMPTY_IDP, idp_provider: e.target.value as IdpProvider }); setClients({}) }}>
              {KINDS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </div>
          <AddressFields prefix="shared" form={form} setForm={setForm} />
          <AudienceField prefix="shared" form={form} setForm={setForm} />

          <fieldset className="space-y-3 border-t border-gray-100 pt-4">
            <legend className="sr-only">Clients</legend>
            <p className="text-sm text-gray-600">It needs a client of its own at the provider for each surface people come in to. Leave out the ones it isn't for.</p>
            {shown.map(s => (
              <div key={s.id} role="group" aria-label={s.display_name} className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor={`shared-cid-${s.id}`} className={LABEL}>{s.display_name} client ID</label>
                  <input id={`shared-cid-${s.id}`} type="text" value={clients[s.id]?.id ?? ''} onChange={e => setClient(s.id, { id: e.target.value })} className={INPUT} />
                </div>
                <div>
                  <label htmlFor={`shared-secret-${s.id}`} className={LABEL}>Client secret</label>
                  <input id={`shared-secret-${s.id}`} type="password" autoComplete="new-password" value={clients[s.id]?.secret ?? ''}
                    placeholder={hasSecret(s.id) ? 'Saved' : 'Only if it has one'} onChange={e => setClient(s.id, { secret: e.target.value })} className={INPUT} />
                </div>
              </div>
            ))}
            {shown.length === 0 && <p className="text-sm text-red-700">No surface takes this kind of provider.</p>}
          </fieldset>

          <div className="border-t border-gray-100 pt-4">
            <label htmlFor="shared-org" className={LABEL}>Organization at the provider</label>
            <select id="shared-org" value={org} onChange={e => setOrg(e.target.value as Organization)} className={SELECT}>
              <option value="none">None: anyone it signs in</option>
              <option value="one">One, for everybody</option>
              <option value="each">Each tenant has its own</option>
            </select>
            {org === 'each' && <p className={HINT}>You name it when you link a tenant.</p>}
          </div>
          {org === 'one' && (
            <div>
              <label htmlFor="shared-org-id" className={LABEL}>{auth0 ? 'Auth0 Organization ID' : 'Organization alias'}</label>
              <input id="shared-org-id" type="text" required value={form.idp_org_id} className={INPUT}
                onChange={e => setForm(f => ({ ...f, idp_org_id: e.target.value }))}
                {...(auth0 && { placeholder: 'org_…', pattern: 'org_[A-Za-z0-9]+', title: 'An Auth0 Organization ID, e.g. org_AbC123' })} />
              <p className={HINT}>Only its members can sign in, to any tenant.</p>
            </div>
          )}

          {mapping === undefined && <p role="status" className="text-sm text-gray-500">Loading its claim mapping…</p>}
          {mapping === null && <p className="text-sm text-gray-500">Its claim mapping was not made here, or can't be read, so it isn't shown. Saving leaves it as it is.</p>}
          {mapping && <RolesClaim id="shared-claim" form={form} setForm={setForm} />}
          <p className={HINT}>Each tenant's own roles decide what these people can do there. Somebody whose role names match none of them can sign in, and do nothing.</p>

          {(addresses.browser || addresses.mcp) && (
            <div className="rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
              <p>Register these callback addresses at the provider:</p>
              <p className="mt-1 font-mono break-all">{addresses.browser}</p>
              <p className="font-mono break-all">{addresses.mcp} <span className="font-sans">(AI assistants)</span></p>
            </div>
          )}
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} /> On. Turning it off stops new sign-ins with it, in every tenant.
          </label>
          <div className="flex justify-end gap-3 pt-2">
            <button type="button" onClick={onClose} className="px-4 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={saving || mapping === undefined} className="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50">
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
