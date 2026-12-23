// A tenant's identity providers. Auth0, Keycloak and Shopify are chosen in the same place and
// saved the same way; Shopify asks for its store and gives a code to connect it (PORTH-698).
import { test, expect, type Page, type Route } from '@playwright/test'
import { mockBootstrap, mockOrgs, mockTenants, DEFAULT_TENANT } from '../helpers/mocks'

const CODE = 'K7QM-4XTP'
const TENANT = DEFAULT_TENANT.tenant_id
const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

type Stage = 'waiting' | 'connected' | null
interface Sent { method: string; path: string; body: Record<string, unknown> }

const AUTH0 = {
  idp_id: 'auth0', display_name: 'Acme login', description: 'For staff', primary: true, enabled: true, shareable: true,
  shared: false, provider_id: 'auth0', hatch_enabled: true,
  connection: null,
  config: {
    protocol: 'auth0', issuer: 'https://e2e.eu.auth0.com/', jwks_uri: 'https://e2e.eu.auth0.com/.well-known/jwks.json',
    client_id: 'e2e-client', audience: null, provider_org_id: 'org_abc', surface: 'sample-app:admin',
  },
}

/** Porth's routes for a tenant's identity providers. Answers what was sent to it, in order. */
async function mockIdps(page: Page, { auth0 = false, shopify = null as Stage, apps = ['app-1'], off = '' } = {}) {
  const sent: Sent[] = []
  let now: Stage | 'no_code' = shopify
  const connection = () => ({ stage: now, code_expires_at: 1797727108, connected_at: now === 'connected' ? 1797122360 : null })
  const store = () => ({
    idp_id: 'shopify', display_name: 'Shopify', description: '', primary: !auth0, enabled: true, shareable: false, connection: connection(),
    shared: false, provider_id: 'shopify', hatch_enabled: true,
    config: { protocol: 'shopify', provider_org_id: 'acme.myshopify.com', client_id: 'app-1', surface: 'sample-app:admin' },
  })
  const note = (route: Route, path: string) => {
    const request = route.request()
    if (request.method() !== 'GET') sent.push({ method: request.method(), path, body: request.postDataJSON() })
  }
  await page.route(/\/claim-mapping-configs\//, route => {
    const url = new URL(route.request().url())
    note(route, `claims ${url.searchParams.get('tenant_id')} ${url.searchParams.get('idp_id')}`)
    return json(route, {}, 201)
  })
  await page.route(/\/tenants\/[^/]+$/, route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    note(route, 'tenant')
    return json(route, DEFAULT_TENANT)
  })
  await page.route(/\/tenants\/([^/]+\/idps|idps\/)/, route => {
    const method = route.request().method()
    const path = new URL(route.request().url()).pathname.replace(/^.*\/tenants\//, '')
    if (path === 'idps/hatches') return json(route, { hatches: [
      { surface: 'sample-app:admin', surface_name: 'Web admin', protocol: 'auth0', needs: ['client_details'] },
      { surface: 'sample-app:admin', surface_name: 'Web admin', protocol: 'keycloak', needs: ['client_details'] },
      { surface: 'sample-app:admin', surface_name: 'Web admin', protocol: 'shopify', needs: ['organization', 'connection'], client_ids: apps },
    ].filter(h => h.protocol !== off) })
    if (path === 'idps/connection-code') return json(route, { code: CODE, works_for_seconds: 604800 })
    note(route, path)
    if (path.endsWith('/connection/code')) { now = 'waiting'; return json(route, { ...connection(), code: 'NEWC-ODE2', organization: 'acme.myshopify.com' }) }
    if (path.endsWith('/connection')) {
      if (method === 'DELETE') { now = 'no_code'; return json(route, store()) }
      return json(route, { ...connection(), code: now === 'waiting' ? CODE : null, organization: 'acme.myshopify.com' })
    }
    if (method === 'PUT') return json(route, store())
    return json(route, { idps: [...(auth0 ? [AUTH0] : []), ...(now ? [store()] : [])] })
  })
  return sent
}

/** New Tenant, as far as its identity provider. */
async function newTenant(page: Page) {
  await page.route(/\/tenants\/$/, route => route.request().method() === 'PUT' ? json(route, DEFAULT_TENANT, 201) : route.fallback())
  await page.goto('/admin/platform/tenants')
  await page.getByRole('button', { name: '+ New Tenant' }).click()
  await page.getByLabel('Organization', { exact: true }).selectOption({ index: 1 })
  await page.getByRole('button', { name: 'Next' }).click()
  await page.getByLabel('Tenant ID', { exact: true }).fill('ems-test')
  await page.getByLabel('Display Name', { exact: true }).fill('EMS Test')
  await page.getByRole('button', { name: 'Next' }).click()
}

const edit = async (page: Page) => {
  await page.goto('/admin/platform/tenants')
  await page.getByRole('button', { name: 'Edit' }).first().click()
  return page.getByRole('dialog', { name: 'Edit Tenant' })
}
const saves = (sent: Sent[]) => sent.map(s => `${s.method} ${s.path}`)

test.describe("A tenant's identity providers", () => {
  test.beforeEach(async ({ page }) => {
    await mockBootstrap(page)
    await mockOrgs(page)
    await mockTenants(page)
  })

  test('New Tenant offers Auth0, Keycloak and Shopify in one list', async ({ page }) => {
    await mockIdps(page)
    await newTenant(page)
    await expect(page.getByText('Step 3 of 4: Identity provider')).toBeVisible()
    await expect(page.getByLabel('Identity Provider', { exact: true }).locator('option')).toHaveText(['Auth0', 'Keycloak', 'Shopify'])
    await expect(page.getByRole('checkbox')).toHaveCount(0)
  })

  test('one that is turned off for the environment is not offered', async ({ page }) => {
    await mockIdps(page, { off: 'auth0' })
    await newTenant(page)
    const provider = page.getByLabel('Identity Provider', { exact: true })
    await expect(provider.locator('option')).toHaveText(['Keycloak', 'Shopify'])
    await expect(provider).toHaveValue('keycloak')
    await expect(page.getByLabel('Realm', { exact: true })).toBeVisible()
  })

  test('Auth0 is saved as one of the tenant\'s providers, with its roles claim', async ({ page }) => {
    const sent = await mockIdps(page)
    await newTenant(page)
    await page.getByLabel('Domain', { exact: true }).fill('acme.auth0.com')
    await page.getByLabel('Client ID', { exact: true }).fill('client-1')
    await page.getByLabel('Auth0 Organization ID', { exact: true }).fill('org_acme')
    await page.getByRole('button', { name: 'Next' }).click()
    await page.getByLabel('Roles Claim', { exact: true }).fill('https://acme/roles')
    await page.getByRole('button', { name: 'Create' }).click()

    await expect(page.getByRole('heading', { name: 'New Tenant' })).toHaveCount(0)
    expect(saves(sent)).toEqual(['PUT ems-test/idps/auth0', 'POST claims ems-test auth0'])
    expect(sent[0].body).toEqual({ display_name: 'Auth0', config: {
      protocol: 'auth0', client_id: 'client-1', surface: 'sample-app:admin', provider_org_id: 'org_acme',
      issuer: 'https://acme.auth0.com/', jwks_uri: 'https://acme.auth0.com/.well-known/jwks.json',
    } })
    expect(sent[1].body).toMatchObject({ mapping_source: { fields: [{ source: 'https://acme/roles' }] } })
  })

  test('Shopify is saved the same way, with its store and a code', async ({ page }) => {
    const sent = await mockIdps(page)
    await newTenant(page)
    await page.getByLabel('Identity Provider', { exact: true }).selectOption({ label: 'Shopify' })
    await expect(page.getByLabel('Client ID', { exact: true })).toHaveCount(0)
    await expect(page.getByText(CODE)).toBeVisible()
    const store = page.getByLabel('Store name', { exact: true })
    await expect(store).toHaveAttribute('required', '')
    await store.fill('https://admin.shopify.com/store/Porth-Test/apps')
    await page.getByRole('button', { name: 'Next' }).click()

    // Its roles are kept in the Shopify app, so there is no claim to name.
    await expect(page.getByLabel('Roles Claim', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Create' }).click()

    const done = page.getByRole('dialog', { name: 'EMS Test was created' })
    await expect(done.getByText(CODE)).toBeVisible()
    expect(sent).toEqual([{ method: 'PUT', path: 'ems-test/idps/shopify', body: {
      display_name: 'Shopify', connection_code: CODE, config: {
        protocol: 'shopify', client_id: 'app-1', surface: 'sample-app:admin', provider_org_id: 'porth-test.myshopify.com',
      },
    } }])
  })

  test('a tenant can have more than one, and the one to be connected is saved last', async ({ page }) => {
    const sent = await mockIdps(page)
    await newTenant(page)
    await page.getByLabel('Identity Provider', { exact: true }).selectOption({ label: 'Shopify' })
    await page.getByLabel('Store name', { exact: true }).fill('acme')
    await page.getByRole('button', { name: '+ Add another identity provider' }).click()
    const second = page.getByLabel('Identity Provider', { exact: true }).nth(1)
    await expect(second.locator('option')).toHaveText(['Auth0', 'Keycloak'])
    await second.selectOption({ label: 'Keycloak' })
    await page.getByLabel('Server URL', { exact: true }).fill('keycloak.example.com')
    await page.getByLabel('Realm', { exact: true }).fill('acme')
    await page.getByLabel('Client ID', { exact: true }).fill('client-2')
    await page.getByRole('button', { name: 'Next' }).click()
    await expect(page.getByLabel('Roles Claim', { exact: true })).toHaveValue('realm_access.roles')
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.getByRole('dialog', { name: 'EMS Test was created' })).toBeVisible()
    expect(saves(sent)).toEqual(['PUT ems-test/idps/keycloak', 'POST claims ems-test keycloak', 'PUT ems-test/idps/shopify'])
  })

  test('an environment with no Shopify app says so', async ({ page }) => {
    await mockIdps(page, { apps: [] })
    await newTenant(page)
    await page.getByLabel('Identity Provider', { exact: true }).selectOption({ label: 'Shopify' })
    await expect(page.getByRole('alert')).toHaveText('This environment has no Shopify app yet.')
    await expect(page.getByRole('button', { name: 'Next' })).toBeDisabled()
  })

  test('Edit keeps what it doesn\'t show, and saves only what changed', async ({ page }) => {
    const sent = await mockIdps(page, { auth0: true, shopify: 'waiting' })
    const dialog = await edit(page)
    await dialog.getByLabel('Client ID', { exact: true }).fill('client-9')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)
    expect(saves(sent)).toEqual(['PATCH tenant', `PUT ${TENANT}/idps/auth0`])
    expect(sent[0].body).toEqual({ display_name: DEFAULT_TENANT.display_name })
    expect(sent[1].body).toMatchObject({
      display_name: 'Acme login', description: 'For staff', enabled: true, shareable: true,
      config: { client_id: 'client-9', provider_org_id: 'org_abc', surface: 'sample-app:admin' },
    })
  })

  test('Edit adds Auth0 to a tenant that only has Shopify', async ({ page }) => {
    const sent = await mockIdps(page, { shopify: 'connected' })
    const dialog = await edit(page)
    await expect(dialog.getByLabel('Store name', { exact: true })).toBeDisabled()
    await dialog.getByRole('button', { name: '+ Add another identity provider' }).click()
    await dialog.getByLabel('Domain', { exact: true }).fill('acme.auth0.com')
    await dialog.getByLabel('Client ID', { exact: true }).fill('client-1')
    await dialog.getByLabel('Roles Claim', { exact: true }).fill('https://acme/roles')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)
    expect(saves(sent)).toEqual(['PATCH tenant', `PUT ${TENANT}/idps/auth0`, `POST claims ${TENANT} auth0`])
  })

  test('the list names each provider, and one that is waiting opens with its code', async ({ page }) => {
    await mockIdps(page, { auth0: true, shopify: 'waiting' })
    await page.goto('/admin/platform/tenants')
    await expect(page.getByRole('button', { name: 'Auth0', exact: true }).first()).toBeVisible()
    await page.getByRole('button', { name: 'Shopify: Waiting' }).first().click()
    const shopify = page.getByRole('region', { name: 'Shopify identity provider' })
    await expect(shopify.getByText(CODE)).toBeVisible()
    await expect(shopify.getByLabel('Store name', { exact: true })).toHaveValue('acme.myshopify.com')
    await shopify.getByRole('button', { name: 'New code' }).click()
    await expect(shopify.getByText('NEWC-ODE2')).toBeVisible()
    await expect(shopify.getByText(CODE)).toHaveCount(0)
  })

  test('a store named wrongly can be corrected, and gets a new code', async ({ page }) => {
    const sent = await mockIdps(page, { shopify: 'waiting' })
    const dialog = await edit(page)
    await dialog.getByLabel('Store name', { exact: true }).fill('porth-test')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByRole('dialog', { name: `${DEFAULT_TENANT.display_name} was saved` }).getByText(CODE)).toBeVisible()
    expect(sent.find(s => s.method === 'PUT')?.body).toMatchObject({
      connection_code: CODE, config: { provider_org_id: 'porth-test.myshopify.com', client_id: 'app-1' } })
  })

  test('Edit disconnects a store, after asking', async ({ page }) => {
    const sent = await mockIdps(page, { shopify: 'connected' })
    const dialog = await edit(page)
    page.once('dialog', asked => asked.accept())
    await dialog.getByRole('button', { name: 'Disconnect' }).click()
    await expect(dialog.getByText('Not connected.')).toBeVisible()
    await expect(dialog.getByLabel('Store name', { exact: true })).toBeEnabled()
    expect(saves(sent)).toEqual([`DELETE ${TENANT}/idps/shopify/connection`])
  })

  test('a sign-in that is not connected says so, and offers no sign-out', async ({ page }) => {
    await page.goto('/?login_error=not_connected')
    await expect(page.getByRole('heading', { name: "This sign-in isn't connected yet" })).toBeVisible()
    await expect(page.getByRole('button', { name: /Sign out/ })).toHaveCount(0)
  })
})
