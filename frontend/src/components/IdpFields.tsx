// One of a tenant's identity providers, whichever it is: pick it, and fill in what it asks for.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ROLES_NAMESPACE } from '../constants'
import { idpsApi } from '../api/idps'
import type { TenantIdp, TenantIdpConfig } from '../api/types'
import { ConnectionState, GiveCode } from './IdpConnection'

/** The identity providers a tenant can have. A new one is a row here, its fields below and a
 * case in `idpFromForm`.
 *
 * `rolesInToken`: its token says what roles a person has, so it has a claim to map. Shopify's
 * doesn't: they are kept in EMS's Shopify app. */
export type IdpProvider = 'auth0' | 'keycloak' | 'shopify'
export const IDP_PROVIDERS: readonly { id: IdpProvider; label: string; rolesInToken: boolean }[] = [
  { id: 'auth0', label: 'Auth0', rolesInToken: true },
  { id: 'keycloak', label: 'Keycloak', rolesInToken: true },
  { id: 'shopify', label: 'Shopify', rolesInToken: false },
]
export const detailsOf = (provider: IdpProvider) => IDP_PROVIDERS.find(p => p.id === provider)!

/** What a type of provider is called, whether or not this form can set one up. */
export const protocolLabel = (protocol = 'oidc') =>
  IDP_PROVIDERS.find(p => p.id === protocol)?.label ?? (protocol === 'oidc' ? 'OpenID Connect' : protocol)

/** The providers a tenant can be given now: not one a platform admin has turned off. Every one
 * until Porth has said, or if it can't: it refuses the save itself. */
export function useOffered(): typeof IDP_PROVIDERS {
  const [protocols, setProtocols] = useState<string[]>([])
  useEffect(() => {
    let live = true
    idpsApi.hatches().then(all => {
      if (live) setProtocols(all.filter(h => h.surface === WEB_ADMIN_SURFACE).map(h => h.protocol))
    }, () => undefined)
    return () => { live = false }
  }, [])
  return useMemo(() => protocols.length === 0 ? IDP_PROVIDERS : IDP_PROVIDERS.filter(p => protocols.includes(p.id)), [protocols])
}

export interface IdpForm {
  idp_provider: IdpProvider; idp_domain: string; idp_realm: string
  idp_client_id: string; idp_audience: string
  /** The tenant's organization at the provider: an Auth0 organization, a Keycloak alias, a Shopify store. */
  idp_org_id: string
  /** null until an admin edits it, so it follows the provider and audience. */
  roles_claim: string | null
  /** The code that connects a Shopify store; empty until Porth has made one. */
  code: string
}

export const EMPTY_IDP: IdpForm = {
  idp_provider: 'auth0', idp_domain: '', idp_realm: '', idp_client_id: '', idp_audience: '', idp_org_id: '',
  roles_claim: null, code: '',
}

/** The surface a tenant's provider signs people in to unless it already names one: the
 * web admin. The admin area in deploy/sample-app/permissions.json. */
export const WEB_ADMIN_SURFACE = 'sample-app:admin'

/** Where this provider's tokens normally carry roles: what a new tenant's claim mapping starts from.
 *
 * Auth0 namespaces custom claims, and EMS's convention is <audience>/roles (PORTH-591).
 * Keycloak puts realm roles in realm_access.roles, which Porth resolves as a dotted path.
 */
export function rolesClaimFor(f: IdpForm): string {
  if (f.idp_provider === 'keycloak') return 'realm_access.roles'
  const audience = f.idp_audience.trim().replace(/\/+$/, '')
  return audience ? `${audience}/roles` : ROLES_NAMESPACE
}

/** The Auth0 domain an operator typed, reduced to the host it names. */
function hostOf(domain: string): string {
  return domain.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
}

/** The store an operator typed, as Porth names it: `acme`, `acme.myshopify.com` or its admin address. */
function storeOf(typed: string): string {
  const t = typed.trim().toLowerCase().replace(/^https?:\/\//, '')
  const name = t.match(/^admin\.shopify\.com\/store\/([^/?#]+)/)?.[1] ?? t.replace(/[/?#].*$/, '')
  return name && !name.includes('.') ? `${name}.myshopify.com` : name
}

/** The Keycloak server address an operator typed, with its scheme and no trailing slash. */
function serverOf(address: string): string {
  const a = address.trim().replace(/\/+$/, '')
  return /^https?:\/\//.test(a) ? a : `https://${a}`
}

/** Porth's neutral OIDC config, built from the form's fields for the chosen provider.
 *
 * Porth replaced `{ provider, domain }` with `{ issuer, jwks_uri, client_id,
 * protocol }` (PORTH-488/S5) and ignores fields it does not know. The old body
 * therefore lost its IdP silently and the create failed 422 on the fields that
 * were missing.
 *
 * `protocol` is not optional in practice: the server defaults it to "oidc",
 * which would store an Auth0 tenant as generic OIDC without the authorize and
 * token endpoints its login needs. The create would succeed; the first login
 * would not. `issuer` keeps its trailing slash — it has to equal the token's
 * `iss`, and Auth0 issues `https://{domain}/`.
 *
 * `provider_org_id` is what makes a tenant login a TENANT login. Porth's auth
 * proxy maps the host a user logs in at to this id and sends it to Auth0 as the
 * organization; resolution then keys on (issuer, client_id, provider_org_id).
 * Left empty on a tenant that shares its Auth0 app with the platform tenant, the
 * login is unscoped and resolves to platform.
 *
 * Keycloak is generic OIDC to Porth, which composes nothing for "oidc", so all
 * four addresses are spelled out from the server and realm.
 *
 * A Shopify store fixes its own addresses, so Porth fills those in from the store.
 *
 * `base` is the tenant's existing config when editing. A save replaces the whole
 * config, so fields this form never shows are carried over rather than wiped by
 * an edit to the audience. Not across a change of provider: the old provider's
 * endpoints would be wrong for the new one. Its surface is kept whichever
 * provider it is: that is where the tenant's people come in. A new one goes on *surface*.
 */
export function idpFromForm(f: IdpForm, base?: TenantIdpConfig, surface = WEB_ADMIN_SURFACE): TenantIdpConfig {
  const kept = base && providerOf(base) === f.idp_provider ? base : undefined
  const shared = {
    client_id: f.idp_client_id, audience: f.idp_audience || undefined,
    surface: base?.surface ?? surface,
  }
  switch (f.idp_provider) {
    case 'auth0': {
      const host = hostOf(f.idp_domain)
      return {
        ...kept, ...shared,
        protocol: 'auth0',
        issuer: `https://${host}/`,
        jwks_uri: `https://${host}/.well-known/jwks.json`,
        provider_org_id: f.idp_org_id.trim() || undefined,
      }
    }
    case 'keycloak': {
      const issuer = `${serverOf(f.idp_domain)}/realms/${f.idp_realm.trim()}`
      return {
        ...kept, ...shared,
        // PORTH-669: the provider type. Porth signs this tenant in through
        // Keycloak itself, asks for the organization as scope
        // organization:<alias> and reads it back from the `organization` claim.
        protocol: 'keycloak',
        issuer,
        jwks_uri: `${issuer}/protocol/openid-connect/certs`,
        authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
        token_endpoint: `${issuer}/protocol/openid-connect/token`,
        end_session_endpoint: `${issuer}/protocol/openid-connect/logout`,
        revocation_endpoint: `${issuer}/protocol/openid-connect/revoke`,
        provider_org_id: f.idp_org_id.trim() || undefined,
      }
    }
    case 'shopify':
      return {
        protocol: 'shopify', client_id: f.idp_client_id, surface: shared.surface,
        provider_org_id: storeOf(f.idp_org_id),
      }
  }
}

/** Whether saving *f* over *saved* leaves a store that somebody has to connect. */
export function needsCode(f: IdpForm, saved?: TenantIdp): boolean {
  if (f.idp_provider !== 'shopify') return false
  return saved?.config.protocol !== 'shopify' || storeOf(f.idp_org_id) !== saved.config.provider_org_id
}

/** Which provider a stored config belongs to: its provider type, or — for a
 * Keycloak tenant saved as generic "oidc" before PORTH-669 — an issuer ending in a realm. */
export function providerOf(cfg?: TenantIdpConfig): IdpProvider {
  if (cfg?.protocol === 'keycloak' || cfg?.protocol === 'shopify') return cfg.protocol
  return cfg?.protocol !== 'auth0' && /\/realms\/[^/]+\/?$/.test(cfg?.issuer ?? '') ? 'keycloak' : 'auth0'
}

/** The form's fields for a stored config, when editing. */
export function idpFormOf(cfg?: TenantIdpConfig): IdpForm {
  const provider = providerOf(cfg)
  const [server, realm] = provider === 'keycloak' ? (cfg?.issuer ?? '').replace(/\/$/, '').split('/realms/') : ['', '']
  return {
    ...EMPTY_IDP,
    idp_provider: provider,
    idp_domain: provider === 'keycloak' ? server : domainOf(cfg),
    idp_realm: realm,
    idp_client_id: cfg?.client_id ?? '',
    idp_audience: cfg?.audience ?? '',
    idp_org_id: cfg?.provider_org_id ?? '',
  }
}

/** The domain to show when editing: the issuer's host, or a pre-PORTH-488 record's `domain`. */
function domainOf(cfg?: TenantIdpConfig): string {
  if (!cfg) return ''
  try {
    if (cfg.issuer) return new URL(cfg.issuer).host
  } catch {
    // not a URL — fall through to the legacy field
  }
  return (cfg as unknown as { domain?: string }).domain ?? ''
}

export const INPUT = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:bg-gray-50 disabled:text-gray-500'
export const LABEL = 'block text-sm font-medium text-gray-700 mb-1'
export const HINT = 'mt-1 text-xs text-gray-400'

type Change = (fn: (f: IdpForm) => IdpForm) => void

/** One identity provider. `taken` are the providers the tenant's other ones are already. */
export function IdpFields({ prefix, form, setForm, saved, tenantId, offered, taken = [], onConnectionChange }: {
  prefix: string
  form: IdpForm
  setForm: Change
  /** The provider as it is saved, when editing one. */
  saved?: TenantIdp
  tenantId?: string
  offered: typeof IDP_PROVIDERS
  taken?: readonly IdpProvider[]
  onConnectionChange?: () => void
}) {
  /** Another provider starts empty: the last one's details would be wrong for it. */
  function choose(provider: IdpProvider) {
    setForm(() => saved && providerOf(saved.config) === provider
      ? idpFormOf(saved.config) : { ...EMPTY_IDP, idp_provider: provider })
  }
  // A new one starts as Auth0 before Porth has said that Auth0 is turned off.
  const instead = saved || offered.some(p => p.id === form.idp_provider)
    ? undefined : offered.find(p => !taken.includes(p.id))?.id
  useEffect(() => {
    if (instead) choose(instead)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instead])
  return (
    <div className="border-t border-gray-100 pt-4 space-y-3">
      <div>
        <label htmlFor={`${prefix}-provider`} className={LABEL}>Identity Provider</label>
        <select id={`${prefix}-provider`} value={form.idp_provider}
          onChange={e => choose(e.target.value as IdpProvider)}
          className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
          {IDP_PROVIDERS.filter(p => p.id === form.idp_provider || (offered.includes(p) && !taken.includes(p.id)))
            .map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
      </div>
      {form.idp_provider === 'shopify'
        ? <ShopifyFields prefix={prefix} form={form} setForm={setForm} tenantId={tenantId} onConnectionChange={onConnectionChange}
            saved={saved?.config.protocol === 'shopify' ? saved : undefined} />
        : <ClientFields prefix={prefix} form={form} setForm={setForm} />}
    </div>
  )
}

/** Auth0 and Keycloak: where it is. */
export function AddressFields({ prefix, form, setForm }: { prefix: string; form: IdpForm; setForm: Change }) {
  const keycloak = form.idp_provider === 'keycloak'
  return (
    <>
      <div>
        <label htmlFor={`${prefix}-domain`} className={LABEL}>{keycloak ? 'Server URL' : 'Domain'}</label>
        <input id={`${prefix}-domain`} type="text" required value={form.idp_domain}
          onChange={e => setForm(f => ({ ...f, idp_domain: e.target.value }))}
          placeholder={keycloak ? 'https://keycloak.example.com' : 'your-tenant.auth0.com'}
          className={INPUT} />
      </div>
      {keycloak && (
        <div>
          <label htmlFor={`${prefix}-realm`} className={LABEL}>Realm</label>
          <input id={`${prefix}-realm`} type="text" required value={form.idp_realm}
            onChange={e => setForm(f => ({ ...f, idp_realm: e.target.value }))}
            className={INPUT} />
        </div>
      )}
    </>
  )
}

export function AudienceField({ prefix, form, setForm }: { prefix: string; form: IdpForm; setForm: Change }) {
  return (
    <div>
      <label htmlFor={`${prefix}-aud`} className={LABEL}>Audience <span className="text-gray-400 font-normal">(optional)</span></label>
      <input id={`${prefix}-aud`} type="text" value={form.idp_audience}
        onChange={e => setForm(f => ({ ...f, idp_audience: e.target.value }))}
        placeholder="https://your-api.example.com"
        className={INPUT} />
    </div>
  )
}

/** Auth0 and Keycloak: where it is, and the client registered there. */
function ClientFields({ prefix, form, setForm }: { prefix: string; form: IdpForm; setForm: Change }) {
  const keycloak = form.idp_provider === 'keycloak'
  return (
    <>
      <AddressFields prefix={prefix} form={form} setForm={setForm} />
      <div>
        <label htmlFor={`${prefix}-cid`} className={LABEL}>Client ID</label>
        <input id={`${prefix}-cid`} type="text" required value={form.idp_client_id}
          onChange={e => setForm(f => ({ ...f, idp_client_id: e.target.value }))}
          className={INPUT} />
      </div>
      <AudienceField prefix={prefix} form={form} setForm={setForm} />
      {keycloak && (
        <div>
          <label htmlFor={`${prefix}-idp-org`} className={LABEL}>Organization alias</label>
          <input id={`${prefix}-idp-org`} type="text" value={form.idp_org_id}
            onChange={e => setForm(f => ({ ...f, idp_org_id: e.target.value }))}
            className={INPUT} />
          <p className={HINT}>The Keycloak organization this tenant's users belong to. Logins are scoped to it, and a token for any other organization is refused.</p>
        </div>
      )}
      {!keycloak && (
        <div>
          <label htmlFor={`${prefix}-idp-org`} className={LABEL}>Auth0 Organization ID</label>
          <input id={`${prefix}-idp-org`} type="text" value={form.idp_org_id}
            onChange={e => setForm(f => ({ ...f, idp_org_id: e.target.value }))}
            placeholder="org_…"
            pattern="org_[A-Za-z0-9]+"
            title="An Auth0 Organization ID, e.g. org_AbC123"
            className={INPUT} />
          <p className={HINT}>Needed when this Auth0 app is shared with other tenants. Without it, logging in at this tenant's address lands in the platform tenant.</p>
        </div>
      )}
    </>
  )
}

/** Shopify: the store, and the code that connects it. The app is the environment's own, so
 * Porth says which it is rather than an admin typing its client id. */
function ShopifyFields({ prefix, form, setForm, saved, tenantId, onConnectionChange }: {
  prefix: string; form: IdpForm; setForm: Change; saved?: TenantIdp; tenantId?: string; onConnectionChange?: () => void
}) {
  const [apps, setApps] = useState<string[]>([])
  const [problem, setProblem] = useState<string | null>(null)
  const [connected, setConnected] = useState(saved?.connection?.stage === 'connected')
  const fresh = !saved

  const prepare = useCallback(async () => {
    setProblem(null)
    try {
      const hatch = (await idpsApi.hatches()).find(h => h.protocol === 'shopify' && h.surface === WEB_ADMIN_SURFACE)
      const found = hatch?.client_ids ?? []
      setApps(found)
      if (found.length === 0) { setProblem('This environment has no Shopify app yet.'); return }
      const { code } = await idpsApi.newCode()
      setForm(f => f.idp_provider === 'shopify'
        ? { ...f, idp_client_id: f.idp_client_id || found[0], code: f.code || code } : f)
    } catch (e: unknown) {
      setProblem(`No code could be made: ${e instanceof Error ? e.message : 'failed'}`)
    }
    // setForm is a new function at every render of the form, and only ever does the same thing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => { if (fresh && !form.code) prepare() }, [fresh, form.code, prepare])

  return (
    <>
      <div>
        <label htmlFor={`${prefix}-idp-org`} className={LABEL}>Store name</label>
        <input id={`${prefix}-idp-org`} type="text" required value={form.idp_org_id} disabled={connected}
          onChange={e => setForm(f => ({ ...f, idp_org_id: e.target.value }))}
          placeholder="acme or acme.myshopify.com" className={INPUT} />
        {saved && <p className={HINT}>{connected ? 'Disconnect it to name another store.' : 'Naming another store makes a new code.'}</p>}
      </div>
      {apps.length > 1 && (
        <div>
          <label htmlFor={`${prefix}-cid`} className={LABEL}>Shopify app</label>
          <select id={`${prefix}-cid`} value={form.idp_client_id}
            onChange={e => setForm(f => ({ ...f, idp_client_id: e.target.value }))} className={INPUT}>
            {apps.map(app => <option key={app} value={app}>{app}</option>)}
          </select>
        </div>
      )}
      {problem && <p role="alert" className="text-sm text-red-700">{problem}</p>}
      {fresh && form.code && (
        <>
          <GiveCode code={form.code} />
          <p className={HINT}>It works once you have saved this.</p>
        </>
      )}
      {fresh && !form.code && !problem && <p role="status" className="text-xs text-gray-500">Making a code…</p>}
      {saved && tenantId && (
        <ConnectionState tenantId={tenantId} idpId={saved.idp_id}
          onStage={stage => setConnected(stage === 'connected')} onChange={onConnectionChange} />
      )}
    </>
  )
}
