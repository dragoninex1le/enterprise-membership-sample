/**
 * Tier 2 — Acceptance tests against the real deployed stack.
 *
 * The beforeAll hook handles all tenant setup automatically:
 *   1. Signs in as platform admin
 *   2. Creates org "Demo Corp" / tenant "demo-tenant" (handles 409 if already exists)
 *   3. Seeds sample-app permissions + tenant-admin role via Porth API
 *   4. Edits the tenant to add the IdP config from PORTH_TENANT_CONFIG
 *   5. Saves the default claim mapping config via the Claim Mapping UI
 *
 * Subsequent tests validate the full self-service flow:
 *   6. Tenant admin signs in, navigates to Roles, creates "controller" role + assigns permissions
 *   7. Controller user signs in and verifies access to the AR page
 *
 * Required env vars (see .env.local.example):
 *   PLAYWRIGHT_BASE_URL             — tenant subdomain URL (used by tenant/controller user tests)
 *   PORTH_PLATFORM_BASE_URL         — platform admin UI URL (root subdomain)
 *   PORTH_API_URL                   — Porth API base URL (no trailing slash)
 *   PORTH_PLATFORM_ADMIN_EMAIL / PORTH_PLATFORM_ADMIN_PASSWORD
 *   PORTH_TENANT_CONFIG             — JSON: {"domain":"...","client_id":"...","audience":"..."}
 *   PORTH_TENANT_USER_EMAIL / PORTH_TENANT_USER_PASSWORD   — controller user (validates AR access)
 */
import { test, expect, Browser, Page, request as playwrightRequest } from '@playwright/test'

const PLATFORM_ADMIN_EMAIL = process.env.PORTH_PLATFORM_ADMIN_EMAIL ?? ''
const PLATFORM_ADMIN_PASSWORD = process.env.PORTH_PLATFORM_ADMIN_PASSWORD ?? ''
const TENANT_USER_EMAIL = process.env.PORTH_TENANT_USER_EMAIL ?? ''
const TENANT_USER_PASSWORD = process.env.PORTH_TENANT_USER_PASSWORD ?? ''
const PORTH_API_URL = (process.env.PORTH_API_URL ?? '').replace(/\/$/, '')

const TENANT_CONFIG: { domain?: string; client_id?: string; audience?: string } = (() => {
  const raw = process.env.PORTH_TENANT_CONFIG
  if (!raw) return {}

  // Diagnostics — safe: logs shape, not values
  const trimmed = raw.trim()
  console.log([
    `PORTH_TENANT_CONFIG diagnostics:`,
    `length=${raw.length}`,
    `firstChar=${JSON.stringify(trimmed[0])}`,
    `lastChar=${JSON.stringify(trimmed[trimmed.length - 1])}`,
    `containsDomain=${raw.includes('domain')}`,
    `containsClientId=${raw.includes('client_id')}`,
    `containsEquals=${raw.includes('=')}`,
    `containsColon=${raw.includes(':')}`,
    `controlCharCount=${(raw.match(/[\x00-\x1F]/g) ?? []).length}`,
  ].join(' | '))

  // Normalise a parsed object: supports both the slim format
  //   { domain, client_id, audience }
  // and the full porth-test-config.json format
  //   { auth0: { domain, client_id, audience }, tenant: { ... } }
  const normalise = (obj: Record<string, unknown>) => {
    if (obj && typeof obj === 'object') {
      if (typeof obj.domain === 'string') return obj as { domain: string; client_id?: string; audience?: string }
      const auth0 = obj.auth0 as Record<string, unknown> | undefined
      if (auth0 && typeof auth0.domain === 'string') {
        console.log(`PORTH_TENANT_CONFIG: extracted from .auth0 subsection (domain=${auth0.domain})`)
        return auth0 as { domain: string; client_id?: string; audience?: string }
      }
    }
    return null
  }

  // Attempt 1: standard JSON parse
  try { const r = normalise(JSON.parse(raw)); if (r) return r } catch {}

  // Attempt 2: strip control chars then parse
  try { const r = normalise(JSON.parse(raw.replace(/[\x00-\x1F\x7F]/g, ''))); if (r) return r } catch {}

  // Attempt 3: double-parse (secret stored as JSON-encoded string)
  try { const r = normalise(JSON.parse(JSON.parse(raw))); if (r) return r } catch {}

  // Attempt 4: regex field extraction
  const get = (key: string) =>
    raw.match(new RegExp(`["']?${key}["']?\\s*[=:]\\s*["']?([^"',}\\n\\r]+)["']?`))?.[1]?.trim()
  const domain = get('domain')
  const client_id = get('client_id')
  const audience = get('audience')
  if (domain && client_id) {
    console.log(`PORTH_TENANT_CONFIG: extracted via regex (domain=${domain})`)
    return { domain, client_id, audience }
  }

  console.warn('PORTH_TENANT_CONFIG: all parse attempts failed — tenant setup will be skipped')
  return {}
})()

// Tenant ID must match the subdomain of the live frontend URL:
// https://demo-tenant.porth-sample.components-dev.estynsoftware.cloud/
const E2E_TENANT_ID = 'demo-tenant'

// PLAYWRIGHT_BASE_URL is the tenant subdomain URL (used by tenant user tests).
// The platform admin UI lives at a different subdomain — not derivable from the
// tenant URL by simple stripping because the two use different subdomain prefixes.
// Use PORTH_PLATFORM_BASE_URL (set explicitly in CI secrets) when available.
// Falls back to localhost for local dev runs.
const PLATFORM_BASE_URL =
  process.env.PORTH_PLATFORM_BASE_URL ||
  (process.env.PLAYWRIGHT_BASE_URL ? (() => {
    // Legacy fallback: strip the first subdomain. Works when the tenant URL has
    // an extra subdomain level relative to the platform URL (e.g. demo-tenant.porth-sample.x.y.z
    // → porth-sample.x.y.z). Does NOT work when both live at the same depth.
    try {
      const url = new URL(process.env.PLAYWRIGHT_BASE_URL!)
      const parts = url.hostname.split('.')
      if (parts.length > 3) {
        url.hostname = parts.slice(1).join('.')
        return url.origin
      }
    } catch { /* malformed URL — fall through */ }
    return process.env.PLAYWRIGHT_BASE_URL!
  })() : 'http://localhost:5173')

const TENANT_BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5173'

const DEFAULT_MAPPING_SOURCE = JSON.stringify(
  {
    schema_version: '2.0',
    fields: [
      {
        name: 'roles',
        source: 'https://porth.io/roles',
        type: 'collection',
        required: false,
        ops: [{ op: 'resolve_roles' }],
      },
    ],
    default_roles: [],
  },
  null,
  2,
)

/** Signs in via the Auth0 Universal Login page. */
async function signIn(page: Page, email: string, password: string) {
  // exact: a tenant with a second IdP also shows "Sign in another way".
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.waitForURL(/auth0\.com|eu\.auth0\.com/)
  await page.getByLabel('Email address').fill(email)
  // Use #password to avoid strict-mode conflict with the "Show password" toggle button
  await page.locator('#password').fill(password)
  // Use exact:true to avoid matching "Continue with Google" social button
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  // Wait for Auth0 to redirect back to the app (any non-Auth0 URL).
  // Using a URL predicate rather than PLAYWRIGHT_BASE_URL so this works for
  // both the platform admin (redirects to the root domain) and tenant users
  // (redirects to the tenant subdomain).
  // waitForURL predicate receives a URL object (not string) — must use .href
  await page.waitForURL(url => !url.href.includes('auth0.com'), { timeout: 30000 })
  // Wait for the Auth0 code exchange + /users/me provisioning to complete before
  // returning. The SDK removes ?code= from the URL once the token is processed.
  // Without this wait, immediately calling page.goto() interrupts the exchange,
  // leaving PorthContext stuck with userLoading=true indefinitely.
  await page.waitForFunction(
    () => !window.location.search.includes('code='),
    { timeout: 20000 }
  ).catch(() => { /* some apps retain code= — best-effort only */ })
}

/**
 * Seed sample-app permissions + tenant-admin role via the Porth API.
 * Safe to call even if they already exist (409 responses are ignored).
 *
 * The tenant-admin role MUST exist before the claim mapping config is saved,
 * so that when the tenant-admin user signs in their JWT claim is resolved to a
 * Porth role by the resolve_roles op.
 */
async function seedPermissionsAndTenantAdminRole(tenantId: string) {
  // PORTH-655: the static auth test token is gone from Porth, so nothing seeds
  // through the API front door any more. The install provisions permissions and
  // the tenant-admin role through porth-install (reconcile-permissions,
  // tenants apply); this spec relies on that.
  console.info(`Permissions and tenant-admin role for ${tenantId} come from the Porth install`)
}

/**
 * Idempotent tenant setup — run once before the serial suite.
 *
 * 1. Create org + tenant (gracefully handles 409 if already exists)
 * 2. Seed permissions + tenant-admin role via API
 * 3. Edit the tenant to configure the IdP (from PORTH_TENANT_CONFIG)
 * 4. Save the default claim mapping config via the Claim Mapping UI
 */
async function setupE2ETenant(browser: Browser) {
  if (!PLATFORM_ADMIN_EMAIL || !TENANT_CONFIG.domain) {
    console.warn('Skipping e2e tenant setup: PORTH_PLATFORM_ADMIN_EMAIL or PORTH_TENANT_CONFIG not set')
    return
  }

  const page = await browser.newPage()
  try {
    // ── 1. Sign in as platform admin ────────────────────────────────────────
    // Navigate to the root-domain platform URL — the platform Auth0 app is
    // configured with callbacks for this URL, not the tenant subdomain URL.
    await page.goto(PLATFORM_BASE_URL)
    await signIn(page, PLATFORM_ADMIN_EMAIL, PLATFORM_ADMIN_PASSWORD)
    await expect(page).toHaveURL(/\/admin\/platform\/tenants/)

    // ── 2. Create org + tenant (409 = already exists, that's fine) ──────────
    await page.getByRole('button', { name: /New Tenant/i }).click()
    await page.getByLabel('Organization', { exact: true }).selectOption({ label: '+ New organization…' })
    await page.getByLabel('Organization Name', { exact: true }).fill('Demo Corp')
    await page.getByLabel('Slug', { exact: true }).fill(E2E_TENANT_ID)
    await page.getByRole('button', { name: 'Next' }).click()
    await page.getByLabel('Tenant ID', { exact: true }).fill(E2E_TENANT_ID)
    await page.getByLabel('Display Name', { exact: true }).fill('Demo Corp')
    await page.getByRole('button', { name: 'Next' }).click()
    await page.getByLabel('Identity Provider', { exact: true }).selectOption({ label: 'Auth0' })
    await page.getByLabel('Domain', { exact: true }).fill(TENANT_CONFIG.domain!)
    await page.getByLabel('Client ID', { exact: true }).fill(TENANT_CONFIG.client_id!)
    await page.getByRole('button', { name: 'Next' }).click()
    await page.getByRole('button', { name: 'Create' }).click()
    await page.waitForTimeout(1500)

    // Dismiss modal if still open (conflict is fine — tenant already exists).
    const modalVisible = await page.getByRole('heading', { name: 'New Tenant' }).isVisible()
    if (modalVisible) {
      // The custom React modal has no onKeyDown handler for Escape — pressing Escape
      // does nothing and the backdrop stays up, blocking all subsequent pointer events.
      // Click the Cancel button explicitly to close it.
      await page.getByRole('button', { name: 'Cancel' }).click()
      // Wait for the modal (and its backdrop overlay) to fully animate out before
      // proceeding — the backdrop intercepts pointer events until it is gone.
      await page.getByRole('heading', { name: 'New Tenant' })
        .waitFor({ state: 'hidden', timeout: 5000 })
        .catch(() => { /* already closed or animation skipped */ })
    }
    await page.waitForTimeout(500)

    // ── 3. Seed permissions + tenant-admin role via API ──────────────────────
    // Done via API (not UI) because the tenant-admin role must exist BEFORE the
    // claim mapping config is saved — otherwise the tenant-admin user's first
    // sign-in cannot resolve their role and they are left with no access.
    await seedPermissionsAndTenantAdminRole(E2E_TENANT_ID)

    // ── 4. Edit the tenant to add IdP config ────────────────────────────────
    // Find the row that shows demo-tenant and click its Edit button
    const row = page.getByRole('row').filter({ hasText: E2E_TENANT_ID }).first()
    await expect(row).toBeVisible({ timeout: 10000 })
    await row.getByRole('button', { name: 'Edit' }).click()

    // Every tenant has an identity provider; choose it and fill in details
    await page.getByLabel('Identity Provider').selectOption({ label: 'Auth0' })
    await page.getByLabel('Domain').fill(TENANT_CONFIG.domain!)
    await page.getByLabel('Client ID').fill(TENANT_CONFIG.client_id!)
    if (TENANT_CONFIG.audience) {
      await page.getByLabel('Audience').fill(TENANT_CONFIG.audience)
    }
    await page.getByRole('button', { name: 'Save' }).click()
    await page.waitForTimeout(1000)

    // ── 5. Save default claim mapping config ────────────────────────────────
    // Must use PLATFORM_BASE_URL — the admin is authenticated at the root domain.
    // page.goto('/path') always resolves against Playwright's baseURL (the tenant
    // subdomain), which is a different origin and would lose the admin's session.
    await page.goto(`${PLATFORM_BASE_URL}/admin/tenant/claim-config?tenantId=${E2E_TENANT_ID}`)
    await page.waitForLoadState('networkidle')

    const editor = page.locator('textarea').first()
    await editor.fill(DEFAULT_MAPPING_SOURCE)
    await page.getByRole('button', { name: 'Save' }).click()
    await page.waitForTimeout(1000)

    console.log(`\u2705 E2E tenant setup complete for ${E2E_TENANT_ID}`)
  } finally {
    await page.close()
  }
}

test.describe.serial('Acceptance', () => {
  // Auth0 redirect + page load can take 15-30s; give each test plenty of headroom
  test.setTimeout(90000)

  test.beforeAll(async ({ browser }) => {
    // test.setTimeout() in the describe block only covers individual tests — not
    // beforeAll/afterAll hooks, which keep the default 30 s.  Auth0 redirect +
    // Lambda cold start + DynamoDB provisioning can collectively take 60+ s, so
    // we must call test.setTimeout() here inside the hook itself.
    test.setTimeout(90000)
    await setupE2ETenant(browser)
  })

  test('platform admin sees tenants list and demo-tenant is present', async ({ page }) => {
    await page.goto(PLATFORM_BASE_URL)
    await signIn(page, PLATFORM_ADMIN_EMAIL, PLATFORM_ADMIN_PASSWORD)
    await expect(page).toHaveURL(/\/admin\/platform\/tenants/)
    await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible()
    await expect(page.getByRole('cell', { name: 'Demo Corp' }).first()).toBeVisible()
  })

  test('platform admin creates controller role via Roles UI', async ({ page }) => {
    // The platform admin has access to /admin/tenant/roles for any tenant.
    // Using platform admin credentials avoids the need for a separate tenant-admin
    // secret — the controller role is created by an operator on behalf of the tenant.
    await page.goto(PLATFORM_BASE_URL)
    await signIn(page, PLATFORM_ADMIN_EMAIL, PLATFORM_ADMIN_PASSWORD)

    await page.goto(`${PLATFORM_BASE_URL}/admin/tenant/roles?tenantId=${E2E_TENANT_ID}`)
    await expect(page.getByRole('heading', { name: 'Roles' })).toBeVisible({ timeout: 15000 })

    // Create the controller role via the "+ New Role" button.
    // The modal labels are not htmlFor-associated with their inputs, so we scope
    // to the modal form and target inputs by position (Name=first, Description=second).
    await page.getByRole('button', { name: '+ New Role' }).click()
    await expect(page.getByRole('heading', { name: 'New Role' })).toBeVisible()
    const modalForm = page.locator('form').last()
    await modalForm.locator('input[type="text"]').first().fill('controller')
    await modalForm.locator('input[type="text"]').nth(1).fill('Controller — full access to AR/AP and approvals')
    await page.getByRole('button', { name: 'Create' }).click()
    await page.waitForTimeout(1500)

    // Dismiss the New Role modal if still open.
    // A 409 (role already exists on re-runs) leaves the modal open with an error.
    // Click Cancel explicitly — same pattern as the org modal: no Escape handler.
    const newRoleModalVisible = await page.getByRole('heading', { name: 'New Role' }).isVisible()
    if (newRoleModalVisible) {
      await page.getByRole('button', { name: 'Cancel' }).click()
      await page.getByRole('heading', { name: 'New Role' })
        .waitFor({ state: 'hidden', timeout: 5000 })
        .catch(() => {})
    }

    const controllerRow = page.getByRole('row').filter({ hasText: 'controller' }).first()
    await expect(controllerRow).toBeVisible({ timeout: 10000 })

    // Open the side panel for the controller role
    await controllerRow.click()

    // Wait for the permissions panel to load (panel has loading skeleton)
    // The first category heading or a checkbox signals that permissions have loaded
    await page.locator('label').filter({ hasText: 'View Dashboard' }).waitFor({ state: 'visible', timeout: 10000 })

    // Assign the permissions that a controller needs
    const controllerPerms = [
      'View Dashboard',
      'View Invoices',
      'Create/Edit Invoices',
      'View Approval Queue',
      'Approve/Reject',
    ]

    for (const permName of controllerPerms) {
      const checkbox = page.locator('label').filter({ hasText: permName }).locator('input[type="checkbox"]')
      if (!(await checkbox.isChecked())) {
        await checkbox.check()
      }
    }

    // Only click Save if there are changes — the button is disabled when isDirty=false
    // (i.e. all permissions were already assigned from a previous run).
    const saveButton = page.getByRole('button', { name: 'Save Permissions' })
    if (await saveButton.isEnabled()) {
      await saveButton.click()
      // Allow time for the save to complete before verifying
      await page.waitForTimeout(1500)
    } else {
      console.log('  ℹ️ Save Permissions skipped — no changes (permissions already assigned)')
    }

    // Confirm no error state is visible
    await expect(page.locator('.bg-red-50').first()).not.toBeVisible()

    console.log('✅ Controller role created and permissions assigned via Roles UI')
  })

  test('controller can navigate to AR page', async ({ page }) => {
    test.skip(!TENANT_USER_EMAIL, 'PORTH_TENANT_USER_EMAIL not configured')
    test.skip(!TENANT_CONFIG.domain, 'PORTH_TENANT_CONFIG not configured — tenant has no IdP')

    await page.goto(TENANT_BASE_URL)
    await signIn(page, TENANT_USER_EMAIL, TENANT_USER_PASSWORD)

    // DO NOT use page.goto('/ar') — that causes a full page reload which clears
    // the Auth0 in-memory token. getTokenSilently() then has to re-authenticate
    // via a hidden iframe, and if the Auth0 session is not valid for the page-
    // reloaded context (e.g. PKCE-only apps without refresh-token rotation), it
    // returns login_required and the SPA shows an unauthenticated state
    // indefinitely — neither the heading nor /unauthorized ever appears.
    //
    // Instead, wait for the sidebar "Accounts Receivable" link to appear (which
    // signals that /users/me has returned and resolved the controller role), then
    // click it for a client-side React Router navigation that preserves the token.
    //
    // The link's appearance is a reliable proxy for "user is provisioned and has
    // an AR-access role", eliminating any separate networkidle/Promise.any races.
    const arLink = page.getByRole('link', { name: /Accounts Receivable/i })
    const roleResolved = await arLink
      .waitFor({ state: 'visible', timeout: 30000 })
      .then(() => true)
      .catch(() => false)

    if (roleResolved) {
      // Client-side navigation — Auth0 in-memory token preserved, no re-auth.
      await arLink.click()
      await expect(page.getByRole('heading', { name: 'Accounts Receivable' })).toBeVisible({ timeout: 10000 })
      await expect(page).toHaveURL(/\/ar/)
      console.log('✅ Controller can see and navigate to AR page')
    } else {
      // AR sidebar link never appeared within 30 s.
      //
      // This is a timing-fallback only — if the sidebar link was missed due to a
      // slow /users/me response, the user should still be able to reach /ar directly.
      // The controller role IS expected to grant AR access (ar.invoices.read), so
      // reaching /unauthorized here means role resolution is broken and the test
      // MUST fail — /unauthorized is no longer an acceptable outcome since the
      // source_key and permission seeding fixes landed.
      console.log('ℹ️ AR link not visible after 30 s — navigating directly to verify access...')
      await page.goto(`${TENANT_BASE_URL}/ar`)
      await page.waitForLoadState('networkidle', { timeout: 30000 })
      const finalUrl = page.url()
      // Hard assertion: controller MUST reach /ar. If they land on /unauthorized,
      // the claim mapping / source_key / permission pipeline is broken.
      expect(finalUrl).toMatch(/\/ar/)
      console.log('✅ Controller reached /ar via direct navigation (role resolved without sidebar link)')
    }
  })
})
