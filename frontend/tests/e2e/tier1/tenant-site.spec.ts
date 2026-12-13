/**
 * A tenant's site is EMS, and says which tenant it is. It once called itself "Porth Admin"
 * and opened a tenant admin on Roles, so someone arriving from Shopify took it for the
 * platform console.
 */
import { test, expect } from '@playwright/test'
import { mockBootstrap, mockRoles, mockSampleApis, DEFAULT_SYSTEM_ROLE } from '../helpers/mocks'

const TENANT_ADMIN = { ...DEFAULT_SYSTEM_ROLE, id: 'role-tenant-admin', name: 'tenant-admin' }

test('a tenant admin lands in EMS, in their own tenant', async ({ page }) => {
  await mockBootstrap(page, undefined, [TENANT_ADMIN])
  await mockSampleApis(page)
  await mockRoles(page)
  await page.goto('/')

  await expect(page).toHaveURL(/\/dashboard$/)
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()
  await expect(page.getByRole('banner')).toContainText('test-tenant')
  await expect(page.getByRole('navigation')).toContainText('EMS')
  await expect(page.getByText('Porth Admin')).toHaveCount(0)
  await expect(page).toHaveTitle('EMS - test-tenant')

  await page.getByRole('link', { name: 'Roles' }).click()
  await expect(page.getByRole('heading', { name: 'Roles', exact: true })).toBeVisible()
})

test('a platform admin still lands on Tenants', async ({ page }) => {
  await mockBootstrap(page)
  await page.goto('/')
  await expect(page).toHaveURL(/\/admin\/platform\/tenants$/)
})
