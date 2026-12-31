/**
 * Where sign-in leaves people (PORTH-791). Porth returns them to the address they were on, and in a
 * shared tab that can be a page of whoever used it before: a clerk signing in after a tenant admin
 * was told "Access denied" and had no way on.
 */
import { test, expect, type Page } from '@playwright/test'
import { mockBootstrap, mockSampleApis, DEFAULT_SYSTEM_ROLE } from '../helpers/mocks'

const APPROVER_GROUPS = '/admin/tenant/approver-groups'
const denied = (page: Page) => page.getByRole('heading', { name: 'Access denied' })

const role = (name: string) => ({ ...DEFAULT_SYSTEM_ROLE, id: `role-${name}`, name })

/** Nobody is signed in until Porth's login has been visited, which signs them in and goes back to
 *  return_to, as Porth does. With `endsWhileOpen` the page opens signed in and its first call to Porth
 *  is refused, as when a session ends. Answers the logins it saw. */
async function signedOutUntilLogin(page: Page, roles: string[], endsWhileOpen = false): Promise<URL[]> {
  await page.addInitScript((open) => {
    const signedIn = open || sessionStorage.getItem('e2e.session') !== null
    Object.assign(globalThis, { __E2E_SESSION__: signedIn ? {} : null })
  }, endsWhileOpen)
  await mockBootstrap(page, undefined, roles.map(role))
  await mockSampleApis(page)
  const logins: URL[] = []
  if (endsWhileOpen) {
    await page.route(/\/users\/me($|\?)/, (route) => logins.length
      ? route.fallback()
      : route.fulfill({ status: 401, contentType: 'application/json', body: '{}' }))
  }
  await page.route(/\/auth\/login(\?|$)/, async (route) => {
    logins.push(new URL(route.request().url()))
    await route.fulfill({
      status: 200, contentType: 'text/html',
      body: `<script>
        sessionStorage.setItem('e2e.session', '1')
        location.replace(new URLSearchParams(location.search).get('return_to'))
      </script>`,
    })
  })
  return logins
}

async function signIn(page: Page) {
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
}

test('a clerk who signs in on an admin page lands on the dashboard', async ({ page }) => {
  const logins = await signedOutUntilLogin(page, ['ar-clerk'])
  await page.goto(APPROVER_GROUPS)
  await signIn(page)

  await expect(page).toHaveURL('/dashboard')
  await expect(denied(page)).toHaveCount(0)
  expect(logins.map((l) => new URL(l.searchParams.get('return_to') ?? '').pathname)).toEqual([APPROVER_GROUPS])
})

test('so does one whose session ended while the page was open', async ({ page }) => {
  const logins = await signedOutUntilLogin(page, ['ar-clerk'], true)
  await page.goto(APPROVER_GROUPS)

  await expect(page).toHaveURL('/dashboard')
  await expect(page.getByRole('link', { name: 'Dashboard' })).toBeVisible()
  await expect(denied(page)).toHaveCount(0)
  expect(logins).toHaveLength(1)
})

test('a page their role can open is where they come back to', async ({ page }) => {
  await signedOutUntilLogin(page, ['ar-clerk'])
  await page.goto('/ar?status=draft')
  await signIn(page)

  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
  await expect(page).toHaveURL('/ar?status=draft')
})

test('once signed in, a page they can\'t open is still refused, with a way back', async ({ page }) => {
  await signedOutUntilLogin(page, ['ar-clerk'])
  await page.goto(APPROVER_GROUPS)
  await signIn(page)
  await expect(page).toHaveURL('/dashboard')

  await page.goto(APPROVER_GROUPS)
  await expect(denied(page)).toBeVisible()
  await page.reload()
  await expect(denied(page)).toBeVisible()
  await page.getByRole('link', { name: 'Go to the dashboard' }).click()
  await expect(page).toHaveURL('/dashboard')
})

for (const [who, roles] of [['no role', []], ['a supplier\'s role', ['supplier']], ['a shopper\'s role', ['storefront-shopper']]] as const) {
  test(`someone with ${who} is told so once, not sent round`, async ({ page }) => {
    const logins = await signedOutUntilLogin(page, [...roles])
    await page.goto(APPROVER_GROUPS)
    await signIn(page)

    await expect(denied(page)).toBeVisible()
    await expect(page).toHaveURL('/unauthorized')
    await expect(page.getByRole('link', { name: 'Go to the dashboard' })).toHaveCount(0)
    await page.waitForTimeout(1000)
    await expect(page).toHaveURL('/unauthorized')
    expect(logins).toHaveLength(1)
  })
}

test('a session that ended on "Access denied" gets the sign-in screen, then the dashboard', async ({ page }) => {
  await signedOutUntilLogin(page, ['ar-clerk'])
  await page.goto('/unauthorized')
  await signIn(page)
  await expect(page).toHaveURL('/dashboard')
})

test('coming back to "Access denied" itself goes to the dashboard', async ({ page }) => {
  const logins = await signedOutUntilLogin(page, ['ar-clerk'], true)
  await page.goto('/unauthorized')

  await expect(page).toHaveURL('/dashboard')
  expect(new URL(logins[0].searchParams.get('return_to') ?? '').pathname).toBe('/unauthorized')
})

test('a platform admin goes to Tenants, where they always land', async ({ page }) => {
  await signedOutUntilLogin(page, ['platform-admin'])
  await page.goto('/templates')
  await signIn(page)
  await expect(page).toHaveURL('/admin/platform/tenants')

  await page.goto('/templates')
  await expect(denied(page)).toBeVisible()
  await page.getByRole('link', { name: 'Go to Tenants' }).click()
  await expect(page).toHaveURL('/admin/platform/tenants')
})

for (const [provider, claims, shown] of [
  ['Keycloak', { realm_access: { roles: ['ar-clerk'] } }, '(realm_access.roles): [ar-clerk]'],
  ['Auth0', { 'https://porth.ems.estynsoftware.io/roles': ['ar-clerk'] }, '(https://porth.ems.estynsoftware.io/roles): [ar-clerk]'],
  ['a provider whose claim it doesn\'t know', { groups: ['ar-clerk'] }, null],
] as const) {
  test(`with a role from ${provider}, "Access denied" doesn't blame the claim mapping`, async ({ page }) => {
    await page.addInitScript((theirs) => { Object.assign(globalThis, { __E2E_SESSION__: { claims: theirs } }) }, claims)
    await mockBootstrap(page, undefined, [role('ar-clerk')])
    await page.goto(APPROVER_GROUPS)

    await expect(denied(page)).toBeVisible()
    await expect(page.getByText('Porth roles (DynamoDB): [ar-clerk]')).toBeVisible()
    await expect(page.getByText(/missing or empty|claim mapping/)).toHaveCount(0)
    if (shown) await expect(page.getByText(`JWT roles claim ${shown}`)).toBeVisible()
    else await expect(page.getByText('JWT roles claim')).toHaveCount(0)
  })
}
