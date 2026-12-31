import React from 'react'
import ReactDOM from 'react-dom/client'
import { PorthAuthProvider } from '@estyn/porth-admin/auth'
import { useTenantConfig } from './hooks/useTenantConfig'
import { authBaseUrl as resolveAuthBaseUrl } from './lib/apiHost'
import App from './App'
import SignInRefused from './components/SignInRefused'
import { captureSignInRefusal } from './lib/signInRefusal'
import { captureSignInReturn } from './lib/signInReturn'
import SupplierLinkPage from './pages/SupplierLinkPage'
import './index.css'

// E2E test bypass: VITE_E2E_AUTH=true injects a fake authenticated session so
// Playwright Tier 1 never redirects to the IdP.
import { MockPorthAuthProvider } from './test-utils/MockPorthAuthProvider'
const E2E_AUTH = import.meta.env.VITE_E2E_AUTH === 'true'

// PORTH-531 / ADR-Z9 "Path B": CloudFront routes /auth/* on the SPA's OWN host to
// the Porth API (see CacheBehaviors in template.yml), so the auth base is empty and
// the SDK calls relative /auth/login|me|logout.
//
// This is not a preference. A credentialed cross-origin fetch may not receive
// Access-Control-Allow-Origin: *, which is what Porth answers — so calling the API
// host directly is refused by the browser before the request is even sent. Serving
// the routes same-origin removes the cross-origin hop and makes the session cookie
// host-only. Override with VITE_AUTH_BASE_URL only for local dev against a proxy.
//
// PORTH-656: on a tenant-API-host slot the routes are on the API host instead
// ({tenant}.api.{slot}.{zone}/porth/auth/*), which answers credentialed CORS for
// this page's origin only. lib/apiHost.ts decides.
const authBaseUrl = resolveAuthBaseUrl()

// PORTH-654: a sign-in the identity provider refused comes back here with
// login_error / login_error_description. Read once, before anything renders, and
// cleared from the address bar so a reload does not ask again.
const signInRefusal = captureSignInRefusal()

// PORTH-791: likewise once, before the router decides whether they may see the page they came back to.
captureSignInReturn()

function TenantBootstrap() {
  const { config, loading, error } = useTenantConfig()

  // Instead of the app, not inside it: the auth provider would otherwise resolve
  // the session and the sign-in prompt would offer the same refused sign-in again.
  if (signInRefusal) return <SignInRefused refusal={signInRefusal} />

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-gray-50">
        <div className="text-gray-500 text-sm">Loading…</div>
      </div>
    )
  }

  if (error || !config) {
    return (
      <div className="flex h-screen items-center justify-center bg-gray-50">
        <div className="text-red-600 text-sm">
          {error ?? 'Unable to load tenant configuration.'}
        </div>
      </div>
    )
  }

  if (E2E_AUTH) {
    return (
      <MockPorthAuthProvider>
        <App tenantConfig={config} />
      </MockPorthAuthProvider>
    )
  }

  // No IdP configuration is passed: the BFF owns the upstream IdP entirely and the
  // browser holds only an http-only session cookie. That is the whole point of
  // ADR-Z9 — there is no vendor SDK here to hand a domain or client_id to.
  return (
    <PorthAuthProvider config={{ authBaseUrl }}>
      <App tenantConfig={config} />
    </PorthAuthProvider>
  )
}

// /supplierlink is a test page that plays the supplier network, not part of the EMS app:
// it needs no EMS login and no tenant configuration, so it renders before either.
const isSupplierLinkPage = window.location.pathname.replace(/\/$/, '') === '/supplierlink'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isSupplierLinkPage ? <SupplierLinkPage /> : <TenantBootstrap />}
  </React.StrictMode>,
)
