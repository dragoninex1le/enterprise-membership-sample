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

async function mockTemplates(page: Page, templates: unknown[], owner_groups: string[], default_group: string) {
  const sent: unknown[] = []
  await mockBootstrap(page, { tenant_id: 'acme' }, [{ ...DEFAULT_PLATFORM_ADMIN_ROLE, id: 'role-controller', name: 'controller' }], PERMISSIONS)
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

  // The next step is chosen to begin with: one click proposes to it.
  const first = (name: string) => row(name).getByLabel('Propose to').locator('option:checked')
  await expect(first('Ours')).toHaveText('the whole tenant')
  await row('Ours').getByRole('button', { name: 'Propose', exact: true }).click()
  await expect(first('Everybody')).toHaveText('the whole tenant')
  // Shared with the organisation before there was a step for the whole tenant: it goes on.
  await expect(first('From before')).toHaveText('everyone')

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
  const to = row('Ours').getByLabel('Propose to')
  await expect(to.getByRole('option')).toHaveText(['the whole tenant', 'Shops', 'Audit'])
  await to.selectOption('Shops')
  await row('Ours').getByRole('button', { name: 'Propose', exact: true }).click()

  await expect(row('In shops')).toContainText('Read by Shops; waiting for approval for Audit')
  // No other group is left to propose it to: the next step is a plain button.
  await expect(row('In shops').getByLabel('Propose to')).toHaveCount(0)
  await expect(row('In shops').getByRole('button', { name: 'Propose to the whole tenant' })).toBeVisible()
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
  const [to, propose] = [page.getByLabel('Propose to'), page.getByRole('button', { name: 'Propose', exact: true })]
  await expect(to.getByRole('option')).toHaveText(['Choose a group…', 'Shops', 'Audit'])
  await expect(propose).toBeDisabled()
  await to.selectOption('Audit')
  await propose.click()
  await expect.poll(() => sent).toEqual([['/acme:t1/share', { group: 'tenant-groups', to_group: 'acme:audit' }]])
})

test('somebody in no group for templates is not asked to hand one over', async ({ page }) => {
  await mockTemplates(page, [template('t2', 'Everybody', WHOLE)], [WHOLE], WHOLE)
  await expect(page.getByText('New templates go to the whole of acme.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Hand over' })).toHaveCount(0)
})
