// Tenant settings — this tenant's own settings, at tenant level (lambdas/sample_app/routers/settings.py).
// Which settings exist, and which permission reads and which changes each, is Porth's tenant
// settings catalogue (deploy/sample-app/permissions.json `tenant_settings`): this page shows what
// the signed-in user may read and offers to change what they may change.
//
// settings.read and settings.write sit behind the `tenant-settings` feature. Until a platform
// admin turns it on, only settings declared under other permissions (approvals.threshold) show.
import { useHasRole } from '../hooks/useRoles'
import { PLATFORM_ADMIN } from '../constants'
import { settingsApi } from '../api/settings'
import TenantSettingsTable from '../components/TenantSettingsTable'

export default function SettingsPage() {
  const isPlatformAdmin = useHasRole(PLATFORM_ADMIN)

  if (isPlatformAdmin) {
    return (
      <div className="rounded-lg border border-gray-200 bg-white p-5 mb-6">
        <h1 className="text-xl font-semibold">Tenant settings</h1>
        <p className="mt-2 text-sm text-gray-600">
          A platform admin reads and changes a tenant's settings from that tenant's Settings tab, where each
          setting's platform permissions apply.
        </p>
      </div>
    )
  }

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-gray-900">Tenant settings</h1>
        <p className="mt-1 text-sm text-gray-500">
          This tenant's own settings, as far as your permissions reach. No other tenant can read them. A sensitive
          value is encrypted under this tenant's own key and shown masked until you reveal it.
        </p>
      </div>
      <TenantSettingsTable
        source={settingsApi}
        empty={
          <p className="text-sm text-gray-600">
            There are no settings you can see. Most are behind the <em>Tenant settings</em> feature, which a
            platform admin turns on from the tenant's Features tab; sign in again about five minutes after that to
            pick it up.
          </p>
        }
      />
    </div>
  )
}
