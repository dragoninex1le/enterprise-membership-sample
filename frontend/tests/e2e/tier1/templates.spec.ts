// An invoice template belongs to a group, as a glossary term does (PORTH-789): the page says
// which, hands it to another of the person's groups for templates, and proposes it, in one
// choice, to its next step (the whole tenant before the organisation) or to a group an admin
// made. The sample app and Porth are mocked.
import { test, expect, type Page, type Route } from '@playwright/test'
import { mockBootstrap, DEFAULT_PLATFORM_ADMIN_ROLE } from '../helpers/mocks'

const json = (route: Route, body: unknown) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
const WHOLE = 'acme:tenant:sample-app:invoice-templates'
const PERMISSIONS = ['templates.read', 'templates.write', 'templates.share']

const template = (id: string, name: string, owner_group: string, shared: string[] = [], groups: unknown[] = []) => ({
  object_id: `acme:${id}`, name, header: '', footer: '', payment_terms: '', accent_colour: '#1f4e79', owner_tenant_id: 'acme',
  owner_organization_id: 'org-1', owner_group, conditions: [], take_up_allowed: false, held: [], returned: [],
  status: { shared, groups, waiting: [], widest: shared[shared.length - 1] ?? null, edits_decided_at: shared[shared.length - 1] ?? null } })

async function mockTemplates(page: Page, templates: unknown[], owner_groups: string[], default_group: string, permissions = PERMISSIONS) {
  const sent: unknown[] = []
  await mockBootstrap(page, { tenant_id: 'acme' }, [{ ...DEFAULT_PLATFORM_ADMIN_ROLE, id: 'role-controller', name: 'controller' }], permissions)
  await page.route(/\/sample\/templates/, route => {
    const what = decodeURIComponent(new URL(route.request().url()).pathname.split('/sample/templates')[1])
    if (what === '/me') return json(route, { owner_groups, default_group })
    if (route.request().method() === 'GET') return json(route, templates)
    sent.push([what, route.request().postDataJSON()])
    return json(route, {})
  })
  await page.route(/\/groups\/shareable/, route => json(route, [
    { id: 'acme:designers', name: 'Designers', repository_id: 'sample-app:invoice-templates' },
    { id: 'acme:shops', name: 'Shops', repository_id: 'sample-app:invoice-templates' },
    { id: 'acme:audit', name: 'Audit', repository_id: 'sample-app:invoice-templates' },
    { id: 'acme:old', name: 'From before groups had a feature', repository_id: null }]))
  await page.goto('/templates')
  return sent
}

test('a template says whose it is, and goes to the whole tenant first', async ({ page }) => {
  const sent = await mockTemplates(page, [template('t1', 'Ours', 'acme:designers'), template('t2', 'Everybody', WHOLE),
    template('t3', 'From before', WHOLE, ['organisation'])], [WHOLE, 'acme:designers'], 'acme:designers')
  const row = (name: string) => page.getByRole('row').filter({ hasText: name })
  await expect(page.getByText('New templates go to designers (acme).')).toBeVisible()
  await expect(row('Ours')).toContainText('Private to Designers')
  await expect(row('Everybody')).toContainText('Private to the whole of acme')
  await expect(row('From before')).toContainText('Owned by the whole of acme')

  const first = (name: string) => row(name).getByRole('button', { name: /^Propose to/ }).first()
  await expect(first('Ours')).toHaveText('Propose to the whole tenant')
  await first('Ours').click()
  await expect(first('Everybody')).toHaveText('Propose to the whole tenant')
  // Shared with the organisation before there was a step for the whole tenant: it goes on.
  await expect(first('From before')).toHaveText('Propose to everyone')

  await expect(row('Ours').getByLabel('Owner group').getByRole('option')).toHaveText(['Choose a group…', 'the whole of acme'])
  await row('Ours').getByLabel('Owner group').selectOption('the whole of acme')
  await row('Ours').getByRole('button', { name: 'Hand over' }).click()
  await expect.poll(() => sent).toEqual([['/acme:t1/share', { group: 'tenant' }], ['/acme:t1/owner', { group_id: WHOLE }]])
})

test('a template is shared with a group an admin made, and stopped there', async ({ page }) => {
  const sent = await mockTemplates(page, [template('t1', 'Ours', 'acme:designers'),
    template('t2', 'In shops', 'acme:designers', [], [{ group_id: 'acme:audit', waiting: true }, { group_id: 'acme:shops', waiting: false }])],
  [WHOLE, 'acme:designers'], 'acme:designers')
  const row = (name: string) => page.getByRole('row').filter({ hasText: name })
  // Any group for templates but the one that owns it; never one it is in or waits for already.
  const propose = (name: string) => row(name).getByRole('button', { name: /^Propose to/ })
  await expect(propose('Ours')).toHaveText(['Propose to the whole tenant', 'Propose to Shops', 'Propose to Audit'])
  await row('Ours').getByRole('button', { name: 'Propose to Shops' }).click()

  await expect(row('In shops')).toContainText('Read by Shops; waiting for approval for Audit')
  // No other group is left to propose it to.
  await expect(propose('In shops')).toHaveText(['Propose to the whole tenant'])
  await row('In shops').getByRole('button', { name: 'Withdraw from Audit' }).click()
  await row('In shops').getByRole('button', { name: 'Stop sharing with Shops' }).click()
  await expect.poll(() => sent).toEqual([
    ['/acme:t1/share', { group: 'tenant-groups', to_group: 'acme:shops' }],
    ['/acme:t2/unshare', { group: 'tenant-groups', to_group: 'acme:audit' }],
    ['/acme:t2/unshare', { group: 'tenant-groups', to_group: 'acme:shops' }]])
})

test('while the next step waits, a template can still go to a group', async ({ page }) => {
  const waiting = template('t1', 'Ours', 'acme:designers')
  waiting.status.waiting = ['tenant'] as never[]
  const sent = await mockTemplates(page, [waiting], [WHOLE, 'acme:designers'], 'acme:designers')
  await expect(page.getByRole('button', { name: /^Propose to/ })).toHaveText(['Propose to Shops', 'Propose to Audit'])
  await page.getByRole('button', { name: 'Propose to Audit' }).click()
  await expect.poll(() => sent).toEqual([['/acme:t1/share', { group: 'tenant-groups', to_group: 'acme:audit' }]])
})

test('a viewer may propose what their groups own, and nothing else', async ({ page }) => {
  const sent = await mockTemplates(page, [template('t1', 'Everybody', WHOLE)], [WHOLE], WHOLE, ['templates.read'])
  await expect(page.getByRole('row').filter({ hasText: 'Everybody' }).getByRole('button')).toHaveText(
    ['Propose to the whole tenant', 'Propose to Designers', 'Propose to Shops', 'Propose to Audit'])
  await page.getByRole('button', { name: 'Propose to the whole tenant' }).click()
  await expect.poll(() => sent).toEqual([['/acme:t1/share', { group: 'tenant' }]])
})

test('somebody in no group for templates is not asked to hand one over', async ({ page }) => {
  await mockTemplates(page, [template('t2', 'Everybody', WHOLE)], [WHOLE], WHOLE)
  await expect(page.getByText('New templates go to the whole of acme.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Hand over' })).toHaveCount(0)
})
