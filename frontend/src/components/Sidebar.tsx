import { NavLink, useMatch, useSearchParams } from 'react-router-dom'
import { useHasRole } from '../hooks/useRoles'
import { usePorthContext } from '../context/PorthContext'
import { siteName } from '../hooks/useTenantConfig'
import { PLATFORM_ADMIN, SAMPLE_ROLES } from '../constants'
import { TENANT_PAGE, tenantPagePath } from '../hooks/useManagedTenant'

const { TENANT_ADMIN, VIEWER, AR_CLERK, AP_CLERK, CONTROLLER } = SAMPLE_ROLES

const linkClass = ({ isActive }: { isActive: boolean }) =>
  `flex items-center gap-2 px-3 py-2 rounded-md text-sm transition-colors ${
    isActive ? 'bg-indigo-50 text-indigo-700 font-medium' : 'text-gray-600 hover:bg-gray-100'
  }`

const sectionLabel = (label: string) => (
  <div className="pt-4 pb-1 px-3 text-xs font-semibold text-gray-400 uppercase tracking-wider">
    {label}
  </div>
)

export default function Sidebar() {
  const isPlatformAdmin = useHasRole(PLATFORM_ADMIN)
  const isTenantAdmin = useHasRole(TENANT_ADMIN)
  const { currentUser, tenantConfig } = usePorthContext()
  const [searchParams] = useSearchParams()
  // A tenant admin's tenant is their own. A platform admin's is the one whose page they are on -
  // never their own as a fallback, which made the platform tenant look like the one being managed.
  const tenantId = searchParams.get('tenantId') ?? currentUser?.porthUser.tenant_id ?? ''
  const managing = useMatch(TENANT_PAGE)?.params.tenantId ?? ''

  const canSeeAR = useHasRole(AR_CLERK, CONTROLLER, TENANT_ADMIN)
  const canSeeAP = useHasRole(AP_CLERK, CONTROLLER, TENANT_ADMIN)
  const canSeeApprovals = useHasRole(CONTROLLER, TENANT_ADMIN)
  const canSeeTemplates = useHasRole(VIEWER, AR_CLERK, AP_CLERK, CONTROLLER, TENANT_ADMIN)
  const canSeeGlossary = useHasRole(VIEWER, AR_CLERK, AP_CLERK, CONTROLLER, TENANT_ADMIN)
  const canSeeExpenses = useHasRole(VIEWER, AR_CLERK, AP_CLERK, CONTROLLER, TENANT_ADMIN)

  return (
    <nav className="w-56 bg-white border-r border-gray-200 flex flex-col py-4 shrink-0">
      <div className="px-4 mb-6">
        <span className="text-lg font-bold text-indigo-600">{siteName(tenantConfig.tenantId)}</span>
      </div>
      <div className="flex-1 px-2 space-y-1">
        {isPlatformAdmin ? (
          <>
            {sectionLabel('Platform Admin')}
            <NavLink to="/admin/platform/tenants" className={linkClass}>
              <span>🏢</span>Tenants
            </NavLink>
            <NavLink to="/admin/platform/surfaces" className={linkClass}>
              <span>🚪</span>Surfaces
            </NavLink>
            <NavLink to="/admin/platform/shared-providers" className={linkClass}>
              <span>🔗</span>Shared providers
            </NavLink>
            <NavLink to="/admin/tenant/approver-groups" className={linkClass}>
              <span>📖</span>Approver groups
            </NavLink>
            {/* The platform tenant's own groups: the graveyard, and any it creates. */}
            <NavLink to="/admin/tenant/groups" className={linkClass}>
              <span>👥</span>Groups
            </NavLink>

            {managing && (
              <>
                {sectionLabel('Managing Tenant')}
                <div className="px-3 py-1">
                  <p className="text-xs text-indigo-600 font-mono truncate" title={managing}>{managing}</p>
                </div>
                <NavLink to={tenantPagePath(managing, 'roles')} className={linkClass}>
                  <span>🎭</span>Roles
                </NavLink>
                <NavLink to={tenantPagePath(managing, 'claim-mapping')} className={linkClass}>
                  <span>🗒️</span>Claim Mapping
                </NavLink>
                <NavLink to={tenantPagePath(managing, 'hatches')} className={linkClass}>
                  <span>🔑</span>Hatches
                </NavLink>
              </>
            )}
          </>
        ) : (
          <>
            {/* Functional areas — visible to all non-platform-admin roles that have access */}
            {sectionLabel('Main')}
            <NavLink to="/dashboard" className={linkClass}>
              <span>📊</span>Dashboard
            </NavLink>
            {canSeeAR && (
              <NavLink to="/ar" className={linkClass}>
                <span>📥</span>Accounts Receivable
              </NavLink>
            )}
            {canSeeAP && (
              <NavLink to="/ap" className={linkClass}>
                <span>📤</span>Accounts Payable
              </NavLink>
            )}
            {canSeeApprovals && (
              <NavLink to="/approvals" className={linkClass}>
                <span>✅</span>Approvals
              </NavLink>
            )}
            {canSeeTemplates && (
              <NavLink to="/templates" className={linkClass}>
                <span>🧾</span>Invoice templates
              </NavLink>
            )}
            {canSeeGlossary && (
              <NavLink to="/glossary" className={linkClass}>
                <span>📖</span>Glossary
              </NavLink>
            )}
            {canSeeExpenses && (
              <NavLink to="/expenses" className={linkClass}>
                <span>💳</span>Expenses
              </NavLink>
            )}

            {/* Tenant admin tools — only shown to tenant-admins */}
            {isTenantAdmin && (
              <>
                {sectionLabel('Tenant Admin')}
                {tenantId && (
                  <div className="px-3 py-1">
                    <p className="text-xs text-indigo-600 font-mono truncate" title={tenantId}>{tenantId}</p>
                  </div>
                )}
                <NavLink to={`/admin/tenant/roles${tenantId ? `?tenantId=${tenantId}` : ''}`} className={linkClass}>
                  <span>🎭</span>Roles
                </NavLink>
                <NavLink to={`/admin/tenant/claim-config${tenantId ? `?tenantId=${tenantId}` : ''}`} className={linkClass}>
                  <span>🗒️</span>Claim Mapping
                </NavLink>
                <NavLink to="/admin/tenant/groups" className={linkClass}>
                  <span>👥</span>Groups
                </NavLink>
                <NavLink to="/admin/tenant/approver-groups" className={linkClass}>
                  <span>📖</span>Approver groups
                </NavLink>
                <NavLink to="/admin/tenant/suppliers" className={linkClass}>
                  <span>🤝</span>Supplier network
                </NavLink>
              </>
            )}
          </>
        )}
      </div>
    </nav>
  )
}
