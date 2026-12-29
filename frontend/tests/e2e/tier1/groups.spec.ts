// The groups EMS keeps (PORTH-789), as a platform admin sees them: what is shared into each
// one waits for that group's own approvers, set separately for each kind of item, and the
// groups themselves are never offered as approvers. Porth is mocked.
import { test, expect, type Page, type Route } from '@playwright/test'
import { mockBootstrap, mockOrgs, DEFAULT_ORG } from '../helpers/mocks'

const json = (route: Route, body: unknown) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })

const group = (id: string, name: string, kind: string, more = {}) => ({ id, tenant_id: 'platform', name, kind, built_in: kind !== 'created', ...more })
const EVERYONE = group('platform:app:sample-app:everyone', 'Everyone', 'application', { kept_by: 'sample-app', step: 'everyone' })
const ACME = group(`platform:app:sample-app:organisation.${DEFAULT_ORG.id}`, 'Everyone in Acme Corp', 'application',
  { kept_by: 'sample-app', step: 'organisation', organization_id: DEFAULT_ORG.id })
const REVIEWERS = group('platform:reviewers', 'Template reviewers', 'created')
const GROUPS = [group('platform:tenant', 'Whole tenant', 'tenant'), group('graveyard', 'Graveyard', 'graveyard'), EVERYONE, ACME, REVIEWERS]

const step = (repository: string, name: string, object_type: string, tributary: string) => ({
  repository_id: `sample-app:${repository}`, repository_name: name, object_type, tributary, scope: '',
  after: tributary === 'everyone' ? 'organisation' : null, scope_kind: tributary, approver_permission: `${repository}.appoint.${tributary}` })
const STEPS = [['invoice-templates', 'Invoice templates', 'template'], ['glossary', 'Glossary', 'term']]
  .flatMap(([r, n, t]) => [step(r, n, t, 'organisation'), step(r, n, t, 'everyone')])

async function mockPorth(page: Page) {
  const sent: unknown[] = []
  await mockBootstrap(page, { tenant_id: 'platform' })
  await mockOrgs(page)
  await page.route(/\/users\/organization\//, route => json(route, []))
  await page.route(/\/groups\//, route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/groups/')[1]).split('/')[1]
    if (!id) return json(route, GROUPS)
    const tenants = id === EVERYONE.id ? ['acme', 'beta', 'platform'] : id === ACME.id ? ['acme'] : []
    return json(route, { group: GROUPS.find(g => g.id === id), members: [], member_tenants: {}, tenants })
  })
  await page.route(/\/approver-groups\//, route => {
    if (route.request().method() === 'PUT') sent.push(route.request().postDataJSON())
    return json(route, { tributaries: STEPS, roots: [], approver_groups: [{
      repository_id: 'sample-app:invoice-templates', object_type: 'template', tributary: 'organisation', scope: DEFAULT_ORG.id,
      tenant_id: 'platform', group_id: REVIEWERS.id, set_by: 'e2e', set_at: '2026-12-29T00:00:00Z', receiving_group: ACME.id }] })
  })
  return sent
}

test('each group says who is in it and who approves what comes in', async ({ page }) => {
  await mockPorth(page)
  await page.goto('/admin/tenant/groups')
  const acme = page.getByRole('row', { name: /Everyone in Acme Corp/ })
  await expect(acme.getByRole('cell')).toHaveText(['Everyone in Acme Corp', 'everyone in 1 tenant', 'Template reviewers', 'nobody yet'])
  await expect(page.getByRole('row', { name: /everyone in 3 tenants/ }).getByRole('cell'))
    .toHaveText(['Everyone', 'everyone in 3 tenants', 'nobody yet', 'nobody yet'])

  await acme.getByRole('cell').first().click()
  await expect(page.getByRole('heading', { name: 'Who approves what comes in' })).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: /^acme$/ })).toBeVisible()
})

test('a call that fails is not shown as a count of nobody', async ({ page }) => {
  await mockPorth(page)
  const orgs = /\/organizations\//
  await page.route(orgs, route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"no organisations today"}' }))
  await page.goto('/admin/tenant/groups')
  await expect(page.getByText('no organisations today')).toBeVisible()
  await expect(page.getByRole('row', { name: /Everyone in Acme Corp/ })).toContainText('everyone in 1 tenant')

  await page.unroute(orgs)
  await page.route(/\/groups\/platform\/[^/]+$/, route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"no groups today"}' }))
  await page.reload()
  await expect(page.getByText('no groups today')).toBeVisible()
  await expect(page.getByRole('row', { name: /Everyone in Acme Corp/ })).toContainText('not known')
})

test('an organisation gets a platform group as its approvers, never one that fills itself', async ({ page }) => {
  const sent = await mockPorth(page)
  await page.goto('/admin/tenant/approver-groups')
  const form = page.locator('form').filter({ has: page.getByLabel('Organisation') }).first()
  // Only an organisation with a group to share into is offered.
  await expect(form.getByLabel('Organisation').getByRole('option')).toHaveText(['Choose…', DEFAULT_ORG.name])
  await form.getByLabel('Organisation').selectOption(DEFAULT_ORG.id)
  await expect(form.getByLabel('Approver group').getByRole('option'))
    .toHaveText(['Choose…', 'Template reviewers', 'A group in one of its tenants…'])
  await form.getByLabel('Approver group').selectOption({ label: 'Template reviewers' })
  await form.getByRole('button', { name: 'Set' }).click()
  await expect.poll(() => sent).toEqual([{ tenant_id: 'platform', group_id: REVIEWERS.id, scope: DEFAULT_ORG.id }])
  await expect(page.getByLabel('Group', { exact: true }).first().getByRole('option')).toHaveText(['Choose a group…', 'Template reviewers'])
})
