import { Link, Navigate } from 'react-router-dom'
import { useAuth } from '@estyn/porth-admin/auth'
// PORTH-654: Porth's logout navigation on the API host. Auth0 refuses a tenant UI
// origin as a logout return without organisation context, which signoutRedirect sends.
import { signOutThroughPorth } from '../lib/signInRefusal'
import { useIsSignInReturn } from '../lib/signInReturn'
import { usePorthContext } from '../context/PorthContext'
import { siteName } from '../hooks/useTenantConfig'
import { useHasRole } from '../hooks/useRoles'
import { DASHBOARD_ROLES, PLATFORM_ADMIN } from '../constants'

const KEYCLOAK_ROLES = 'realm_access.roles'

export default function UnauthorizedPage() {
  const { isAuthenticated, user } = useAuth()
  const { currentUser, userError, tenantConfig } = usePorthContext()

  const isPlatformAdmin = useHasRole(PLATFORM_ADMIN)
  const hasHome = useHasRole(...DASHBOARD_ROLES)
  const signInReturn = useIsSignInReturn()

  // Roles claim as resolved server-side and passed through on the session
  // profile. The browser never sees a JWT under the BFF (ADR-Z9), so this
  // reads from `user.claims`, not a decoded token. Auth0's is the install's
  // namespace ({audience}/roles) from useTenantConfig — a hardcoded key here
  // once showed https://porth.io/roles on an install whose real namespace is
  // https://porth.ems.estynsoftware.io/roles, which is actively misleading when
  // the thing being debugged IS the namespace. Keycloak's is realm_access.roles
  // (PORTH-791): reading only Auth0's said "missing" for everyone from Keycloak.
  const namespace = tenantConfig?.rolesNamespace ?? ''
  const realmRoles = (user?.claims?.realm_access as { roles?: string[] } | undefined)?.roles
  const rolesClaim = realmRoles ? KEYCLOAK_ROLES : namespace
  const jwtRolesClaim: string[] = realmRoles ?? (namespace ? (user?.claims?.[namespace] as string[]) : undefined) ?? []
  // Set when they signed in with Shopify, which sends no roles: they are held in the store's
  // EMS app, so there is no claim to show and none to look for.
  const shop = user?.claims?.shop as string | undefined
  const noRoles = currentUser?.roles.length === 0
  const site = siteName(tenantConfig.tenantId)

  // PORTH-791. This page has its own address, so a session can end on it: whoever signs in next was
  // refused nothing yet, and someone signed out needs the sign-in screen, which / shows.
  if (!isAuthenticated || (signInReturn && hasHome)) return <Navigate to="/" replace />

  return (
    <div className="flex h-screen items-center justify-center bg-gray-50 p-6">
      <div className="w-full max-w-lg">
        {/* ── Error header ───────────────────────────────────────────── */}
        <div className="text-center mb-6">
          <p className="text-4xl font-bold text-gray-300 mb-2">403</p>
          <h1 className="text-lg font-semibold text-gray-900 mb-1">Access denied</h1>
          {noRoles ? (
            <>
              <p className="text-sm text-gray-500">
                You're signed in, but you have no role in {tenantConfig.tenantId}, so there's nothing you can open.
              </p>
              <p className="text-sm text-gray-500 mt-2">
                {shop
                  ? `Your role is chosen in the ${site} app in ${shop}'s Shopify admin, and ${tenantConfig.tenantId} must have a role with exactly the same name. Ask an administrator to check both, then sign in again.`
                  : 'Ask an administrator to give you one, then sign in again.'}
              </p>
            </>
          ) : (
            <p className="text-sm text-gray-500">
              Your account doesn't have permission to open this page.
            </p>
          )}
        </div>

        {/* ── Debug panel ────────────────────────────────────────────── */}
        {isAuthenticated && (
          <div className="bg-white border border-gray-200 rounded-lg p-4 mb-6 text-left text-xs font-mono space-y-3">
            <p className="text-gray-400 uppercase tracking-wide text-[10px] font-sans font-semibold">
              Auth debug
            </p>

            <div>
              <span className="text-gray-500">Session sub: </span>
              <span className="text-gray-900">{user?.sub ?? '—'}</span>
            </div>

            <div>
              <span className="text-gray-500">Session email: </span>
              <span className="text-gray-900">{user?.email ?? '—'}</span>
            </div>

            {shop ? (
              <div>
                <span className="text-gray-500">Roles come from: </span>
                <span className="text-gray-900">the {site} app in {shop}</span>
              </div>
            ) : jwtRolesClaim.length > 0 ? (
              <div>
                <span className="text-gray-500">JWT roles claim </span>
                <span className="text-gray-400">({rolesClaim}): </span>
                <span className="text-green-700">[{jwtRolesClaim.join(', ')}]</span>
              </div>
            ) : noRoles && (
              // Only when Porth found them no role: with one, the claim mapping did its work,
              // whatever claim it read.
              <div>
                <span className="text-gray-500">JWT roles claim </span>
                <span className="text-gray-400">({namespace || 'namespace unknown'}, or {KEYCLOAK_ROLES} from Keycloak): </span>
                <span className="text-red-500">[ ] (missing or empty — check the claim mapping)</span>
              </div>
            )}

            <div>
              <span className="text-gray-500">Tenant: </span>
              <span className="text-gray-900">{tenantConfig?.tenantId ?? '—'}</span>
              <span className="text-gray-400"> / org: </span>
              <span className="text-gray-900">{currentUser?.porthUser?.organization_id ?? '—'}</span>
            </div>

            <div>
              <span className="text-gray-500">Porth user id: </span>
              <span className="text-gray-900">{currentUser?.porthUser?.id ?? '—'}</span>
            </div>

            <div>
              <span className="text-gray-500">Porth roles (DynamoDB): </span>
              {currentUser && currentUser.roles.length > 0
                ? <span className="text-green-700">[{currentUser.roles.map(r => r.name).join(', ')}]</span>
                : <span className="text-red-500">[ ] (none of this tenant's roles)</span>
              }
            </div>

            {userError && (
              <div>
                <span className="text-gray-500">User load error: </span>
                <span className="text-red-600">{userError}</span>
              </div>
            )}
          </div>
        )}

        {/* ── Actions ────────────────────────────────────────────────── */}
        {isAuthenticated && (
          <div className="flex justify-center gap-3">
            {hasHome && (
              <Link
                to="/"
                className="px-4 py-2 bg-indigo-600 text-white text-sm rounded-lg hover:bg-indigo-700 transition-colors"
              >
                {isPlatformAdmin ? 'Go to Tenants' : 'Go to the dashboard'}
              </Link>
            )}
            <button
              onClick={() => signOutThroughPorth(window.location.origin)}
              className={`px-4 py-2 text-sm rounded-lg transition-colors ${
                hasHome
                  ? 'border border-gray-300 text-gray-700 hover:bg-gray-100'
                  : 'bg-indigo-600 text-white hover:bg-indigo-700'
              }`}
            >
              Sign out
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
