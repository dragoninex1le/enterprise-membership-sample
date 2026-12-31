import { Navigate, Outlet } from 'react-router-dom'
import { useAuth } from '@estyn/porth-admin/auth'
import { usePorthContext } from '../context/PorthContext'
import { useHasRole } from '../hooks/useRoles'
import { useIsSignInReturn } from '../lib/signInReturn'
import { DASHBOARD_ROLES } from '../constants'

interface Props {
  // Role names are tenant-configured strings, not a fixed enum.
  // Platform operator role: 'platform-admin'
  // Tenant user roles: configured per-tenant (e.g. 'viewer', 'ar_clerk')
  roles: string[]
}

export default function ProtectedRoute({ roles }: Props) {
  const { isAuthenticated, isLoading: authLoading } = useAuth()
  // Wait for the Porth user (provision + role-fetch) to complete before
  // making access decisions — without this guard, the route redirects to
  // /unauthorized before currentUser is populated, and the user gets stuck.
  const { userLoading } = usePorthContext()
  const allowed = useHasRole(...roles)
  const hasHome = useHasRole(...DASHBOARD_ROLES)
  const signInReturn = useIsSignInReturn()

  if (authLoading || userLoading) return null
  if (!isAuthenticated) return <Navigate to="/" replace />
  // PORTH-791: they didn't ask for this page, sign-in brought them back to it. / is where their role
  // lands. Someone with nowhere to land is told so, rather than sent round.
  if (!allowed && signInReturn && hasHome) return <Navigate to="/" replace />
  if (!allowed) return <Navigate to="/unauthorized" replace />

  return <Outlet />
}
