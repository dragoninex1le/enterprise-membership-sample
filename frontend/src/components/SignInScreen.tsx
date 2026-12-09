// Multi-IdP sign-in (Porth >= 0.4.40, @estyn/porth-admin >= 0.2.2).
//
// The main button signs in through the tenant's primary IdP: the route most people
// take. "Sign in another way" lists the tenant's other enabled IdPs by display name
// and description, each signing in through that IdP. The list comes from Porth's
// tenant route /porth/auth/sign-in-options; where Porth does not answer it (not a
// tenant API host), there are no other ways and only the main button shows.
import { useState } from 'react'
import { useAuth, useSignInOptions } from '@estyn/porth-admin/auth'

export default function SignInScreen() {
  const { signinRedirect } = useAuth()
  const { others } = useSignInOptions()
  const [showOthers, setShowOthers] = useState(false)

  return (
    <div className="flex h-screen items-center justify-center bg-gray-50">
      <div className="w-full max-w-sm text-center">
        <h1 className="text-2xl font-bold text-gray-900 mb-2">Porth Admin</h1>
        <p className="text-gray-500 mb-6">Enterprise membership management</p>
        <button
          data-prawfid="signin.primary"
          onClick={() => signinRedirect()}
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
                      onClick={() => signinRedirect(undefined, { idp: option.idpId })}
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
      </div>
    </div>
  )
}
