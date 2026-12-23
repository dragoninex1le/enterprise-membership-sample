// The Surfaces page, and a tenant's Hatches tab (PORTH-698). Porth is mocked: what matters here is
// what each screen shows, what it asks before, and what it sends.
import { test, expect, type Page, type Route } from '@playwright/test'
import {
  mockBootstrap, mockOrgs, mockPermissions, mockRoles, mockTenants, DEFAULT_TENANT, DEFAULT_SYSTEM_ROLE,
} from '../helpers/mocks'

const TENANT = DEFAULT_TENANT.tenant_id
const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const hatch = (hatch: string, more = {}) => {
  const [source, name = null] = hatch.split(':')
  return { hatch, source, name, requires: [], on: true, stays_on: null, tenants: source === 'identity-provider' ? [] as string[] : null, ...more }
}
const idp = (idp_id: string, more: Record<string, unknown> = {}, config: Record<string, unknown> = {}) => ({
  idp_id, display_name: idp_id, description: '', primary: false, enabled: true, hatch_enabled: true, shareable: false,
  shared: false, provider_id: idp_id, connection: null, ...more,
  config: {
    protocol: 'auth0', issuer: 'https://e2e.eu.auth0.com/', jwks_uri: 'https://e2e.eu.auth0.com/.well-known/jwks.json',
    client_id: 'e2e-client', surface: 'sample-app:admin', ...config,
  },
})
type Idp = ReturnType<typeof idp>
const STAFF = idp('auth0', { display_name: 'Acme login', primary: true })
const STORE = idp('shopify', { display_name: 'Shopify', connection: { stage: 'connected', code_expires_at: null, connected_at: 1797122360 } },
  { protocol: 'shopify', provider_org_id: 'acme.myshopify.com', client_id: 'app-1' })

/** Porth, as far as these two screens use it. Answers what was sent to it, in order. */
async function mockPorth(page: Page, { idps = [STAFF, STORE] as Idp[], off = [] as string[], refuse = '' } = {}) {
  const sent: { call: string; body: Record<string, unknown> | null }[] = []
  let its = [...idps]
  const isOff = new Set(off)
  const note = (route: Route, path: string) => {
    const request = route.request()
    if (request.method() !== 'GET') sent.push({ call: `${request.method()} ${path}`, body: request.postDataJSON() })
  }
  await page.route(/\/permissions\/surfaces/, route => {
    const path = new URL(route.request().url()).pathname.replace(/^.*\/surfaces\/?/, '')
    note(route, path)
    if (route.request().method() === 'PUT') {
      if (refuse) return json(route, { detail: refuse }, 409)
      const which = path.replace('/hatches/', ' ')
      if (route.request().postDataJSON().on) isOff.delete(which); else isOff.add(which)
      return json(route, {})
    }
    const on = (surface: string, h: ReturnType<typeof hatch>) => ({ ...h, on: !isOff.has(`${surface} ${h.hatch}`) })
    return json(route, { surfaces: [
      { id: 'sample-app:admin', display_name: 'Web admin', admin_area: true, mcp_sign_in: false,
        max_identity_providers: null, min_identity_providers: null,
        permissions: [{ key: 'ar.invoices.read', display_name: 'View Invoices' }],
        porth_permissions: [{ key: 'platform.tenants.read', display_name: 'View Tenants' }, { key: 'roles.read', display_name: 'View Roles' }],
        hatches: [
          hatch('identity-provider:auth0', { tenants: ['platform', TENANT], stays_on: 'platform admins sign in through it' }),
          hatch('identity-provider:keycloak'), hatch('identity-provider:shopify', { tenants: [TENANT, 'other'] }),
        ].map(h => on('sample-app:admin', h)) },
      { id: 'sample-app:mcp', display_name: 'Accounts tools (MCP)', admin_area: false, mcp_sign_in: true,
        max_identity_providers: 1, min_identity_providers: 0,
        permissions: [], porth_permissions: [], hatches: [hatch('identity-provider:auth0', { requires: ['client_per_hatch'] })] },
      { id: 'sample-app:supplier', display_name: 'Supplier portal', admin_area: false, mcp_sign_in: false,
        max_identity_providers: null, min_identity_providers: null,
        permissions: [], porth_permissions: [], hatches: [hatch('connector:supplierlink', { stays_on: "Porth doesn't check it yet" })] },
    ] })
  })
  await page.route(/\/claim-mapping-configs\//, route => {
    note(route, 'claims')
    return json(route, {}, 201)
  })
  await page.route(/\/tenants\/([^/]+\/idps|idps\/)/, route => {
    const method = route.request().method()
    const path = new URL(route.request().url()).pathname.replace(/^.*\/tenants\//, '')
    if (path === 'idps/hatches') return json(route, { hatches: ['auth0', 'keycloak', 'shopify']
      .filter(p => !isOff.has(`sample-app:admin identity-provider:${p}`))
      .map(protocol => ({ surface: 'sample-app:admin', surface_name: 'Web admin', protocol, needs: ['client_details'] })) })
    note(route, path.replace(`${TENANT}/`, ''))
    if (method !== 'GET' && refuse) return json(route, { detail: refuse }, 409)
    const id = path.split('/')[2]
    if (method === 'DELETE') its = its.filter(i => i.idp_id !== id)
    else if (path.endsWith('/primary')) its = its.map(i => ({ ...i, primary: i.idp_id === id }))
    else if (method === 'PUT') {
      const body = route.request().postDataJSON()
      const now = its.find(i => i.idp_id === id)
      its = now ? its.map(i => i === now ? { ...i, ...body, hatch_enabled: body.enabled } : i) : [...its, idp(id, body, body.config)]
    }
    return json(route, { idps: its })
  })
  return sent
}

test.describe('Surfaces', () => {
  test.beforeEach(async ({ page }) => {
    await mockBootstrap(page)
    await mockOrgs(page)
    await mockTenants(page)
  })

  test('a platform admin sees each surface, its hatches and who uses them', async ({ page }) => {
    await mockPorth(page)
    await page.goto('/admin/platform/tenants')
    await page.getByRole('link', { name: 'Surfaces' }).click()

    const admin = page.getByRole('region', { name: 'Web admin' })
    await expect(admin.getByText("View Invoices, and Porth's own 2")).toBeVisible()
    await expect(admin.getByRole('switch')).toHaveCount(3)
    await expect(admin.getByRole('row', { name: /Keycloak/ })).toContainText('None')
    const mcp = page.getByRole('region', { name: 'Accounts tools (MCP)' })
    await expect(mcp.getByText('Most identity providers a tenant can have here: 1.')).toBeVisible()
    await expect(mcp.getByText('Fewest a tenant must keep turned on here: 0.')).toBeVisible()
    await expect(mcp.getByText(/AI assistants \(MCP\) sign in here/)).toBeVisible()
    await expect(admin.getByText(/AI assistants/)).toHaveCount(0)
    await expect(mcp.getByText('Requires: client per hatch')).toBeVisible()

    // Porth says which can't be turned off, and why. It knows no tenants for a connector.
    await expect(admin.getByRole('switch', { name: 'Auth0 on Web admin' })).toBeDisabled()
    await expect(admin.getByText("Can't be turned off: platform admins sign in through it.")).toBeVisible()
    const supplier = page.getByRole('region', { name: 'Supplier portal' })
    await expect(supplier.getByRole('switch')).toBeDisabled()
    await expect(supplier.getByText('Not known')).toBeVisible()

    await admin.getByRole('row', { name: /Auth0/ }).getByRole('link', { name: TENANT }).click()
    await expect(page).toHaveURL(`/admin/platform/tenants/${TENANT}/hatches`)
  })

  test('turning one off asks first, naming who it affects, and it can be turned on again', async ({ page }) => {
    const sent = await mockPorth(page)
    await page.goto('/admin/platform/surfaces')
    const shopify = page.getByRole('switch', { name: 'Shopify on Web admin' })
    await expect(shopify).toBeChecked()

    page.once('dialog', asked => asked.dismiss())
    await shopify.click()
    await expect(shopify).toBeChecked()
    expect(sent).toEqual([])

    let asked = ''
    page.once('dialog', dialog => { asked = dialog.message(); return dialog.accept() })
    await shopify.click()
    await expect(shopify).not.toBeChecked()
    expect(asked).toContain('Turn off Shopify on Web admin, for every tenant?')
    expect(asked).toContain(`Nobody in ${TENANT}, other will be able to sign in with it.`)

    await shopify.click()
    await expect(shopify).toBeChecked()
    const call = 'PUT sample-app:admin/hatches/identity-provider:shopify'
    expect(sent).toEqual([{ call, body: { on: false } }, { call, body: { on: true } }])
  })

  test('a refusal is shown, and the switch stays as it was', async ({ page }) => {
    await mockPorth(page, { refuse: 'operators_sign_in_through_it: give the platform tenant another first' })
    await page.goto('/admin/platform/surfaces')
    page.once('dialog', asked => asked.accept())
    await page.getByRole('switch', { name: 'Keycloak on Web admin' }).click()
    await expect(page.getByRole('alert')).toContainText('operators_sign_in_through_it')
    await expect(page.getByRole('switch', { name: 'Keycloak on Web admin' })).toBeChecked()
    await expect(page.getByRole('switch', { name: 'Keycloak on Web admin' })).toBeEnabled()
  })
})

test("a tenant's own admin sees neither screen", async ({ page }) => {
  await mockBootstrap(page, {}, [{ ...DEFAULT_SYSTEM_ROLE, name: 'tenant-admin' }])
  await mockPorth(page)
  await page.goto('/dashboard')
  await expect(page.getByRole('link', { name: 'Claim Mapping' })).toBeVisible()
  await expect(page.getByRole('link', { name: /Surfaces|Hatches/ })).toHaveCount(0)
  for (const path of ['/admin/platform/surfaces', `/admin/platform/tenants/${TENANT}/hatches`]) {
    await page.goto(path)
    await expect(page).toHaveURL('/unauthorized')
  }
})

test.describe("A tenant's hatches", () => {
  test.beforeEach(async ({ page }) => {
    await mockBootstrap(page)
    await mockOrgs(page)
    await mockTenants(page)
  })
  const open = async (page: Page) => {
    await page.goto(`/admin/platform/tenants/${TENANT}/hatches`)
    return page.getByRole('region', { name: 'Web admin' })
  }

  test('they are grouped by surface, each with how it stands', async ({ page }) => {
    await mockPorth(page, { off: ['sample-app:admin identity-provider:keycloak'], idps: [
      STAFF, STORE,
      idp('waiting', { connection: { stage: 'waiting', code_expires_at: 1797727108, connected_at: null } }, { protocol: 'shopify', provider_org_id: 'b.myshopify.com' }),
      idp('resting', { enabled: false, hatch_enabled: false }), idp('switched-off', {}, { protocol: 'keycloak' }),
      idp('generic', {}, { protocol: 'oidc', issuer: 'https://login.example/' }),
      idp('lost', {}, { surface: undefined }),
      idp('assistants', {}, { surface: 'sample-app:mcp' }),
    ] })
    await mockRoles(page)
    await mockPermissions(page)
    await page.goto('/admin/platform/tenants')
    await page.getByRole('button', { name: 'Manage →' }).first().click()
    await page.getByRole('main').getByRole('link', { name: 'Hatches' }).click()
    const admin = page.getByRole('region', { name: 'Web admin' })
    const row = (name: string) => page.getByRole('listitem', { name, exact: true })
    await expect(admin.getByRole('listitem')).toHaveCount(6)
    await expect(row('Acme login')).toContainText('Auth0')
    await expect(row('Acme login')).toContainText('Main')
    await expect(row('Shopify')).toContainText('acme.myshopify.com')
    await expect(row('Shopify').getByText('On', { exact: true })).toBeVisible()
    await expect(row('waiting')).toContainText('Waiting')
    await expect(row('resting').getByText('Off', { exact: true })).toBeVisible()
    await expect(row('switched-off')).toContainText('Turned off for every tenant')
    // Nothing here accepts a generic provider, and the form has no fields for one.
    await expect(row('generic')).toContainText('Not accepted here')
    await expect(row('generic').getByRole('button')).toHaveText(['Turn off', 'Remove'])
    await expect(page.getByRole('region', { name: 'On no surface' }).getByRole('listitem')).toHaveCount(1)
    const mcp = page.getByRole('region', { name: 'Accounts tools (MCP)' })
    await expect(mcp.getByRole('listitem')).toHaveCount(1)
    await expect(mcp.getByText('Up to 1 identity provider')).toBeVisible()
    await expect(mcp.getByText(/AI assistants sign in with this one/)).toBeVisible()
    // The web admin has one of each it takes, and the MCP surface its one.
    await expect(page.getByRole('button', { name: '+ Add' })).toHaveCount(0)
    // Only one that works can become the main one, and not one AI assistants sign in with.
    await expect(page.getByRole('button', { name: 'Make main' })).toHaveCount(1)
    await expect(mcp.getByRole('button')).toHaveText(['Edit', 'Turn off', 'Remove'])
  })

  test('one is added for AI assistants, and only one', async ({ page }) => {
    const sent = await mockPorth(page)
    await open(page)
    const mcp = page.getByRole('region', { name: 'Accounts tools (MCP)' })
    await expect(mcp.getByText(/AI assistants sign in with the tenant's main identity provider until/)).toBeVisible()
    await mcp.getByRole('button', { name: '+ Add' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add an identity provider' })
    // What the MCP surface takes, though the web admin already has an Auth0.
    await expect(dialog.getByLabel('Identity Provider', { exact: true }).locator('option')).toHaveText(['Auth0'])
    await dialog.getByLabel('Domain', { exact: true }).fill('e2e.eu.auth0.com')
    await dialog.getByLabel('Client ID', { exact: true }).fill('assistants-client')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)

    await expect(mcp.getByRole('listitem', { name: 'Auth0 · Accounts tools (MCP)' })).toBeVisible()
    await expect(mcp.getByRole('button', { name: '+ Add' })).toHaveCount(0)
    expect(sent.map(s => s.call)).toEqual(['PUT idps/auth0-2', 'POST claims'])
    expect(sent[0].body).toMatchObject({
      display_name: 'Auth0 · Accounts tools (MCP)',
      config: { protocol: 'auth0', client_id: 'assistants-client', surface: 'sample-app:mcp' },
    })
  })

  test('one is turned off, made the main one and removed, and the main one can only be edited', async ({ page }) => {
    const sent = await mockPorth(page)
    const admin = await open(page)
    const staff = admin.getByRole('listitem', { name: 'Acme login' })
    const store = admin.getByRole('listitem', { name: 'Shopify' })
    await expect(staff.getByRole('button')).toHaveText(['Edit'])

    page.once('dialog', asked => asked.accept())
    await store.getByRole('button', { name: 'Turn off' }).click()
    await expect(store.getByText('Off', { exact: true })).toBeVisible()
    await expect(store.getByRole('button', { name: 'Make main' })).toHaveCount(0)
    await store.getByRole('button', { name: 'Turn on' }).click()
    await store.getByRole('button', { name: 'Make main' }).click()
    await expect(store).toContainText('Main')
    page.once('dialog', asked => asked.accept())
    await staff.getByRole('button', { name: 'Remove' }).click()
    await expect(staff).toHaveCount(0)

    expect(sent.map(s => s.call)).toEqual([
      'PUT idps/shopify', 'PUT idps/shopify', 'PUT idps/shopify/primary', 'DELETE idps/auth0'])
    // The whole provider goes back, and only what was pressed is different.
    const { display_name, description, shareable, config } = STORE
    expect(sent[0].body).toEqual({ display_name, description, shareable, config, enabled: false })
    expect(sent[1].body).toEqual({ display_name, description, shareable, config, enabled: true })
  })

  test('one is added with the same fields and the same save as Edit Tenant', async ({ page }) => {
    const sent = await mockPorth(page)
    const admin = await open(page)
    await admin.getByRole('button', { name: '+ Add' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add an identity provider' })
    await expect(dialog.getByLabel('Identity Provider', { exact: true }).locator('option')).toHaveText(['Keycloak'])
    await dialog.getByLabel('Server URL', { exact: true }).fill('keycloak.example.com')
    await dialog.getByLabel('Realm', { exact: true }).fill('acme')
    await dialog.getByLabel('Client ID', { exact: true }).fill('client-2')
    await expect(dialog.getByLabel('Roles Claim', { exact: true })).toHaveValue('realm_access.roles')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(admin.getByRole('listitem', { name: 'Keycloak' })).toBeVisible()
    expect(sent.map(s => s.call)).toEqual(['PUT idps/keycloak', 'POST claims'])
    expect(sent[0].body).toMatchObject({ config: { protocol: 'keycloak', surface: 'sample-app:admin' } })
  })

  test('a save that is refused says so and keeps what was typed', async ({ page }) => {
    await mockPorth(page, { refuse: 'hatch_switched_off: turned off in this environment' })
    const admin = await open(page)
    await admin.getByRole('listitem', { name: 'Acme login' }).getByRole('button', { name: 'Edit' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit Acme login' })
    await dialog.getByLabel('Client ID', { exact: true }).fill('client-9')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog.getByRole('alert')).toContainText('hatch_switched_off')
    await expect(dialog.getByLabel('Client ID', { exact: true })).toHaveValue('client-9')
  })
})
