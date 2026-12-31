// Multi-IdP sign-in (Porth >= 0.4.40, @estyn/porth-admin >= 0.2.2).
//
// This is the web admin's sign-in page, so it lists only the IdPs people come in to the web admin
// with (Porth >= 0.5.10, @estyn/porth-admin >= 0.2.4). The main button signs in through the first
// of them, the tenant's primary IdP when it is one: the route most people take. A tenant with none
// for the web admin is offered its primary. "Sign in another way" lists the rest by display name
// and description, each signing in through that IdP. The list comes from Porth's
// tenant route /porth/auth/sign-in-options; where Porth does not answer it (not a
// tenant API host), there are no other ways and only the main button shows.
//
// The buttons wait for that answer and appear together: "Sign in" showing first
// and "Sign in another way" turning up a moment later reads as two different screens.
// If Porth has not answered within OPTIONS_WAIT_MS, "Sign in" shows anyway: the
// primary IdP never depends on the list.
import { useEffect, useState } from 'react'
import { useAuth, useSignInOptions } from '@estyn/porth-admin/auth'
import { usePorthContext } from '../context/PorthContext'
import { siteName } from '../hooks/useTenantConfig'
import { markSigningIn } from '../lib/signInReturn'
import { WEB_ADMIN_SURFACE } from './IdpFields'

const OPTIONS_WAIT_MS = 3000

export default function SignInScreen() {
  const { signinRedirect } = useAuth()
  const { primary, others, isLoading } = useSignInOptions({ surface: WEB_ADMIN_SURFACE })
  const { tenantConfig: { tenantId } } = usePorthContext()
  const [showOthers, setShowOthers] = useState(false)
  const [waitedLongEnough, setWaitedLongEnough] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => setWaitedLongEnough(true), OPTIONS_WAIT_MS)
    return () => clearTimeout(timer)
  }, [])

  // No return address: Porth comes back to the page they are on now.
  function signIn(idp?: string) {
    markSigningIn()
    signinRedirect(undefined, idp ? { idp } : undefined)
  }

  return (
    <div className="flex h-screen items-center justify-center bg-gray-50">
      <div className="w-full max-w-sm text-center">
        <h1 className="text-2xl font-bold text-gray-900 mb-2">{siteName(tenantId)}</h1>
        <p className="text-gray-500 mb-6">{tenantId === 'platform' ? 'Platform administration' : `Sign in to ${tenantId}`}</p>

        {isLoading && !waitedLongEnough ? (
          <p role="status" className="text-sm text-gray-400">
            Loading sign-in options…
          </p>
        ) : (
          <>
            <button
              data-prawfid="signin.primary"
              onClick={() => signIn(primary && !primary.primary ? primary.idpId : undefined)}
              className="px-6 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors font-medium"
            >
              Sign in
            </button>

            {others.length > 0 && (
              <div className="mt-6">
                {showOthers ? (
                  <ul className="space-y-2 text-left" aria-label="Other ways to sign in">
                    {others.map((option) => (
                      <li key={option.idpId}>
                        <button
                          data-prawfid={`signin.option.${option.idpId}`}
                          onClick={() => signIn(option.idpId)}
                          className="w-full rounded-lg border border-gray-300 bg-white px-4 py-2 text-left hover:bg-gray-100 transition-colors"
                        >
                          <span className="block text-sm font-medium text-gray-900">{option.displayName}</span>
                          {option.description && (
                            <span className="block text-xs text-gray-500">{option.description}</span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <button
                    data-prawfid="signin.another-way"
                    onClick={() => setShowOthers(true)}
                    className="text-sm text-indigo-600 hover:text-indigo-800 transition-colors"
                  >
                    Sign in another way
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
