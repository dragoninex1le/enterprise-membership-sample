// A new tenant, start to finish. A tenant is only usable once it has a way to sign
// in, an admin role and, for an identity provider that sends roles, a claim mapping:
// without the mapping the token's roles resolve to nothing and nobody can log in, not
// even its admin. So all of it is collected here, and nothing is created until the last
// step.
//
// Auth0, Keycloak and Shopify are the same kind of thing here: pick one, fill in what it
// asks for (TenantIdps.tsx). A tenant can have more than one. Any of them can be a shared
// provider instead, which only has to be picked: it has its own claim mapping already.
//
// Porth has no organization without a tenant. POST /organizations/ creates an
// org and its first tenant together, and PUT /tenants/ adds a tenant to an org
// that already exists (PORTH-197).
import { useState } from 'react'
import { organizationsApi } from '../api/organizations'
import { tenantsApi } from '../api/tenants'
import { SAMPLE_ROLES } from '../constants'
import { detailsOf } from './IdpFields'
import { CodesToGive, IdpList, RolesClaim, isShared, nameOf, newEntry, ready, saveIdps, type IdpEntry } from './TenantIdps'
import type { Organization, TenantTier } from '../api/types'

const TIERS: readonly TenantTier[] = ['production', 'staging', 'development', 'sandbox']
const STEPS = ['Organization', 'Tenant', 'Identity provider', 'Roles'] as const

/** The Organization choice that creates a new org along with the tenant. */
const NEW_ORG = '__new__'

const INPUT = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500'
const LABEL = 'block text-sm font-medium text-gray-700 mb-1'
const HINT = 'mt-1 text-xs text-gray-400'

interface WizardForm {
  org_id: string; org_name: string; org_slug: string
  tenant_id: string; display_name: string; tenant_tier: TenantTier
  admin_role_source_key: string
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : 'Failed'
}

export default function NewTenantWizard({ orgs, initialOrgId, onClose }: {
  orgs: Organization[]
  initialOrgId: string
  /** Called when the wizard closes, with a warning if it left a tenant unfinished. */
  onClose: (warning: string | null) => void
}) {
  const [step, setStep] = useState(0)
  const [form, setForm] = useState<WizardForm>({
    org_id: initialOrgId, org_name: '', org_slug: '', tenant_id: '', display_name: '',
    tenant_tier: 'production', admin_role_source_key: 'tenant-admin',
  })
  const [idps, setIdps] = useState<IdpEntry[]>(() => [newEntry()])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A retry saves the providers again, which does no harm, but never creates the tenant
  // twice; and once there is a tenant its details are fixed.
  const [tenantMade, setTenantMade] = useState(false)
  const [codes, setCodes] = useState<string[]>([])
  const withClaim = idps.filter(e => !isShared(e) && detailsOf(e.form.idp_provider).rolesInToken)
  const shared = idps.filter(isShared)
  const withShopify = idps.length > withClaim.length + shared.length

  function next(e: React.FormEvent) {
    e.preventDefault()
    setStep(s => s + 1)
  }

  async function create(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true); setError(null)
    let made = tenantMade
    const tenant = {
      tenant_id: form.tenant_id.trim(), display_name: form.display_name, tenant_tier: form.tenant_tier,
      admin_role_source_key: form.admin_role_source_key.trim(),
    }
    try {
      if (!made) {
        if (form.org_id === NEW_ORG) {
          await organizationsApi.create({ name: form.org_name, slug: form.org_slug, tenant })
        } else {
          await tenantsApi.create({ ...tenant, org_id: form.org_id })
        }
        made = true
        setTenantMade(true)
      }
      const toGive = await saveIdps(tenant.tenant_id, idps)
      if (toGive.length > 0) setCodes(toGive)
      else onClose(null)
    } catch (e: unknown) {
      setError(made
        ? `${tenant.tenant_id} was created, but ${message(e)}. Retry to finish it.`
        : `The tenant was not created: ${message(e)}`)
    } finally {
      setSaving(false)
    }
  }

  function cancel() {
    onClose(tenantMade
      ? `${form.tenant_id.trim()} was created, but its identity provider is not set up, so nobody can log in to it. Use Edit and Manage to finish it.`
      : null)
  }

  const navigation = (
    <div className="flex justify-between gap-3 pt-2">
      <button type="button" onClick={cancel} className="px-4 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50">Cancel</button>
      <div className="flex gap-3">
        {step > 0 && !tenantMade && (
          <button type="button" onClick={() => setStep(s => s - 1)} disabled={saving} className="px-4 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50">Back</button>
        )}
        {step < STEPS.length - 1
          ? <button type="submit" disabled={step === 2 && !idps.every(ready)} className="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50">Next</button>
          : <button type="submit" disabled={saving} className="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50">
              {saving ? 'Creating…' : tenantMade ? 'Retry' : 'Create'}
            </button>}
      </div>
    </div>
  )

  if (codes.length > 0) {
    return <CodesToGive title={`${form.display_name} was created`} codes={codes} onClose={() => onClose(null)} />
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6 max-h-[90vh] overflow-y-auto">
        <h2 className="text-lg font-semibold text-gray-900 mb-1">New Tenant</h2>
        <p className="text-xs text-gray-400 mb-4">Step {step + 1} of {STEPS.length}: {STEPS[step]}</p>
        {error && <div role="alert" className="mb-3 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}

        {step === 0 && (
          <form onSubmit={next} className="space-y-4">
            <div>
              <label htmlFor="nt-org" className={LABEL}>Organization</label>
              <select id="nt-org" required value={form.org_id}
                onChange={e => setForm(f => ({ ...f, org_id: e.target.value }))} className={INPUT}>
                <option value="">Select an organization…</option>
                {orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
                <option value={NEW_ORG}>+ New organization…</option>
              </select>
            </div>
            {form.org_id === NEW_ORG && (
              <>
                <div>
                  <label htmlFor="nt-org-name" className={LABEL}>Organization Name</label>
                  <input id="nt-org-name" type="text" required value={form.org_name}
                    onChange={e => setForm(f => ({ ...f, org_name: e.target.value }))} className={INPUT} />
                </div>
                <div>
                  <label htmlFor="nt-org-slug" className={LABEL}>Slug</label>
                  <input id="nt-org-slug" type="text" required value={form.org_slug}
                    onChange={e => setForm(f => ({ ...f, org_slug: e.target.value }))}
                    placeholder="e.g. acme" className={`${INPUT} font-mono`} />
                </div>
              </>
            )}
            {navigation}
          </form>
        )}

        {step === 1 && (
          <form onSubmit={next} className="space-y-4">
            <div>
              <label htmlFor="nt-tid" className={LABEL}>Tenant ID</label>
              <input id="nt-tid" type="text" required value={form.tenant_id}
                onChange={e => setForm(f => ({ ...f, tenant_id: e.target.value }))}
                placeholder="e.g. acme-prod" className={`${INPUT} font-mono`} />
              <p className={HINT}>Cannot be changed after creation.</p>
            </div>
            <div>
              <label htmlFor="nt-dn" className={LABEL}>Display Name</label>
              <input id="nt-dn" type="text" required value={form.display_name}
                onChange={e => setForm(f => ({ ...f, display_name: e.target.value }))} className={INPUT} />
            </div>
            <div>
              <label htmlFor="nt-env" className={LABEL}>Tenant Tier</label>
              <select id="nt-env" value={form.tenant_tier}
                onChange={e => setForm(f => ({ ...f, tenant_tier: e.target.value as TenantTier }))} className={INPUT}>
                {TIERS.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
              <p className={HINT}>A label on the tenant — not the environment it lives in, which comes from the host.</p>
            </div>
            {navigation}
          </form>
        )}

        {step === 2 && (
          <form onSubmit={next} className="space-y-4">
            <IdpList prefix="nt" entries={idps} setEntries={setIdps} />
            {navigation}
          </form>
        )}

        {step === 3 && (
          <form onSubmit={create} className="space-y-4">
            <p className="text-sm text-gray-600">Without {withClaim.length > 0 ? 'these' : 'this'}, nobody can log in to this tenant, not even its admin.</p>
            {withClaim.map((entry, n) => (
              <RolesClaim key={entry.key} id={n === 0 ? 'nt-claim' : `nt-claim${n + 1}`} form={entry.form}
                label={withClaim.length > 1 ? `Roles Claim (${detailsOf(entry.form.idp_provider).label})` : undefined}
                setForm={fn => setIdps(all => all.map(e => e.key === entry.key ? { ...e, form: fn(e.form) } : e))} />
            ))}
            <div>
              <label htmlFor="nt-arsk" className={LABEL}>Admin Role Value</label>
              <input id="nt-arsk" type="text" required value={form.admin_role_source_key} disabled={tenantMade}
                onChange={e => setForm(f => ({ ...f, admin_role_source_key: e.target.value }))}
                placeholder="e.g. tenant-admin" className={`${INPUT} font-mono`} />
              {withClaim.length > 0 && <p className={HINT}>The value in that claim that makes someone this tenant's admin. Your identity provider must send it for them.</p>}
              {shared.length > 0 && <p className={HINT}>For {shared.map(nameOf).join(' and ')}, the role name it gives people who are to be this tenant's admins. Its claim mapping is under Shared providers.</p>}
              {withShopify && <p className={HINT}>EMS's Shopify app gives its admins <span className="font-mono">{SAMPLE_ROLES.TENANT_ADMIN}</span>. With any other value here, nobody who signs in through it is an admin.</p>}
            </div>
            {navigation}
          </form>
        )}
      </div>
    </div>
  )
}
