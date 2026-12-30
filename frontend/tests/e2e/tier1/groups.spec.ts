// Every group is in one list whose kind says whether it is implied, filled by the app or
// made here, and only one made here can be deleted. Invoice templates and the glossary each
// have groups of their own. On the approvers page a person picks a group and then its
// approver; only a group made here is offered (PORTH-789). Porth is mocked.
import { test, expect, type Page, type Route } from '@playwright/test'
import { mockBootstrap, mockOrgs, DEFAULT_ORG } from '../helpers/mocks'

const json = (route: Route, body: unknown) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })

const group = (id: string, name: string, kind: string, more = {}) => ({ id, tenant_id: 'platform', name, kind, built_in: kind !== 'created', ...more })
/** One feature's group for everyone, and its group for Acme Corp. */
const ofFeature = (feature: string, name: string) => [
  group(`platform:app:sample-app:${feature}-everyone`, `${name}: everyone`, 'application', { kept_by: 'sample-app', step: `${feature}-everyone` }),
  group(`platform:app:sample-app:${feature}-organisation.${DEFAULT_ORG.id}`, `${name}: everyone in Acme Corp`, 'application',
    { kept_by: 'sample-app', step: `${feature}-organisation`, organization_id: DEFAULT_ORG.id })]
const [GLOSSARY_ALL, GLOSSARY_ACME] = ofFeature('glossary', 'Glossary')
const [TEMPLATES_ALL, TEMPLATES_ACME] = ofFeature('templates', 'Invoice templates')
const KEPT = [GLOSSARY_ALL, GLOSSARY_ACME, TEMPLATES_ALL, TEMPLATES_ACME]
const REVIEWERS = group('platform:reviewers', 'Template reviewers', 'created')
const GROUPS = [group('platform:tenant', 'Whole tenant', 'tenant'), group('graveyard', 'Graveyard', 'graveyard'), ...KEPT, REVIEWERS]

const step = (repository: string, name: string, object_type: string, tributary: string) => ({
  into: tributary === 'tenant' ? '' : `${repository === 'glossary' ? 'glossary' : 'templates'}-${tributary}`,
  repository_id: `sample-app:${repository}`, repository_name: name, object_type, tributary, scope: '',
  after: tributary === 'everyone' ? 'organisation' : null, scope_kind: tributary, approver_permission: `${repository}.appoint.${tributary}` })
const STEPS = [['invoice-templates', 'Invoice templates', 'template'], ['glossary', 'Glossary', 'term']]
  .flatMap(([r, n, t]) => [step(r, n, t, 'organisation'), step(r, n, t, 'everyone')])

const APPROVER = { repository_id: 'sample-app:invoice-templates', object_type: 'template', tributary: 'organisation', scope: DEFAULT_ORG.id,
  tenant_id: 'platform', group_id: REVIEWERS.id, set_by: 'e2e', set_at: '2026-12-29T00:00:00Z', receiving_group: TEMPLATES_ACME.id }

async function mockPorth(page: Page, { tenant = 'platform', groups = GROUPS, tributaries = STEPS, approvers = [APPROVER] as unknown[] } = {}) {
  const sent: unknown[] = []
  await mockBootstrap(page, { tenant_id: tenant })
  await mockOrgs(page)
  await page.route(/\/users\/organization\//, route => json(route, []))
  await page.route(/\/groups\//, route => {
    if (route.request().method() === 'DELETE') {
      const url = new URL(route.request().url())
      const gone = decodeURIComponent(url.pathname.split('/groups/')[1]).split('/')[1]
      sent.push(['deleted', gone, url.searchParams.get('successor')])
      groups = groups.filter(g => g.id !== gone)
      return json(route, { group: null, handed_over: [], to_graveyard: [] })
    }
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/groups/')[1]).split('/')[1]
    if (!id) return json(route, groups)
    const tenants = id.endsWith('-everyone') ? ['acme', 'beta', 'platform'] : id.includes('-organisation.') ? ['acme'] : []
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

test('every group is in one list, and its kind says how people come to be in it', async ({ page }) => {
  await mockPorth(page)
  await page.goto('/admin/tenant/groups')
  const cells = (name: string) => page.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) }).getByRole('cell')
  for (const [all, acme] of [[GLOSSARY_ALL, GLOSSARY_ACME], [TEMPLATES_ALL, TEMPLATES_ACME]]) {
    await expect(cells(all.name)).toHaveText([all.name, 'Auto-populated', 'everyone in 3 tenants', all.id])
    await expect(cells(acme.name)).toHaveText([acme.name, 'Auto-populated', 'everyone in 1 tenant', acme.id])
  }
  await expect(cells('Whole tenant')).toHaveText(['Whole tenant', 'Implied', 'everyone in this tenant', 'platform:tenant'])
  await expect(cells('Template reviewers')).toHaveText(['Template reviewers', 'Created', '0 people', REVIEWERS.id])
  await expect(cells('Graveyard')).toHaveText(['Graveyard', 'Graveyard', '0 people', 'graveyard'])
  await expect(page.getByRole('table')).toHaveCount(1)

  // An opened group says who approves what comes into it: its own feature's items, no other's.
  await cells(TEMPLATES_ACME.name).first().click()
  await expect(page.getByRole('heading', { name: 'Who approves what comes in' })).toBeVisible()
  await expect(page.getByRole('term').filter({ hasText: /^(Invoice templates|Glossary)$/ })).toHaveText(['Invoice templates'])
  await expect(page.getByRole('button', { name: 'Template reviewers' })).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: /^acme$/ })).toBeVisible()
  await cells(GLOSSARY_ACME.name).first().click()
  await expect(page.getByRole('term').filter({ hasText: /^(Invoice templates|Glossary)$/ })).toHaveText(['Glossary'])
  await expect(page.getByText('nobody yet')).toBeVisible()

  // Only a group somebody made can be deleted.
  const remove = page.getByRole('button', { name: 'Delete this group' })
  for (const name of [TEMPLATES_ACME.name, 'Whole tenant', 'Graveyard']) {
    await cells(name).first().click()
    await expect(page.getByRole('heading', { name, level: 2, exact: true })).toBeVisible()
    await expect(remove).toHaveCount(0)
  }
  await cells('Template reviewers').first().click()
  await expect(remove).toBeVisible()
})

test('an empty group is deleted, and the whole tenant takes over', async ({ page }) => {
  const sent = await mockPorth(page, { approvers: [] })
  await page.goto('/admin/tenant/groups')
  const row = page.getByRole('row', { name: /Template reviewers/ })
  await row.click()
  await page.getByRole('button', { name: 'Delete this group' }).click()
  await expect(page.getByText('Nobody is in it.')).toBeVisible()
  await expect(page.getByLabel('Who takes over').getByRole('option')).toHaveText(['Whole tenant'])

  await page.getByRole('button', { name: 'Cancel' }).click()
  expect(sent).toEqual([])
  await page.getByRole('button', { name: 'Delete this group' }).click()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(row).toHaveCount(0)
  expect(sent).toEqual([['deleted', REVIEWERS.id, 'platform:tenant']])
})

test('deleting a group that approves says so, and a created group takes over', async ({ page }) => {
  const LEGAL = group('platform:legal', 'Legal', 'created')
  const sent = await mockPorth(page, { groups: [...GROUPS, LEGAL] })
  await page.goto('/admin/tenant/groups')
  await page.getByRole('row', { name: /Template reviewers/ }).click()
  await page.getByRole('button', { name: 'Delete this group' }).click()
  await expect(page.getByText('approves what comes into Invoice templates: everyone in Acme Corp', { exact: true })).toBeVisible()
  // The whole tenant never approves, so it is not offered while another group can.
  await expect(page.getByLabel('Who takes over').getByRole('option')).toHaveText(['Legal'])
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect.poll(() => sent).toEqual([['deleted', REVIEWERS.id, LEGAL.id]])
})

test('deleting the only created group leaves what it approves to the graveyard', async ({ page }) => {
  await mockPorth(page)
  await page.goto('/admin/tenant/groups')
  await page.getByRole('row', { name: /Template reviewers/ }).click()
  await page.getByRole('button', { name: 'Delete this group' }).click()
  await expect(page.getByText(/so the graveyard does until you set another approver/)).toBeVisible()
  await expect(page.getByLabel('Who takes over').getByRole('option')).toHaveText(['Whole tenant'])

  // Porth has the last word, and what it says is shown.
  await page.route(/\/groups\/platform\//, route => route.request().method() === 'DELETE'
    ? route.fulfill({ status: 409, contentType: 'application/json', body: '{"detail":"group_not_allowed: name another group"}' }) : route.fallback())
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(page.getByText('group_not_allowed: name another group')).toBeVisible()
  await expect(page.getByRole('row', { name: /Template reviewers/ })).toBeVisible()
})

test('a call that fails is not shown as a count of nobody', async ({ page }) => {
  await mockPorth(page)
  const orgs = /\/organizations\//
  await page.route(orgs, route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"no organisations today"}' }))
  await page.goto('/admin/tenant/groups')
  await expect(page.getByText('no organisations today')).toBeVisible()
  await expect(page.getByRole('row', { name: /Invoice templates: everyone in Acme Corp/ })).toContainText('everyone in 1 tenant')

  await page.unroute(orgs)
  await page.route(/\/groups\/platform\/[^/]+$/, route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"no groups today"}' }))
  await page.reload()
  await expect(page.getByText('no groups today')).toBeVisible()
  await expect(page.getByRole('row', { name: /Invoice templates: everyone in Acme Corp/ })).toContainText('not known')
})

test('any group is picked from one list, and then its approver', async ({ page }) => {
  const sent = await mockPorth(page)
  await page.goto('/admin/tenant/approver-groups')
  const [group, templates, glossary] = ['Group', 'Invoice templates approver', 'Glossary approver'].map(l => page.getByLabel(l, { exact: true }))
  const set = page.getByRole('button', { name: 'Set', exact: true })
  await expect(group.getByRole('option')).toHaveText(['Choose a group…', ...KEPT.map(g => g.name)])
  await expect(templates).toHaveCount(0)

  // A group receives one feature's items, so it has one approver. Only a created group is offered.
  await group.selectOption(GLOSSARY_ALL.name)
  await expect(templates).toHaveCount(0)
  await expect(glossary.getByRole('option')).toHaveText(['Nobody: items wait', 'Template reviewers'])
  await glossary.selectOption('Template reviewers')
  await set.click()
  await expect.poll(() => sent).toEqual([['sample-app:glossary/term/everyone', { tenant_id: 'platform', group_id: REVIEWERS.id }]])

  // An organisation's group is picked the same way.
  await group.selectOption(GLOSSARY_ACME.name)
  await glossary.selectOption('Template reviewers')
  await set.click()
  await expect.poll(() => sent[1]).toEqual(['sample-app:glossary/term/organisation', { tenant_id: 'platform', group_id: REVIEWERS.id, scope: DEFAULT_ORG.id }])

  // One that has an approver starts at it.
  await group.selectOption(TEMPLATES_ACME.name)
  await expect(glossary).toHaveCount(0)
  await expect(templates).toHaveValue(REVIEWERS.id)
  await expect(set).toBeDisabled()
  await templates.selectOption('Nobody: items wait')
  await set.click()
  await expect.poll(() => sent[2]).toEqual(['sample-app:invoice-templates/template/organisation', `?scope=${DEFAULT_ORG.id}`])

  await expect(page.getByRole('table').getByRole('row')).toHaveText([
    'GroupWhat comes inApprover',
    'Glossary: everyoneGlossarynobody: items wait',
    'Glossary: everyone in Acme CorpGlossarynobody: items wait',
    'Invoice templates: everyoneInvoice templatesnobody: items wait',
    'Invoice templates: everyone in Acme CorpInvoice templatesTemplate reviewers'])
})

test('an approver that is not in the lists is still shown', async ({ page }) => {
  await mockPorth(page, { approvers: [
    { ...APPROVER, tenant_id: 'acme', group_id: 'acme:legal' },
    { ...APPROVER, scope: 'org-gone', receiving_group: 'platform:app:sample-app:templates-organisation.org-gone' }] })
  await page.goto('/admin/tenant/approver-groups')
  await page.getByLabel('Group', { exact: true }).selectOption(TEMPLATES_ACME.name)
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
