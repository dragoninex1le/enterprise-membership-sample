// Every group is in one list whose kind says whether it is implied, filled by the app or
// made here (created, to own items, or approver), and only one made here can be deleted. Invoice templates and the glossary each
// have groups of their own. On the approvers page a person picks a group and then its
// approver; only an approver group is offered (PORTH-789). Porth is mocked.
import { test, expect, type Page, type Route } from '@playwright/test'
import { mockBootstrap, mockOrgs, DEFAULT_ORG, DEFAULT_TENANT } from '../helpers/mocks'

const json = (route: Route, body: unknown) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })

const group = (id: string, name: string, kind: string, more = {}) => ({ id, tenant_id: 'platform', name, kind, built_in: !['created', 'approver'].includes(kind), ...more })
/** One feature's group for everyone, and its group for Acme Corp. */
const ofFeature = (feature: string, name: string) => [
  group(`platform:app:sample-app:${feature}-everyone`, `${name}: everyone`, 'application', { kept_by: 'sample-app', step: `${feature}-everyone` }),
  group(`platform:app:sample-app:${feature}-organisation.${DEFAULT_ORG.id}`, `${name}: everyone in Acme Corp`, 'application',
    { kept_by: 'sample-app', step: `${feature}-organisation`, organization_id: DEFAULT_ORG.id })]
const [GLOSSARY_ALL, GLOSSARY_ACME] = ofFeature('glossary', 'Glossary')
const [TEMPLATES_ALL, TEMPLATES_ACME] = ofFeature('templates', 'Invoice templates')
const KEPT = [GLOSSARY_ALL, GLOSSARY_ACME, TEMPLATES_ALL, TEMPLATES_ACME]
const REVIEWERS = group('platform:approver:reviewers', 'Template reviewers', 'approver')
const SALES = group('platform:sales', 'Sales team', 'created')
/** Each feature's whole tenant, after the one with no feature, which only pickers offer. */
const wholeTenant = (tenant: string) => [group(`${tenant}:tenant`, 'Whole tenant', 'tenant'),
  ...[['glossary', 'Glossary'], ['invoice-templates', 'Invoice templates']].map(([key, name]) =>
    group(`${tenant}:tenant:sample-app:${key}`, `${name}: whole tenant`, 'tenant', { repository_id: `sample-app:${key}` }))]
const GROUPS = [...wholeTenant('platform'), group('graveyard', 'Graveyard', 'graveyard'), ...KEPT, REVIEWERS, SALES]

const step = (repository: string, name: string, object_type: string, tributary: string) => ({
  into: tributary === 'tenant' ? '' : `${repository === 'glossary' ? 'glossary' : 'templates'}-${tributary}`,
  repository_id: `sample-app:${repository}`, repository_name: name, object_type, tributary, scope: '',
  after: tributary === 'everyone' ? 'organisation' : null, scope_kind: tributary, approver_permission: `${repository}.appoint.${tributary}` })
const STEPS = [['invoice-templates', 'Invoice templates', 'template'], ['glossary', 'Glossary', 'term']]
  .flatMap(([r, n, t]) => [step(r, n, t, 'organisation'), step(r, n, t, 'everyone')])

const APPROVER = { repository_id: 'sample-app:invoice-templates', object_type: 'template', tributary: 'organisation', scope: DEFAULT_ORG.id,
  tenant_id: 'platform', group_id: REVIEWERS.id, set_by: 'e2e', set_at: '2026-12-29T00:00:00Z', receiving_group: TEMPLATES_ACME.id }

const person = (id: string, name: string, tenant: string, status = 'active') => ({ id, external_id: id, display_name: name,
  email: `${id}@${tenant}.test`, organization_id: 'org-1', tenant_id: tenant, status, is_org_admin: false, created_at: '', updated_at: '' })

/** Each tenant's people. A tenant that is not named can't be read. */
async function mockPeople(page: Page, people: Record<string, unknown[]>) {
  await page.route(/\/tenants\/\?/, route => {
    const q = new URL(route.request().url()).searchParams.get('q')
    return json(route, { next_cursor: null, tenants: [{ ...DEFAULT_TENANT, tenant_id: q, display_name: `${q} shop` }] })
  })
  await page.route(/\/users\/organization\//, route => {
    const found = people[new URL(route.request().url()).pathname.split('/tenant/')[1]]
    return found ? json(route, found) : route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"no people today"}' })
  })
}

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
    if (route.request().method() === 'POST') {
      const asked = route.request().postDataJSON()
      sent.push(['made', asked])
      const made = group(`${tenant}:${asked.kind === 'approver' ? 'approver:' : ''}new`, asked.name, asked.kind)
      groups = [...groups, made]
      return json(route, made)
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
  for (const [key, name] of [['glossary', 'Glossary: whole tenant'], ['invoice-templates', 'Invoice templates: whole tenant']]) {
    await expect(cells(name)).toHaveText([name, 'Implied', 'everyone in this tenant', `platform:tenant:sample-app:${key}`])
  }
  await expect(cells('Whole tenant')).toHaveCount(0)
  await expect(cells('Template reviewers')).toHaveText(['Template reviewers', 'Approver', '0 people', REVIEWERS.id])
  await expect(cells('Sales team')).toHaveText(['Sales team', 'Created', '0 people', SALES.id])
  await expect(cells('Graveyard')).toHaveText(['Graveyard', 'Graveyard', '0 people', 'graveyard'])
  await expect(page.getByRole('table')).toHaveCount(1)

  // An opened group says who approves what comes into it: its own feature's items, no other's.
  await cells(TEMPLATES_ACME.name).first().click()
  await expect(page.getByRole('heading', { name: 'Who approves what comes in' })).toBeVisible()
  await expect(page.getByRole('term').filter({ hasText: /^(Invoice templates|Glossary)$/ })).toHaveText(['Invoice templates'])
  await expect(page.getByRole('button', { name: 'Template reviewers' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'acme' })).toBeVisible()
  await cells(GLOSSARY_ACME.name).first().click()
  await expect(page.getByRole('term').filter({ hasText: /^(Invoice templates|Glossary)$/ })).toHaveText(['Glossary'])
  await expect(page.getByText('nobody yet')).toBeVisible()

  // Only a group somebody made can be deleted.
  const remove = page.getByRole('button', { name: 'Delete this group' })
  for (const name of [TEMPLATES_ACME.name, 'Glossary: whole tenant', 'Graveyard']) {
    await cells(name).first().click()
    await expect(page.getByRole('heading', { name, level: 2, exact: true })).toBeVisible()
    await expect(remove).toHaveCount(0)
  }
  for (const name of ['Template reviewers', 'Sales team']) {
    await cells(name).first().click()
    await expect(page.getByRole('heading', { name, level: 2, exact: true })).toBeVisible()
    await expect(remove).toBeVisible()
  }
})

test('a group is made as a created or an approver group', async ({ page }) => {
  const sent = await mockPorth(page)
  await page.goto('/admin/tenant/groups')
  const make = async (name: string, kind?: string) => {
    await page.getByRole('button', { name: '+ New Group' }).click()
    await expect(page.getByRole('radio', { name: 'Created' })).toBeChecked()
    await page.getByRole('textbox', { name: 'Name' }).fill(name)
    if (kind) await page.getByRole('radio', { name: kind }).check()
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    return page.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) }).getByRole('cell').nth(1)
  }
  await expect(await make('Legal', 'Approver')).toHaveText('Approver')
  await page.getByRole('button', { name: 'Close' }).click()
  await expect(await make('Sharing tenant')).toHaveText('Created')
  expect(sent).toEqual([['made', { tenant_id: 'platform', name: 'Legal', kind: 'approver' }],
    ['made', { tenant_id: 'platform', name: 'Sharing tenant', kind: 'created' }]])
})

test('opening a group lists the people in it', async ({ page }) => {
  await mockPorth(page)
  const people: Record<string, unknown[]> = {
    platform: [person('pat', 'Pat Admin', 'platform')],
    acme: [person('zoe', 'Zoe Clerk', 'acme'), person('ann', 'Ann Approver', 'acme', 'suspended')],
  }
  await mockPeople(page, people)
  await page.goto('/admin/tenant/groups')
  const open = (name: string) => page.getByRole('cell', { name, exact: true }).click()
  const region = (name: string) => page.getByRole('region', { name, exact: true })

  // An auto-populated group: everyone in each of its tenants, and no total while one is unread.
  await open(GLOSSARY_ALL.name)
  await expect(region('acme shop').getByRole('listitem')).toHaveText(['Ann Approverann@acme.testsuspended', 'Zoe Clerkzoe@acme.test'])
  await expect(region('Platform tenant').getByRole('listitem')).toHaveText(['Pat Adminpat@platform.test'])
  await expect(region('beta')).toContainText("Its people couldn't be read.")
  await expect(page.getByRole('heading', { name: 'People', level: 3, exact: true })).toBeVisible()

  // Opened again, it is read again.
  people.beta = []
  await open(GLOSSARY_ALL.name)
  await expect(region('beta shop')).toContainText('Nobody has signed in yet.')
  await expect(page.getByRole('heading', { name: 'People (3)', level: 3, exact: true })).toBeVisible()

  // One organisation's group has that organisation's tenants only.
  await open(GLOSSARY_ACME.name)
  await expect(page.getByRole('region')).toHaveCount(1)
  await expect(page.getByRole('heading', { name: 'People (2)', level: 3, exact: true })).toBeVisible()

  // Each feature's whole tenant: everyone in it.
  for (const name of ['Glossary: whole tenant', 'Invoice templates: whole tenant']) {
    await open(name)
    await expect(page.getByRole('heading', { name, level: 2, exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'People (1)', level: 3, exact: true })).toBeVisible()
    await expect(page.getByRole('listitem')).toHaveText(['Pat Adminpat@platform.test'])
  }
})

test('an empty group is deleted, and the whole tenant takes over', async ({ page }) => {
  const sent = await mockPorth(page, { approvers: [] })
  await page.goto('/admin/tenant/groups')
  const row = page.getByRole('row', { name: /Sales team/ })
  await row.click()
  await page.getByRole('button', { name: 'Delete this group' }).click()
  await expect(page.getByText('Nobody is in it.')).toBeVisible()
  // An approver group owns nothing, so it is not offered to take over what this one owns.
  await expect(page.getByLabel('Who takes over').getByRole('option')).toHaveText(['Whole tenant'])

  await page.getByRole('button', { name: 'Cancel' }).click()
  expect(sent).toEqual([])
  await page.getByRole('button', { name: 'Delete this group' }).click()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(row).toHaveCount(0)
  expect(sent).toEqual([['deleted', SALES.id, 'platform:tenant']])
})

test('deleting a group that approves says so, and another approver group takes over', async ({ page }) => {
  const LEGAL = group('platform:approver:legal', 'Legal', 'approver')
  const sent = await mockPorth(page, { groups: [...GROUPS, LEGAL] })
  await page.goto('/admin/tenant/groups')
  await page.getByRole('row', { name: /Template reviewers/ }).click()
  await page.getByRole('button', { name: 'Delete this group' }).click()
  await expect(page.getByText('approves what comes into Invoice templates: everyone in Acme Corp', { exact: true })).toBeVisible()
  // No other kind approves, so none is offered while another approver group can.
  await expect(page.getByLabel('Who takes over').getByRole('option')).toHaveText(['Legal'])
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect.poll(() => sent).toEqual([['deleted', REVIEWERS.id, LEGAL.id]])
})

test('deleting the only approver group leaves what it approves to the graveyard', async ({ page }) => {
  await mockPorth(page)
  await page.goto('/admin/tenant/groups')
  await page.getByRole('row', { name: /Template reviewers/ }).click()
  await page.getByRole('button', { name: 'Delete this group' }).click()
  await expect(page.getByText(/so the graveyard does until you set another approver/)).toBeVisible()
  await expect(page.getByLabel('Who takes over')).toHaveCount(0)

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
  // A created group is not one to pick, since nothing is shared into it, and the page says so.
  await expect(page.getByText(/^Not in the list: Sales team\./)).toBeVisible()

  // A group receives one feature's items, so it has one approver. Only an approver group is offered.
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
  const LEGAL = group('acme:approver:legal', 'Legal', 'approver')
  const sent = await mockPorth(page, { tenant: 'acme', groups: [...wholeTenant('acme'), LEGAL, group('acme:sharing', 'Sharing tenant', 'created')].map(g => ({ ...g, tenant_id: 'acme' })),
    approvers: [], tributaries: [{ ...step('glossary', 'Glossary', 'term', 'tenant'), after: null, scope: 'acme' }] })
  // The Groups page says who approves for the glossary's; nothing is shared into the templates' one.
  await page.goto('/admin/tenant/groups')
  const approves = page.getByRole('heading', { name: 'Who approves what comes in' })
  await page.getByRole('cell', { name: 'Glossary: whole tenant' }).click()
  await expect(approves).toBeVisible()
  await expect(page.getByText('nobody yet')).toBeVisible()
  await page.getByRole('cell', { name: 'Invoice templates: whole tenant' }).click()
  await expect(approves).toHaveCount(0)

  await page.goto('/admin/tenant/approver-groups')
  await expect(page.getByLabel('Group', { exact: true }).locator('option:checked')).toHaveText('Glossary: whole tenant')
  await expect(page.getByLabel('Glossary approver').getByRole('option')).toHaveText(['Nobody: items wait', 'Legal'])
  await expect(page.getByText(/^Not in the list: Sharing tenant\./)).toBeVisible()
  await page.getByLabel('Glossary approver').selectOption('Legal')
  await page.getByRole('button', { name: 'Set' }).click()
  await expect.poll(() => sent).toEqual([['sample-app:glossary/term/tenant', { tenant_id: 'acme', group_id: LEGAL.id }]])
})
