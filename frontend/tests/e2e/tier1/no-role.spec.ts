/**
 * Someone who signs in and has no role is told so, and where their role comes from. The page
 * once blamed a missing Auth0 claim whoever they signed in with, and sent someone from
 * Shopify looking for a role that Shopify never sends.
 */
import { test, expect } from '@playwright/test'
import { mockBootstrap, DEFAULT_SYSTEM_ROLE } from '../helpers/mocks'

test('from Shopify, it names the store and no claim', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(globalThis, {
      __E2E_SESSION__: {
        sub: 'shopify:acme.myshopify.com:1', email: 'ada@acme.example', claims: { shop: 'acme.myshopify.com' },
      },
    })
  })
  await mockBootstrap(page, undefined, [], [])
  await page.goto('/')

  await expect(page).toHaveURL(/unauthorized/)
  await expect(page.getByText("You're signed in, but you have no role in test-tenant")).toBeVisible()
  await expect(page.getByText('test-tenant must have a role with exactly the same name')).toBeVisible()
  await expect(page.getByText('the EMS app in acme.myshopify.com', { exact: true })).toBeVisible()
  await expect(page.getByText('claim')).toHaveCount(0)
})

test('from anywhere else, it still shows the claim the roles come from', async ({ page }) => {
  await mockBootstrap(page, undefined, [], [])
  await page.goto('/')

  await expect(page.getByText('Ask an administrator to give you one')).toBeVisible()
  await expect(page.getByText('JWT roles claim')).toBeVisible()
  await expect(page.getByText('check the claim mapping')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Go to the dashboard' })).toHaveCount(0)
  await expect(page.getByText('Shopify')).toHaveCount(0)
})

test('someone with a role is told only that the page is not for them', async ({ page }) => {
  await mockBootstrap(page, undefined, [{ ...DEFAULT_SYSTEM_ROLE, name: 'viewer' }])
  await page.goto('/approvals')

  await expect(page.getByText("doesn't have permission to open this page")).toBeVisible()
  await expect(page.getByText('you have no role')).toHaveCount(0)
  // Porth found them a role, so the claim mapping worked, whatever claim it read (PORTH-791).
  await expect(page.getByText('claim mapping')).toHaveCount(0)

  await page.getByRole('link', { name: 'Go to the dashboard' }).click()
  await expect(page).toHaveURL('/dashboard')
})
