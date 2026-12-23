// A tenant's identity providers: the same list, the same fields and the same save whether
// they are being chosen for a new tenant or edited, and whichever providers they are.
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { claimConfigsApi } from '../api/claimConfigs'
import { idpsApi } from '../api/idps'
import { sharedIdpsApi, type SharedIdp } from '../api/sharedIdps'
import type { Tenant, TenantIdp } from '../api/types'
import { DEFAULT_CLAIM_MAPPING } from '../constants'
import { GiveCode } from './IdpConnection'
import {
  EMPTY_IDP, HINT, INPUT, IdpFields, LABEL, WEB_ADMIN_SURFACE, detailsOf, idpFormOf, idpFromForm, needsCode,
  protocolLabel, providerOf, rolesClaimFor, useOffered, type IdpForm,
} from './IdpFields'

/** One provider on the form: as it is filled in, and as it is saved if it is. A new one goes
 * on *surface*, the web admin unless it says, and its name says which surface that is. */
export interface IdpEntry {
  key: number; form: IdpForm; saved?: TenantIdp
  surface?: { id: string; name: string }
  /** For a new one that is to be a shared provider instead: which, once it is picked, and the
   * tenant's organization at it, where each tenant has its own. `form` is not used then. */
  link?: { idp: SharedIdp | null; org: string }
}

let keys = 0
export const newEntry = (provider = EMPTY_IDP.idp_provider, surface?: IdpEntry['surface']): IdpEntry =>
  ({ key: ++keys, form: { ...EMPTY_IDP, idp_provider: provider }, surface })
export const entryOf = (saved: TenantIdp): IdpEntry => ({ key: ++keys, form: idpFormOf(saved.config), saved })

/** Whether *entry* is a shared provider: only which one it is belongs to the tenant. */
export const isShared = ({ link, saved }: IdpEntry) => link !== undefined || saved?.shared === true

/** What to call *entry* in a message or a heading. */
export const nameOf = ({ form, saved, link }: IdpEntry): string =>
  (saved?.shared ? saved.display_name : link?.idp?.display_name) ?? detailsOf(form.idp_provider).label

/** Whether saving *entry* gives its provider a roles claim: one it has not had a mapping for. */
export function needsRolesClaim(entry: IdpEntry): boolean {
  const { form, saved } = entry
  return !isShared(entry) && detailsOf(form.idp_provider).rolesInToken
    && (!saved || providerOf(saved.config) !== form.idp_provider)
}

/** Whether *entry* can be saved: a Shopify store needs a code to give its owner. */
export function ready(entry: IdpEntry): boolean {
  const { form, saved, link } = entry
  if (isShared(entry)) return saved !== undefined || link?.idp != null
  return form.idp_provider !== 'shopify' || saved?.config.protocol === 'shopify' || form.code !== ''
}

const mustConnect = (entry: IdpEntry) => !isShared(entry) && needsCode(entry.form, entry.saved)

const changed = ({ form, saved }: IdpEntry) =>
  !saved || (!saved.shared && JSON.stringify(form) !== JSON.stringify(idpFormOf(saved.config)))

/** Save *entry* on a tenant, if anything about it changed. Answers the code to give out,
 * when it now has to be connected. Saving the same thing again does no harm, so a failure
 * is put right by saving again. */
async function saveIdp(tenantId: string, entry: IdpEntry, ids: string[]): Promise<string | null> {
  const { form, saved, link } = entry
  if (!changed(entry)) return null
  if (link) {
    if (!link.idp) throw new Error('no shared provider is chosen')
    await sharedIdpsApi.link(tenantId, freeId(link.idp.idp_id, ids), {
      provider: { shared: link.idp.idp_id }, surface: entry.surface?.id ?? WEB_ADMIN_SURFACE,
      ...(link.idp.org_per_tenant && { provider_org_id: link.org.trim() }),
    })
    return null
  }
  const { label } = detailsOf(form.idp_provider)
  const sameKind = saved && providerOf(saved.config) === form.idp_provider
  const code = needsCode(form, saved) ? form.code || (await idpsApi.newCode()).code : null
  const idpId = saved?.idp_id ?? freeId(form.idp_provider, ids)
  await idpsApi.put(tenantId, idpId, {
    display_name: sameKind ? saved.display_name : entry.surface ? `${label} · ${entry.surface.name}` : label,
    ...(saved && { description: saved.description, enabled: saved.enabled, shareable: saved.shareable }),
    config: idpFromForm(form, saved?.config, entry.surface?.id),
    ...(code && { connection_code: code }),
  })
  if (needsRolesClaim(entry)) {
    const source = (form.roles_claim ?? rolesClaimFor(form)).trim()
    await claimConfigsApi.create({
      tenant_id: tenantId, idp_id: idpId,
      mapping_source: { ...DEFAULT_CLAIM_MAPPING, fields: DEFAULT_CLAIM_MAPPING.fields.map(f => ({ ...f, source })) },
    })
  }
  return code
}

/** `auth0`, or `auth0-2` where there is an `auth0` already. The one it answers is taken. */
export function freeId(wanted: string, ids: string[]): string {
  let id = wanted
  for (let n = 2; ids.includes(id); n++) id = `${wanted}-${n}`
  ids.push(id)
  return id
}

/** Save every one of a tenant's providers. Answers the codes to give out.
 *
 * One that still has to be connected goes last: a tenant's first provider is the main one on
 * its sign-in page, and nobody can use that one yet. */
export async function saveIdps(tenantId: string, entries: readonly IdpEntry[]): Promise<string[]> {
  const ids = entries.flatMap(e => e.saved ? [e.saved.idp_id] : [])
  const order = [...entries].sort((a, b) => Number(mustConnect(a)) - Number(mustConnect(b)))
  const codes: string[] = []
  for (const entry of order) {
    try {
      const code = await saveIdp(tenantId, entry, ids)
      if (code) codes.push(code)
    } catch (e: unknown) {
      throw new Error(`${nameOf(entry)} is not set up: ${e instanceof Error ? e.message : 'failed'}`)
    }
  }
  return codes
}

/** The shared providers a tenant can be linked to on *surface*: on, with a client for it, and of
 * a kind it takes. */
export const sharedFor = (all: readonly SharedIdp[], surface: string, takes: (protocol: string) => boolean) =>
  all.filter(s => s.enabled && s.surfaces.includes(surface) && takes(s.config.protocol ?? 'oidc'))

/** Those for the web admin, for a form that is not about one surface. None until Porth has said. */
function useShared(): SharedIdp[] {
  const [shared, setShared] = useState<SharedIdp[]>([])
  useEffect(() => {
    let live = true
    Promise.all([sharedIdpsApi.list(), idpsApi.hatches()]).then(([{ shared_idps }, hatches]) => {
      const takes = (protocol: string) => hatches.some(h => h.surface === WEB_ADMIN_SURFACE && h.protocol === protocol)
      if (live) setShared(sharedFor(shared_idps, WEB_ADMIN_SURFACE, takes))
    }).catch(() => undefined)
    return () => { live = false }
  }, [])
  return shared
}

/** What a new one is: a shared provider, picked here, or the tenant's own, with *children* to ask
 * for its details. Nothing to choose where there are no shared providers, or no room for its own. */
export function SharedOrOwn({ prefix, entry, shared, ownToo = true, onChange, children }: {
  prefix: string
  entry: IdpEntry
  shared: readonly SharedIdp[]
  ownToo?: boolean
  onChange: (link: IdpEntry['link']) => void
  children: React.ReactNode
}) {
  const { link } = entry
  if (entry.saved || (shared.length === 0 && !link)) return <>{children}</>
  const pick = (id: string) => onChange({ idp: shared.find(s => s.idp_id === id) ?? null, org: '' })
  const auth0 = link?.idp?.config.protocol === 'auth0'
  return (
    <div className="space-y-3">
      {ownToo && (
        <fieldset className="flex gap-6 text-sm text-gray-700">
          <legend className="sr-only">Whose provider</legend>
          <label className="flex items-center gap-2">
            <input type="radio" name={`${prefix}-whose`} checked={!link} onChange={() => onChange(undefined)} /> This tenant's own
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name={`${prefix}-whose`} checked={!!link} onChange={() => onChange({ idp: null, org: '' })} /> A shared provider
          </label>
        </fieldset>
      )}
      {!link ? children : (
        <>
          <div>
            <label htmlFor={`${prefix}-shared`} className={LABEL}>Shared provider</label>
            <select id={`${prefix}-shared`} required value={link.idp?.idp_id ?? ''} onChange={e => pick(e.target.value)}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
              <option value="">Select one…</option>
              {shared.map(s => <option key={s.idp_id} value={s.idp_id}>{s.display_name} ({protocolLabel(s.config.protocol)})</option>)}
            </select>
            <p className={HINT}>{link.idp?.description || 'Its details are kept under Shared providers, and are the same for every tenant that uses it.'}</p>
          </div>
          {link.idp?.org_per_tenant && (
            <div>
              <label htmlFor={`${prefix}-shared-org`} className={LABEL}>{auth0 ? 'Auth0 Organization ID' : 'Organization alias'}</label>
              <input id={`${prefix}-shared-org`} type="text" required value={link.org}
                onChange={e => onChange({ ...link, org: e.target.value })} className={INPUT}
                {...(auth0 && { placeholder: 'org_…', pattern: 'org_[A-Za-z0-9]+', title: 'An Auth0 Organization ID, e.g. org_AbC123' })} />
              <p className={HINT}>This tenant's own organization at the provider. No other tenant can name the same one.</p>
            </div>
          )}
        </>
      )}
    </div>
  )
}

const BUTTON = 'px-3 py-1.5 text-sm border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50'

/** The providers as blocks of the same fields, and adding another. */
export function IdpList({ prefix, entries, setEntries, tenantId, withRolesClaim = false, onConnectionChange }: {
  prefix: string
  entries: readonly IdpEntry[]
  setEntries: (fn: (all: IdpEntry[]) => IdpEntry[]) => void
  tenantId?: string
  /** Ask for a roles claim here, for a form with nowhere else to ask for it. */
  withRolesClaim?: boolean
  onConnectionChange?: () => void
}) {
  const used = entries.filter(e => !isShared(e)).map(e => e.form.idp_provider)
  const linked = entries.map(e => e.link?.idp?.idp_id ?? (e.saved?.shared ? e.saved.provider_id : ''))
  const offered = useOffered()
  const shared = useShared()
  const unlinked = shared.filter(s => !linked.includes(s.idp_id))
  const free = offered.find(p => !used.includes(p.id))
  const set = (key: number, fn: (f: IdpForm) => IdpForm) =>
    setEntries(all => all.map(e => e.key === key ? { ...e, form: fn(e.form) } : e))
  return (
    <div className="space-y-4">
      {entries.map((entry, n) => {
        const id = n === 0 ? prefix : `${prefix}${n + 1}`
        const label = nameOf(entry)
        return (
          <section key={entry.key} aria-label={`${label} identity provider`} className="space-y-3">
            {entry.saved?.shared ? <SharedHere idp={entry.saved} /> : (
              <SharedOrOwn prefix={id} entry={entry} shared={shared.filter(s => s === entry.link?.idp || unlinked.includes(s))}
                ownToo={!entry.link || !!free}
                onChange={link => setEntries(all => all.map(e => e.key !== entry.key ? e
                  : { ...e, link, ...(!link && free && { form: { ...EMPTY_IDP, idp_provider: free.id } }) }))}>
                <IdpFields prefix={id} form={entry.form} saved={entry.saved} tenantId={tenantId} offered={offered} taken={used}
                  setForm={fn => set(entry.key, fn)} onConnectionChange={onConnectionChange} />
              </SharedOrOwn>
            )}
            {withRolesClaim && needsRolesClaim(entry) && (
              <RolesClaim id={`${id}-claim`} form={entry.form} setForm={fn => set(entry.key, fn)} />
            )}
            {!entry.saved && entries.length > 1 && (
              <button type="button" className={BUTTON}
                onClick={() => setEntries(all => all.filter(e => e.key !== entry.key))}>Remove {label}</button>
            )}
          </section>
        )
      })}
      {(free || unlinked.length > 0) && (
        <button type="button" className="text-sm text-indigo-600 hover:underline"
          onClick={() => setEntries(all => [...all, free ? newEntry(free.id) : { ...newEntry(), link: { idp: null, org: '' } }])}>
          + Add another identity provider
        </button>
      )}
    </div>
  )
}

/** A shared provider the tenant is linked to already: changed elsewhere, for every tenant at once. */
function SharedHere({ idp }: { idp: TenantIdp }) {
  return (
    <div className="border-t border-gray-100 pt-4">
      <p className="text-sm font-medium text-gray-900">{idp.display_name} <SharedBadge /></p>
      <p className={HINT}>
        Its details are kept under <Link to="/admin/platform/shared-providers" className="text-indigo-600 hover:underline">Shared providers</Link>. This tenant's link to it is on its Hatches tab.
      </p>
    </div>
  )
}

export const SharedBadge = () =>
  <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-purple-50 text-purple-700">Shared</span>

/** Where a provider's token says what roles a person has. */
export function RolesClaim({ id, form, setForm, label = 'Roles Claim' }: {
  id: string; form: IdpForm; setForm: (fn: (f: IdpForm) => IdpForm) => void; label?: string
}) {
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-gray-700 mb-1">{label}</label>
      <input id={id} type="text" required value={form.roles_claim ?? rolesClaimFor(form)}
        onChange={e => setForm(f => ({ ...f, roles_claim: e.target.value }))}
        className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500" />
      <p className="mt-1 text-xs text-gray-400">The claim in your identity provider's token that lists the user's roles.</p>
    </div>
  )
}

/** What to do next, once something saved has to be connected. */
export function CodesToGive({ title, codes, onClose }: { title: string; codes: readonly string[]; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div role="dialog" aria-labelledby="codes-title" className="bg-white rounded-xl shadow-xl w-full max-w-md p-6 space-y-4">
        <h2 id="codes-title" className="text-lg font-semibold text-gray-900">{title}</h2>
        {codes.map(code => <GiveCode key={code} code={code} />)}
        <p className="text-xs text-gray-500">You can see the code again under Edit, until it is used or runs out.</p>
        <div className="flex justify-end">
          <button type="button" onClick={onClose} className="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">Done</button>
        </div>
      </div>
    </div>
  )
}

const READY = 'bg-blue-100 text-blue-700'
/** How far one that has to be connected has got, and the colours that say so. */
export const STAGES = {
  connected: ['Connected', READY],
  waiting: ['Waiting', 'bg-amber-100 text-amber-800'],
  expired: ['Code ran out', 'bg-red-100 text-red-700'],
  no_code: ['Not connected', 'bg-gray-100 text-gray-700'],
} as const

/** A tenant's providers by name, in the tenants list. Pressing one opens the tenant. */
export function IdpBadges({ tenant, onOpen }: { tenant: Tenant; onOpen: () => void }) {
  const [idps, setIdps] = useState<TenantIdp[] | null>(null)
  useEffect(() => {
    let live = true
    idpsApi.list(tenant.tenant_id).then(all => { if (live) setIdps(all) }, () => undefined)
    return () => { live = false }
    // The list is read again after a save, which is when the tenant is a new object.
  }, [tenant])
  if (idps === null) return null
  if (idps.length === 0) return <span className="text-gray-300 text-xs">—</span>
  return <>{idps.map(({ idp_id, display_name, shared, config, connection, enabled }) => {
    const [says, colours] = !enabled ? ['Off', STAGES.no_code[1]] : connection ? STAGES[connection.stage] : [null, READY]
    return (
      <button key={idp_id} type="button" onClick={onOpen}
        className={`px-2 py-0.5 rounded-full whitespace-nowrap text-xs font-medium hover:underline ${colours}`}>
        {shared ? display_name : detailsOf(providerOf(config)).label}{says && `: ${says}`}
      </button>
    )
  })}</>
}
