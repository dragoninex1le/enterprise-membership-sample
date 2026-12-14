import { Outlet } from 'react-router-dom'
import { useAuth } from '@estyn/porth-admin/auth'
// PORTH-654: Porth's logout navigation on the API host. Auth0 refuses a tenant UI
// origin as a logout return without organisation context, which signoutRedirect sends.
import { signOutThroughPorth } from '../lib/signInRefusal'
import { usePorthContext } from '../context/PorthContext'
import Sidebar from './Sidebar'
import SignInScreen from './SignInScreen'

export default function Layout() {
  const { isAuthenticated, user } = useAuth()
  const { tenantConfig: { tenantId } } = usePorthContext()

  if (!isAuthenticated) return <SignInScreen />

  return (
    <div className="flex h-screen bg-gray-50">
      <Sidebar />
      <div className="flex-1 flex flex-col overflow-hidden">
        <header className="bg-white border-b border-gray-200 px-6 py-3 flex items-center justify-between">
          <span className="text-sm text-gray-500">{tenantId === 'platform' ? 'Platform' : tenantId}</span>
          <div className="flex items-center gap-4">
            <span className="text-sm text-gray-700">{user?.email}</span>
            <button
              onClick={() => signOutThroughPorth(window.location.origin)}
              className="text-sm text-gray-400 hover:text-gray-700 transition-colors"
            >
              Sign out
            </button>
          </div>
        </header>
        <main className="flex-1 overflow-auto p-6">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
