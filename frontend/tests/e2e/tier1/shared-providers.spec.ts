// Shared identity providers (PORTH-669): defined once under Shared providers, and picked for a
// tenant's hatch or a new tenant. Porth is mocked: what matters here is what each screen shows,
// what it asks before, and what it sends.
import { test, expect, type Page, type Route } from '@playwright/test'
import { mockBootstrap, mockOrgs, mockTenants, DEFAULT_SYSTEM_ROLE, DEFAULT_TENANT } from '../helpers/mocks'

const TENANT = DEFAULT_TENANT.tenant_id
const ADDRESSES = { browser: 'https://api.e2e.example/porth/auth/callback', mcp: 'https://api.e2e.example/porth/oauth/callback' }
const ROLES = { schema_version: '2.0', fields: [
  { name: 'roles', source: 'realm_access.roles', type: 'collection', required: false, ops: [{ op: 'resolve_roles' }] },
  { name: 'team', source: 'team', type: 'string', required: false, ops: [] }], default_roles: [] }
const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

const realm = 'https://keycloak.example.com/realms/support'
const SUPPORT = {
  idp_id: 'acme-support', tenant_id: 'platform', display_name: 'Acme Support', description: 'Our support partner',
  enabled: true, org_per_tenant: false, client_secret_set: true, hatches: 2, surfaces: ['sample-app:admin', 'sample-app:mcp'],
  clients: { 'sample-app:mcp': { client_id: 'support-mcp', client_secret_set: false } }, callback_addresses: ADDRESSES,
  config: { protocol: 'keycloak', issuer: realm, jwks_uri: `${realm}/protocol/openid-connect/certs`, client_id: 'support-admin', surface: 'sample-app:admin' },
}
/** One application, with an organization for each tenant. */
const APP = {
  ...SUPPORT, idp_id: 'estyn', display_name: 'Estyn', description: '', org_per_tenant: true, client_secret_set: false, hatches: 0,
  surfaces: ['sample-app:admin'], clients: {},
  config: { protocol: 'auth0', issuer: 'https://e2e.eu.auth0.com/', jwks_uri: 'https://e2e.eu.auth0.com/.well-known/jwks.json', client_id: 'estyn-app', surface: 'sample-app:admin' },
}
const own = (idp_id: string, more: Record<string, unknown> = {}, config: Record<string, unknown> = {}) => ({
  idp_id, provider_id: idp_id, display_name: idp_id, description: '', primary: false, enabled: true, hatch_enabled: true,
  shareable: false, shared: false, connection: null, ...more, config: { ...APP.config, client_id: `${idp_id}-client`, ...config },
})
const linked = (more: Record<string, unknown> = {}) => own('acme-support',
  { display_name: 'Acme Support', shared: true, provider_id: 'acme-support', ...more }, SUPPORT.config)
type Idp = ReturnType<typeof own>

/** Porth, as far as these screens use it. Answers what was sent to it, in order. */
async function mockPorth(page: Page, { idps = [own('auth0', { primary: true })] as Idp[], shared = [SUPPORT, APP], refuse = '' } = {}) {
  const sent: { call: string; body: Record<string, unknown> | null }[] = []
  const note = (route: Route, path: string) => {
    const request = route.request()
    if (request.method() !== 'GET') sent.push({ call: `${request.method()} ${path}`, body: request.postDataJSON() })
  }
  let its = [...idps]
  const surface = (id: string, display_name: string, kinds: string[], max: number | null = null) => ({
    id, display_name, admin_area: id.endsWith('admin'), mcp_sign_in: id.endsWith('mcp'), max_identity_providers: max, min_identity_providers: null,
    permissions: [], porth_permissions: [], hatches: kinds.map(name =>
      ({ hatch: `identity-provider:${name}`, source: 'identity-provider', name, requires: [], on: true, stays_on: null, tenants: [] })) })
  await page.route(/\/permissions\/surfaces$/, route => json(route, { surfaces: [
    surface('sample-app:admin', 'Web admin', ['auth0', 'keycloak']), surface('sample-app:mcp', 'Accounts tools (MCP)', ['auth0', 'keycloak'], 1),
    surface('sample-app:supplier', 'Supplier portal', []),
  ] }))
  await page.route(/\/claim-mapping-configs\//, route => {
    const url = new URL(route.request().url())
    if (route.request().method() === 'GET') return json(route, { mapping_source: ROLES })
    note(route, `claims ${url.searchParams.get('tenant_id')} ${url.searchParams.get('idp_id')}`)
    return json(route, {}, 201)
  })
  await page.route(/\/shared-idps(\/|\?|$)/, route => {
    const url = new URL(route.request().url())
    const id = url.pathname.split('/shared-idps')[1].slice(1)
    note(route, `shared ${id}${url.search}`)
    if (route.request().method() !== 'GET') return refuse ? json(route, { detail: refuse }, 409) : json(route, { ...SUPPORT, idp_id: id })
    if (!id) return json(route, { shared_idps: shared, callback_addresses: ADDRESSES })
    return json(route, { ...SUPPORT, used_by: [
      { tenant_id: TENANT, hatch_id: 'acme-support', surface: 'sample-app:admin', primary: false, enabled: true, provider_org_id: null },
      { tenant_id: 'beta', hatch_id: 'acme-support', surface: 'sample-app:mcp', primary: true, enabled: false, provider_org_id: null }] })
  })
  await page.route(/\/tenants\/[^/]+\/hatches\//, route => {
    const [tenant, , id] = new URL(route.request().url()).pathname.replace(/^.*\/tenants\//, '').split('/')
    note(route, `${tenant} hatch ${id}`)
    if (refuse) return json(route, { detail: refuse }, 409)
    const { enabled = true, provider, surface } = route.request().postDataJSON() ?? {}
    its = its.filter(i => i.idp_id !== id)
    if (route.request().method() === 'PUT') {
      const from = shared.find(s => s.idp_id === provider.shared)!
      its.push(own(id, { shared: true, provider_id: from.idp_id, display_name: from.display_name, enabled, hatch_enabled: enabled }, { ...from.config, surface }))
    }
    return json(route, {})
  })
  await page.route(/\/tenants\/([^/]+\/idps|idps\/)/, route => {
    const path = new URL(route.request().url()).pathname.replace(/^.*\/tenants\//, '')
    if (path === 'idps/hatches') return json(route, { hatches: ['auth0', 'keycloak'].map(protocol =>
      ({ surface: 'sample-app:admin', surface_name: 'Web admin', protocol, needs: ['client_details'] })) })
    note(route, path)
    if (path === 'platform/idps') return json(route, { idps: [own('platform-login', { display_name: 'Estyn platform', primary: true })] })
    return json(route, { idps: its })
  })
  return sent
}

test.beforeEach(async ({ page }) => {
  await mockBootstrap(page)
  await mockOrgs(page)
  await mockTenants(page)
})

test.describe('Shared providers', () => {
  const open = async (page: Page) => {
    await page.goto('/admin/platform/tenants')
    await page.getByRole('link', { name: 'Shared providers' }).click()
    return page.getByRole('listitem', { name: 'Acme Support', exact: true })
  }

  test('each one says what it is for and where it is used', async ({ page }) => {
    await mockPorth(page)
    const support = await open(page)
    await expect(support).toContainText('Acme Support · Keycloak')
    await expect(support).toContainText('Our support partner')
    await expect(support).toContainText('For Web admin, Accounts tools (MCP)')
    await expect(page.getByRole('listitem', { name: 'Estyn', exact: true }).getByRole('button', { name: 'Not used' })).toBeDisabled()
    await support.getByRole('button', { name: 'Used on 2 hatches' }).click()
    const where = page.getByRole('list', { name: 'Where Acme Support is used' })
    await expect(where.getByRole('listitem')).toHaveText([
      `${TENANT} · Web admin`, 'beta · Accounts tools (MCP) · its main one · off'])
    await where.getByRole('link', { name: TENANT }).click()
    await expect(page).toHaveURL(`/admin/platform/tenants/${TENANT}/hatches`)
  })

  test('one is added, with a client for each surface it is for, and its claim mapping', async ({ page }) => {
    const sent = await mockPorth(page)
    await open(page)
    await page.getByRole('button', { name: '+ Add' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add a shared provider' })
    await expect(dialog.getByText(ADDRESSES.browser)).toBeVisible()
    // Shopify can't be shared: a store is one tenant's.
    await expect(dialog.getByLabel('Identity Provider', { exact: true }).locator('option')).toHaveText(['Auth0', 'Keycloak'])
    await dialog.getByLabel('Name', { exact: true }).fill('Acme Support!')
    await dialog.getByLabel('Identity Provider', { exact: true }).selectOption({ label: 'Keycloak' })
    await dialog.getByLabel('Server URL', { exact: true }).fill('keycloak.example.com')
    await dialog.getByLabel('Realm', { exact: true }).fill('support')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog.getByRole('alert')).toHaveText('Give it a client for at least one surface.')
    // Only the surfaces that take it are asked about.
    await expect(dialog.getByRole('group')).toHaveCount(3) // the two surfaces, in their fieldset
    const admin = dialog.getByRole('group', { name: 'Web admin' })
    await admin.getByLabel('Web admin client ID').fill('support-admin')
    await admin.getByLabel('Client secret').fill('s3cret')
    await dialog.getByLabel('Accounts tools (MCP) client ID').fill('support-mcp')
    await dialog.getByLabel('Organization at the provider').selectOption({ label: 'One, for everybody' })
    await dialog.getByLabel('Organization alias').fill('acme-staff')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)

    // Its id is free, and it is the platform tenant's: so is its mapping.
    expect(sent.map(s => s.call)).toEqual(['PUT shared acme-support-2', 'POST claims platform acme-support-2'])
    expect(sent[0].body).toEqual({
      display_name: 'Acme Support!', description: '', enabled: true, org_per_tenant: false, client_secret: 's3cret',
      clients: { 'sample-app:mcp': { client_id: 'support-mcp' } },
      config: {
        protocol: 'keycloak', issuer: realm, client_id: 'support-admin', surface: 'sample-app:admin', provider_org_id: 'acme-staff',
        jwks_uri: `${realm}/protocol/openid-connect/certs`, authorization_endpoint: `${realm}/protocol/openid-connect/auth`,
        token_endpoint: `${realm}/protocol/openid-connect/token`, end_session_endpoint: `${realm}/protocol/openid-connect/logout`,
        revocation_endpoint: `${realm}/protocol/openid-connect/revoke`,
      },
    })
    expect(sent[1].body).toMatchObject({ mapping_source: { fields: [{ name: 'roles', source: 'realm_access.roles' }] } })
  })

  test('editing one keeps its secrets and its mapping, unless they are changed', async ({ page }) => {
    const sent = await mockPorth(page)
    const support = await open(page)
    await support.getByRole('button', { name: 'Edit' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit Acme Support' })
    await expect(dialog.getByLabel('Identity Provider', { exact: true })).toBeDisabled()
    await expect(dialog.getByRole('group', { name: 'Web admin' }).getByLabel('Client secret')).toHaveAttribute('placeholder', 'Saved')
    await expect(dialog.getByLabel('Roles Claim')).toHaveValue('realm_access.roles')
    await dialog.getByLabel('Description').fill('Second line')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)
    expect(sent.map(s => s.call)).toEqual(['PUT shared acme-support'])
    expect(sent[0].body).toMatchObject({ description: 'Second line', clients: { 'sample-app:mcp': { client_id: 'support-mcp' } } })
    expect(sent[0].body).not.toHaveProperty('client_secret')

    // Another claim is a new version of the same mapping, with the rest of it as it was. A
    // surface left without a client goes, and the next one's client is the provider's own.
    await support.getByRole('button', { name: 'Edit' }).click()
    await dialog.getByLabel('Roles Claim').fill('groups')
    await dialog.getByLabel('Web admin client ID').fill('')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)
    expect(sent[1].body).toMatchObject({ clients: {}, config: { client_id: 'support-mcp', surface: 'sample-app:mcp' } })
    expect(sent[2]).toMatchObject({ call: 'POST claims platform acme-support', body: {
      mapping_source: { ...ROLES, fields: [{ ...ROLES.fields[0], source: 'groups' }, ROLES.fields[1]] } } })
  })

  test('deleting one names the tenants it is taken from, and a refusal is shown', async ({ page }) => {
    const sent = await mockPorth(page, { refuse: "it is beta's main provider: make another one the main one first" })
    const support = await open(page)
    let asked = ''
    page.once('dialog', dialog => { asked = dialog.message(); return dialog.accept() })
    await support.getByRole('button', { name: 'Delete' }).click()
    await expect(page.getByRole('alert')).toContainText("it is beta's main provider")
    expect(asked).toContain(`It is removed from ${TENANT}, beta.`)
    expect(sent.map(s => s.call)).toEqual(['DELETE shared acme-support?remove_links=true'])
    await expect(support).toBeVisible()
  })

  test("the platform's own can be shared, with nothing entered again", async ({ page }) => {
    const sent = await mockPorth(page)
    await open(page)
    page.once('dialog', asked => asked.accept())
    await page.getByRole('region', { name: "The platform's own" }).getByRole('button', { name: 'Share' }).click()
    await expect.poll(() => sent).toEqual([
      { call: 'PUT shared platform-login', body: { display_name: 'Estyn platform', description: '', enabled: true } }])
  })

  test("a tenant's own admin can't open it", async ({ page }) => {
    await mockBootstrap(page, {}, [{ ...DEFAULT_SYSTEM_ROLE, name: 'tenant-admin' }])
    await mockPorth(page)
    await page.goto('/admin/platform/shared-providers')
    await expect(page).toHaveURL('/unauthorized')
  })
})

test.describe("A tenant's hatch", () => {
  const open = async (page: Page) => {
    await page.goto(`/admin/platform/tenants/${TENANT}/hatches`)
    return page.getByRole('region', { name: 'Web admin' })
  }

  test('one is linked to a shared provider, and nothing else is asked', async ({ page }) => {
    const sent = await mockPorth(page)
    const admin = await open(page)
    await admin.getByRole('button', { name: '+ Add' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add an identity provider' })
    await expect(dialog.getByRole('radio', { name: "This tenant's own" })).toBeChecked()
    await dialog.getByRole('radio', { name: 'A shared provider' }).check()
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
    await dialog.getByLabel('Shared provider', { exact: true }).selectOption({ label: 'Acme Support (Keycloak)' })
    await expect(dialog.getByRole('textbox')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)

    const support = admin.getByRole('listitem', { name: 'Acme Support' })
    await expect(support).toContainText('Shared')
    await expect(support.getByRole('button')).toHaveText(['Make main', 'Turn off', 'Remove'])
    expect(sent).toEqual([{ call: `PUT ${TENANT} hatch acme-support`, body: { provider: { shared: 'acme-support' }, surface: 'sample-app:admin' } }])
  })

  test("the tenant's organization is asked for where each has its own", async ({ page }) => {
    // The id of its link is free: it has an "estyn" of its own.
    const sent = await mockPorth(page, { idps: [own('estyn', { primary: true })] })
    const admin = await open(page)
    await admin.getByRole('button', { name: '+ Add' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add an identity provider' })
    await dialog.getByRole('radio', { name: 'A shared provider' }).check()
    await dialog.getByLabel('Shared provider', { exact: true }).selectOption({ label: 'Estyn (Auth0)' })
    await dialog.getByLabel('Auth0 Organization ID').fill('org_acme')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)
    const name = admin.getByRole('listitem', { name: 'Estyn', exact: true })
    page.once('dialog', asked => asked.accept())
    await expect(name).toBeVisible()
    expect(sent).toEqual([{ call: `PUT ${TENANT} hatch estyn-2`, body: {
      provider: { shared: 'estyn' }, surface: 'sample-app:admin', provider_org_id: 'org_acme' } }])
  })

  test('only one for the surface is offered, and only the link is turned off or removed', async ({ page }) => {
    const sent = await mockPorth(page, { idps: [own('auth0', { primary: true }), linked()] })
    const admin = await open(page)
    // AI assistants' surface takes one that has a client for it; the web admin has it already.
    const mcp = page.getByRole('region', { name: 'Accounts tools (MCP)' })
    await mcp.getByRole('button', { name: '+ Add' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add an identity provider' })
    await dialog.getByRole('radio', { name: 'A shared provider' }).check()
    await expect(dialog.getByLabel('Shared provider', { exact: true }).locator('option')).toHaveText(['Select one…', 'Acme Support (Keycloak)'])
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    const support = admin.getByRole('listitem', { name: 'Acme Support' })
    page.once('dialog', asked => asked.accept())
    await support.getByRole('button', { name: 'Turn off' }).click()
    await expect(support.getByRole('button', { name: 'Turn on' })).toBeVisible()
    let asked = ''
    page.once('dialog', dialog => { asked = dialog.message(); return dialog.accept() })
    await support.getByRole('button', { name: 'Remove' }).click()
    await expect(support).toHaveCount(0)
    expect(asked).toContain('It stays under Shared providers.')
    expect(sent).toEqual([
      { call: `PUT ${TENANT} hatch acme-support`, body: { provider: { shared: 'acme-support' }, surface: 'sample-app:admin', enabled: false } },
      { call: `DELETE ${TENANT} hatch acme-support`, body: null }])
  })

  test('one that is off for everybody says so', async ({ page }) => {
    await mockPorth(page, { idps: [own('auth0', { primary: true }), linked({ enabled: false })] })
    const admin = await open(page)
    await expect(admin.getByRole('listitem', { name: 'Acme Support' })).toContainText('Off in every tenant')
  })
})

test.describe('A new or edited tenant', () => {
  test('New Tenant takes a shared provider, with no roles claim to give', async ({ page }) => {
    const sent = await mockPorth(page)
    await page.route(/\/tenants\/$/, route => route.request().method() === 'PUT' ? json(route, DEFAULT_TENANT, 201) : route.fallback())
    await page.goto('/admin/platform/tenants')
    await page.getByRole('button', { name: '+ New Tenant' }).click()
    await page.getByLabel('Organization', { exact: true }).selectOption({ index: 1 })
    await page.getByRole('button', { name: 'Next' }).click()
    await page.getByLabel('Tenant ID', { exact: true }).fill('ems-test')
    await page.getByLabel('Display Name', { exact: true }).fill('EMS Test')
    await page.getByRole('button', { name: 'Next' }).click()
    await page.getByRole('radio', { name: 'A shared provider' }).check()
    await expect(page.getByRole('button', { name: 'Next' })).toBeDisabled()
    await page.getByLabel('Shared provider', { exact: true }).selectOption({ label: 'Estyn (Auth0)' })
    await page.getByLabel('Auth0 Organization ID').fill('org_test')
    await page.getByRole('button', { name: 'Next' }).click()
    await expect(page.getByLabel('Roles Claim', { exact: true })).toHaveCount(0)
    await expect(page.getByText(/For Estyn, the role name it gives/)).toBeVisible()
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.getByRole('heading', { name: 'New Tenant' })).toHaveCount(0)
    expect(sent).toEqual([{ call: 'PUT ems-test hatch estyn', body: {
      provider: { shared: 'estyn' }, surface: 'sample-app:admin', provider_org_id: 'org_test' } }])
  })

  test('Edit Tenant shows it, and leaves it alone', async ({ page }) => {
    const sent = await mockPorth(page, { idps: [linked({ primary: true })] })
    await page.route(/\/tenants\/[^/]+$/, route => route.request().method() === 'PATCH' ? json(route, DEFAULT_TENANT) : route.fallback())
    await page.goto('/admin/platform/tenants')
    await expect(page.getByRole('button', { name: 'Acme Support' }).first()).toBeVisible()
    await page.getByRole('button', { name: 'Edit' }).first().click()
    const dialog = page.getByRole('dialog', { name: 'Edit Tenant' })
    const support = dialog.getByRole('region', { name: 'Acme Support identity provider' })
    await expect(support).toContainText('Its details are kept under Shared providers')
    await expect(support.getByRole('textbox')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)
    expect(sent).toEqual([])
  })
})
