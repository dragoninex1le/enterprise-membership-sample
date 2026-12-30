// Every group is in one list whose kind says whether it is implied, and on the approvers
// page a person picks a group and then its approver, separately for each kind of item. An
// implied group (PORTH-789) is never offered as an approver. Porth is mocked.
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

const APPROVER = { repository_id: 'sample-app:invoice-templates', object_type: 'template', tributary: 'organisation', scope: DEFAULT_ORG.id,
  tenant_id: 'platform', group_id: REVIEWERS.id, set_by: 'e2e', set_at: '2026-12-29T00:00:00Z', receiving_group: ACME.id }

async function mockPorth(page: Page, { tenant = 'platform', groups = GROUPS, tributaries = STEPS, approvers = [APPROVER] as unknown[] } = {}) {
  const sent: unknown[] = []
  await mockBootstrap(page, { tenant_id: tenant })
  await mockOrgs(page)
  await page.route(/\/users\/organization\//, route => json(route, []))
  await page.route(/\/groups\//, route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/groups/')[1]).split('/')[1]
    if (!id) return json(route, groups)
    const tenants = id === EVERYONE.id ? ['acme', 'beta', 'platform'] : id === ACME.id ? ['acme'] : []
    return json(route, { group: groups.find(g => g.id === id), members: [], member_tenants: {}, tenants })
  })
  await page.route(/\/approver-groups\//, route => {
    const [method, url] = [route.request().method(), new URL(route.request().url())]
    const what = url.pathname.split('/approver-groups/')[1]
    if (method === 'PUT') sent.push([what, route.request().postDataJSON()])
    if (method === 'DELETE') sent.push([what, url.search])
    return json(route, { tributaries, roots: [], approver_groups: approvers })
  })
  return sent
}

test('every group is in one list, and its kind says whether it is implied', async ({ page }) => {
  await mockPorth(page)
  await page.goto('/admin/tenant/groups')
  const cells = (name: string) => page.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) }).getByRole('cell')
  await expect(cells('Everyone')).toHaveText(['Everyone', 'Implied', 'everyone in 3 tenants', EVERYONE.id])
  await expect(cells('Everyone in Acme Corp')).toHaveText(['Everyone in Acme Corp', 'Implied', 'everyone in 1 tenant', ACME.id])
  await expect(cells('Whole tenant')).toHaveText(['Whole tenant', 'Implied', 'everyone in this tenant', 'platform:tenant'])
  await expect(cells('Template reviewers')).toHaveText(['Template reviewers', 'Created', '0 people', REVIEWERS.id])
  await expect(cells('Graveyard')).toHaveText(['Graveyard', 'Graveyard', '0 people', 'graveyard'])
  await expect(page.getByRole('table')).toHaveCount(1)

  await cells('Everyone in Acme Corp').first().click()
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

test('any group is picked from one list, and then its approver', async ({ page }) => {
  const sent = await mockPorth(page)
  await page.goto('/admin/tenant/approver-groups')
  const [group, templates, glossary] = ['Group', 'Invoice templates approver', 'Glossary approver'].map(l => page.getByLabel(l, { exact: true }))
  await expect(group.getByRole('option')).toHaveText(['Choose a group…', 'Everyone', 'Everyone in Acme Corp'])
  await expect(templates).toHaveCount(0)

  // Each kind of item has its own approver. An implied group is never offered.
  await group.selectOption('Everyone')
  await expect(glossary.getByRole('option')).toHaveText(['Nobody: items wait', 'Template reviewers'])
  await glossary.selectOption('Template reviewers')
  await page.locator('form').filter({ has: glossary }).getByRole('button', { name: 'Set' }).click()
  await expect.poll(() => sent).toEqual([['sample-app:glossary/term/everyone', { tenant_id: 'platform', group_id: REVIEWERS.id }]])

  // An organisation's group is picked the same way, and starts at the approver it has.
  await group.selectOption('Everyone in Acme Corp')
  await expect(templates).toHaveValue(REVIEWERS.id)
  await expect(page.locator('form').filter({ has: templates }).getByRole('button', { name: 'Set' })).toBeDisabled()
  await glossary.selectOption('Template reviewers')
  await page.locator('form').filter({ has: glossary }).getByRole('button', { name: 'Set' }).click()
  await expect.poll(() => sent[1]).toEqual(['sample-app:glossary/term/organisation', { tenant_id: 'platform', group_id: REVIEWERS.id, scope: DEFAULT_ORG.id }])
  await templates.selectOption('Nobody: items wait')
  await page.locator('form').filter({ has: templates }).getByRole('button', { name: 'Set' }).click()
  await expect.poll(() => sent[2]).toEqual(['sample-app:invoice-templates/template/organisation', `?scope=${DEFAULT_ORG.id}`])

  await expect(page.getByRole('row', { name: /Everyone in Acme Corp/ }).getByRole('cell'))
    .toHaveText(['Everyone in Acme Corp', 'Template reviewers', 'nobody: items wait'])
})

test('an approver that is not in the lists is still shown', async ({ page }) => {
  await mockPorth(page, { approvers: [
    { ...APPROVER, tenant_id: 'acme', group_id: 'acme:legal' },
    { ...APPROVER, scope: 'org-gone', receiving_group: 'platform:app:sample-app:organisation.org-gone' }] })
  await page.goto('/admin/tenant/approver-groups')
  await page.getByLabel('Group', { exact: true }).selectOption('Everyone in Acme Corp')
  await expect(page.getByLabel('Invoice templates approver').locator('option:checked')).toHaveText('legal (acme)')
  await expect(page.getByRole('row', { name: /org-gone/ })).toContainText('Template reviewers')
})

test('a tenant admin picks who approves for their whole tenant', async ({ page }) => {
  const own = (id: string, name: string, kind: string) => ({ ...group(id, name, kind), tenant_id: 'acme' })
  const sent = await mockPorth(page, { tenant: 'acme', approvers: [], groups: [own('acme:tenant', 'Whole tenant', 'tenant'), own('acme:legal', 'Legal', 'created')],
    tributaries: [{ ...step('glossary', 'Glossary', 'term', 'tenant'), after: null, scope: 'acme' }] })
  await page.goto('/admin/tenant/approver-groups')
  await expect(page.getByLabel('Group', { exact: true }).locator('option:checked')).toHaveText('Whole tenant')
  await page.getByLabel('Glossary approver').selectOption('Legal')
  await page.getByRole('button', { name: 'Set' }).click()
  await expect.poll(() => sent).toEqual([['sample-app:glossary/term/tenant', { tenant_id: 'acme', group_id: 'acme:legal' }]])
})
