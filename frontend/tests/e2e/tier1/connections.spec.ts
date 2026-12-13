// A tenant that signs in with Shopify: the store's name and a code when it is set up, and
// what Edit shows until the store is connected (PORTH-698).
import { test, expect, type Page, type Route } from '@playwright/test'
import { mockBootstrap, mockOrgs, mockTenants, DEFAULT_TENANT } from '../helpers/mocks'

const CODE = 'K7QM-4XTP'
const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

/** Porth's routes for a tenant's identity providers. Answers what was sent to it. */
async function mockIdps(page: Page, stage: 'waiting' | 'connected' | null = null) {
  const sent: { method: string; path: string; body: unknown }[] = []
  let now = stage
  const connection = () => ({ stage: now, code_expires_at: 1797727108, connected_at: now === 'connected' ? 1797122360 : null })
  const idp = () => ({
    idp_id: 'shopify', display_name: 'Shopify', primary: true, enabled: true, connection: connection(),
    config: { protocol: 'shopify', provider_org_id: 'acme.myshopify.com', client_id: 'app-1', issuer: '', jwks_uri: '' },
  })
  await page.route(/\/tenants\/([^/]+\/idps|idps\/)/, route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.replace(/^.*\/tenants\//, '')
    if (request.method() !== 'GET') sent.push({ method: request.method(), path, body: request.postDataJSON() })
    if (path === 'idps/hatches') return json(route, { hatches: [
      { surface: 'sample-app:admin', surface_name: 'Web admin', protocol: 'keycloak', needs: ['client_details'] },
      { surface: 'sample-app:admin', surface_name: 'Web admin', protocol: 'shopify', needs: ['organization', 'connection'], client_ids: ['app-1'] },
      { surface: 'sample-app:mcp', surface_name: 'Tools', protocol: 'keycloak', needs: ['client_details'] },
    ] })
    if (path === 'idps/connection-code') return json(route, { code: CODE, works_for_seconds: 604800 })
    if (path.endsWith('/connection/code')) { now = 'waiting'; return json(route, { ...connection(), code: 'NEWC-ODE2', organization: 'acme.myshopify.com' }) }
    if (path.endsWith('/connection')) {
      if (request.method() === 'DELETE') { now = null; return json(route, idp()) }
      return json(route, { ...connection(), stage: now ?? 'no_code', code: now === 'waiting' ? CODE : null, organization: 'acme.myshopify.com' })
    }
    if (request.method() === 'PUT') { now = 'waiting'; return json(route, idp()) }
    return json(route, { idps: now ? [idp()] : [] })
  })
  return sent
}

test.describe('A tenant that signs in with Shopify', () => {
  test.beforeEach(async ({ page }) => {
    await mockBootstrap(page)
    await mockOrgs(page)
    await mockTenants(page)
  })

  test('New Tenant asks for the store, shows a code and saves both', async ({ page }) => {
    const sent = await mockIdps(page)
    const created: unknown[] = []
    await page.route(/\/tenants\/$/, route => { created.push(route.request().postDataJSON()); return json(route, DEFAULT_TENANT, 201) })

    await page.goto('/admin/platform/tenants')
    await page.getByRole('button', { name: '+ New Tenant' }).click()
    await page.getByLabel('Organization', { exact: true }).selectOption({ index: 1 })
    await page.getByRole('button', { name: 'Next' }).click()
    await page.getByLabel('Tenant ID', { exact: true }).fill('ems-test')
    await page.getByLabel('Display Name', { exact: true }).fill('EMS Test')
    await page.getByRole('button', { name: 'Next' }).click()

    await page.getByRole('checkbox', { name: 'Auth0 or Keycloak' }).uncheck()
    await expect(page.getByLabel('Client ID', { exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Next' })).toBeDisabled()
    await page.getByRole('checkbox', { name: 'Shopify' }).check()
    await expect(page.getByText(CODE)).toBeVisible()
    const store = page.getByLabel('Store name', { exact: true })
    await expect(store).toHaveAttribute('required', '')
    await store.fill('https://admin.shopify.com/store/Porth-Test/apps')
    await page.getByRole('button', { name: 'Next' }).click()

    // Its roles come from the Shopify app, so there is no claim to name.
    await expect(page.getByLabel('Roles Claim', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Create' }).click()

    await expect(page.getByRole('heading', { name: 'EMS Test was created' })).toBeVisible()
    await expect(page.getByText(CODE)).toBeVisible()
    expect(created).toHaveLength(1)
    expect(sent.filter(s => s.method === 'PUT')).toEqual([{
      method: 'PUT', path: 'ems-test/idps/shopify', body: {
        display_name: 'Shopify', connection_code: CODE, config: {
          protocol: 'shopify', client_id: 'app-1', surface: 'sample-app:admin',
          provider_org_id: 'porth-test.myshopify.com',
        },
      },
    }])
  })

  test('Edit gives a tenant that has none a Shopify sign-in', async ({ page }) => {
    const sent = await mockIdps(page)
    await page.goto('/admin/platform/tenants')
    await page.getByRole('button', { name: 'Edit' }).first().click()
    await page.getByRole('checkbox', { name: 'Shopify' }).check()
    await page.getByLabel('Store name', { exact: true }).fill('acme')
    await page.getByRole('button', { name: 'Add Shopify' }).click()
    const signIns = page.getByRole('region', { name: 'Connected sign-ins' })
    await expect(signIns.getByRole('button', { name: 'New code' })).toBeVisible()
    expect(sent.find(s => s.method === 'PUT')).toMatchObject({
      path: `${DEFAULT_TENANT.tenant_id}/idps/shopify`, body: { connection_code: CODE, config: { provider_org_id: 'acme.myshopify.com' } } })
  })

  test('the list shows a tenant that is waiting and opens its code, and a new one replaces it', async ({ page }) => {
    await mockIdps(page, 'waiting')
    await page.goto('/admin/platform/tenants')
    await page.getByRole('button', { name: 'Shopify: Waiting to be connected' }).first().click()
    const signIns = page.getByRole('region', { name: 'Connected sign-ins' })
    await expect(signIns.getByText(CODE)).toBeVisible()
    await expect(signIns.getByText('acme.myshopify.com')).toBeVisible()
    await signIns.getByRole('button', { name: 'New code' }).click()
    await expect(signIns.getByText('NEWC-ODE2')).toBeVisible()
    await expect(signIns.getByText(CODE)).toHaveCount(0)
  })

  test('a store named wrongly can be corrected, with a new code', async ({ page }) => {
    const sent = await mockIdps(page, 'waiting')
    await page.goto('/admin/platform/tenants')
    await page.getByRole('button', { name: 'Shopify: Waiting to be connected' }).first().click()
    const change = page.getByRole('button', { name: 'Change', exact: true })
    await expect(change).toBeDisabled()
    await page.getByLabel(/^Store name/).fill('porth-test')
    await change.click()
    await expect.poll(() => sent.find(s => s.method === 'PUT')?.body).toMatchObject({
      connection_code: CODE, config: { provider_org_id: 'porth-test.myshopify.com', client_id: 'app-1' } })
  })

  test('Edit disconnects a store, after asking', async ({ page }) => {
    const sent = await mockIdps(page, 'connected')
    await page.goto('/admin/platform/tenants')
    await page.getByRole('button', { name: 'Edit' }).first().click()
    page.once('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: 'Disconnect' }).click()
    await expect.poll(() => sent.map(s => `${s.method} ${s.path}`)).toEqual([`DELETE ${DEFAULT_TENANT.tenant_id}/idps/shopify/connection`])
  })

  test('a sign-in that is not connected says so, and offers no sign-out', async ({ page }) => {
    await page.goto('/?login_error=not_connected')
    await expect(page.getByRole('heading', { name: "This sign-in isn't connected yet" })).toBeVisible()
    await expect(page.getByRole('button', { name: /Sign out/ })).toHaveCount(0)
  })
})
