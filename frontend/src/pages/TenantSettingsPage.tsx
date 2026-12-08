// One tenant's settings, as a platform admin sees them (Porth's /tenants/{id}/settings). Each
// setting's platform-level read and write permissions apply, from Porth's tenant settings
// catalogue: some a platform admin may set (billing.plan), some only read (approvals.threshold),
// and some only the platform sees at all (billing.credit_limit, support.notes).
import { useMemo } from 'react'
import { useParams } from 'react-router-dom'
import { platformSettingsApi } from '../api/settings'
import TenantSettingsTable from '../components/TenantSettingsTable'

export default function TenantSettingsPage() {
  const { tenantId = '' } = useParams()
  const source = useMemo(() => platformSettingsApi(tenantId), [tenantId])

  return (
    <TenantSettingsTable
      source={source}
      empty={
        <p className="text-sm text-gray-600">
          No setting of this tenant is readable at platform level with your permissions (View Tenants' Settings).
        </p>
      }
    />
  )
}
