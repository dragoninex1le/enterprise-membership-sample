// An organisation, then one of its tenants, for a platform admin (PORTH-766, 787).
import { useEffect, useState } from 'react'
import { tenantsApi } from '../api/tenants'
import type { Organization, Tenant } from '../api/types'

export interface PickedTenant { org: string; tenant: string }

export const NO_TENANT: PickedTenant = { org: '', tenant: '' }

/** Two selects. Choosing another organisation clears the tenant. */
export function TenantPicker({ orgs, value, onChange, className }: {
  orgs: Organization[]; value: PickedTenant; className: string
  onChange: (picked: PickedTenant) => void
}) {
  const [tenants, setTenants] = useState<Tenant[]>([])

  useEffect(() => {
    let current = true
    setTenants([])
    if (value.org) {
      tenantsApi.listByOrg(value.org)
        .then(found => { if (current) setTenants(found) })
        .catch(() => { if (current) setTenants([]) })
    }
    return () => { current = false }
  }, [value.org])

  return (
    <>
      <label className="text-xs text-gray-500">Organisation
        <select aria-label="Organisation" value={value.org} className={`${className} block`}
          onChange={e => onChange({ org: e.target.value, tenant: '' })}>
          <option value="">Choose…</option>
          {orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
      </label>
      <label className="text-xs text-gray-500">Tenant
        <select aria-label="Tenant" value={value.tenant} disabled={!value.org} className={`${className} block`}
          onChange={e => onChange({ org: value.org, tenant: e.target.value })}>
          <option value="">Choose…</option>
          {tenants.map(t => <option key={t.tenant_id} value={t.tenant_id}>{t.display_name || t.tenant_id}</option>)}
        </select>
      </label>
    </>
  )
}
