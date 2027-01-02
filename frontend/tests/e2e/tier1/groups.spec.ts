// Every group is in one list whose kind says whether it is implied, filled by the app or
// made here (created, to own items or have them shared with it, or approver), and only one made here can be deleted.
// Invoice templates and the glossary each have groups of their own, those made here included,
// and a person has a default group for each. On the approvers page a person picks a group and
// then its approver; only that feature's approver groups are offered (PORTH-789). Porth is mocked.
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
const [FOR_GLOSSARY, FOR_TEMPLATES] = [{ repository_id: 'sample-app:glossary' }, { repository_id: 'sample-app:invoice-templates' }]
const REVIEWERS = group('platform:approver:reviewers', 'Template reviewers', 'approver', FOR_TEMPLATES)
const EDITORS = group('platform:approver:editors', 'Glossary editors', 'approver', FOR_GLOSSARY)
const SALES = group('platform:sales', 'Sales team', 'created', FOR_GLOSSARY)
/** Each feature's whole tenant, after the one with no feature, which only pickers offer. */
const wholeTenant = (tenant: string) => [group(`${tenant}:tenant`, 'Whole tenant', 'tenant'),
  ...[['glossary', 'Glossary'], ['invoice-templates', 'Invoice templates']].map(([key, name]) =>
    group(`${tenant}:tenant:sample-app:${key}`, `${name}: whole tenant`, 'tenant', { repository_id: `sample-app:${key}` }))]
const GROUPS = [...wholeTenant('platform'), group('graveyard', 'Graveyard', 'graveyard'), ...KEPT, REVIEWERS, EDITORS, SALES]

const step = (repository: string, name: string, object_type: string, tributary: string) => ({
  into: ['tenant', 'tenant-groups'].includes(tributary) ? '' : `${repository === 'glossary' ? 'glossary' : 'templates'}-${tributary}`,
  repository_id: `sample-app:${repository}`, repository_name: name, object_type, tributary, scope: '',
  after: tributary === 'everyone' ? 'organisation' : tributary === 'organisation' ? 'tenant' : null, scope_kind: tributary === 'tenant-groups' ? 'group' : tributary,
  approver_permission: `${repository}.appoint.${tributary === 'tenant-groups' ? 'tenant' : tributary}` })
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
      const made = group(`${tenant}:${asked.kind === 'approver' ? 'approver:' : ''}new`, asked.name, asked.kind, { repository_id: asked.repository_id })
      groups = [...groups, made]
      return json(route, made)
    }
    if (route.request().method() === 'PATCH') {
      const [asked, id] = [route.request().postDataJSON(), decodeURIComponent(new URL(route.request().url()).pathname.split('/groups/')[1]).split('/')[1]]
      sent.push(['changed', id, asked])
      groups = groups.map(g => (g.id === id ? { ...g, ...asked } : g))
      return json(route, groups.find(g => g.id === id))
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
    await expect(cells(all.name)).toHaveText([all.name, all === GLOSSARY_ALL ? 'Glossary' : 'Invoice templates', 'Auto-populated', 'everyone in 3 tenants', all.id])
    await expect(cells(acme.name)).toHaveText([acme.name, acme === GLOSSARY_ACME ? 'Glossary' : 'Invoice templates', 'Auto-populated', 'everyone in 1 tenant', acme.id])
  }
  for (const [key, name] of [['glossary', 'Glossary: whole tenant'], ['invoice-templates', 'Invoice templates: whole tenant']]) {
    await expect(cells(name)).toHaveText([name, name.split(':')[0], 'Implied', 'everyone in this tenant', `platform:tenant:sample-app:${key}`])
  }
  await expect(cells('Whole tenant')).toHaveCount(0)
  await expect(cells('Template reviewers')).toHaveText(['Template reviewers', 'Invoice templates', 'Approver', '0 people', REVIEWERS.id])
  await expect(cells('Sales team')).toHaveText(['Sales team', 'Glossary', 'Created', '0 people', SALES.id])
  await expect(cells('Graveyard')).toHaveText(['Graveyard', '—', 'Graveyard', '0 people', 'graveyard'])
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

test('a group is made for one feature, as a created or an approver group', async ({ page }) => {
  const sent = await mockPorth(page)
  await page.goto('/admin/tenant/groups')
  const make = async (name: string, feature: string, kind?: string) => {
    await page.getByRole('button', { name: '+ New Group' }).click()
    await expect(page.getByRole('radio', { name: 'Created' })).toBeChecked()
    await page.getByRole('textbox', { name: 'Name' }).fill(name)
    if (kind) await page.getByRole('radio', { name: kind }).check()
    // Neither feature is picked for them, and it is asked for.
    await expect(page.getByRole('button', { name: 'Create', exact: true })).toBeDisabled()
    await page.getByRole('radio', { name: feature }).check()
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    return page.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) }).getByRole('cell')
  }
  const legal = await make('Legal', 'Invoice templates', 'Approver')
  await expect(legal.nth(1)).toHaveText('Invoice templates')
  await expect(legal.nth(2)).toHaveText('Approver')
  await page.getByRole('button', { name: 'Close' }).click()
  const sharing = await make('Sharing tenant', 'Glossary')
  await expect(sharing.nth(1)).toHaveText('Glossary')
  await expect(sharing.nth(2)).toHaveText('Created')
  expect(sent).toEqual([['made', { tenant_id: 'platform', name: 'Legal', kind: 'approver', ...FOR_TEMPLATES }],
    ['made', { tenant_id: 'platform', name: 'Sharing tenant', kind: 'created', ...FOR_GLOSSARY }]])
})

test('a person has a default group for each feature', async ({ page }) => {
  const created = (id: string, name: string, more = {}) => ({ ...group(`acme:${id}`, name, 'created', more), tenant_id: 'acme' })
  const [WRITERS, DESIGNERS, OLD] = [created('writers', 'Writers', FOR_GLOSSARY), created('designers', 'Designers', FOR_TEMPLATES), created('old', 'Old team')]
  await mockPorth(page, { tenant: 'acme', approvers: [], tributaries: [], groups: [...wholeTenant('acme'), WRITERS, DESIGNERS, OLD] })
  await mockPeople(page, { acme: [person('ann', 'Ann Writer', 'acme')] })
  let mine = { tenant_id: 'acme', user_id: 'ann', groups: [WRITERS.id, DESIGNERS.id, OLD.id], default_group_id: 'acme:tenant',
    default_groups: { 'sample-app:glossary': WRITERS.id } as Record<string, string>, group_repositories: {} }
  const put: unknown[] = []
  await page.route(/\/groups\/acme\/users\/ann/, route => {
    if (route.request().method() === 'PUT') {
      const asked = route.request().postDataJSON()
      put.push(asked)
      mine = { ...mine, default_groups: { ...mine.default_groups, [asked.repository_id]: asked.group_id } }
    }
    return json(route, mine)
  })
  await page.goto('/admin/tenant/groups')
  const [terms, templates] = ['terms', 'templates'].map(what => page.getByLabel(`New ${what} of Ann Writer go to`))
  await expect(terms.getByRole('option')).toHaveText(['Whole tenant', 'Writers'])
  await expect(terms.locator('option:checked')).toHaveText('Writers')
  await expect(templates.getByRole('option')).toHaveText(['Whole tenant', 'Designers'])
  await expect(templates.locator('option:checked')).toHaveText('Whole tenant')
  await templates.selectOption('Designers')
  await expect(templates.locator('option:checked')).toHaveText('Designers')
  await expect(terms.locator('option:checked')).toHaveText('Writers')
  await terms.selectOption('Whole tenant')
  await expect(terms.locator('option:checked')).toHaveText('Whole tenant')
  await expect.poll(() => put).toEqual([{ group_id: DESIGNERS.id, ...FOR_TEMPLATES }, { group_id: 'acme:tenant', ...FOR_GLOSSARY }])
})

test('a default from before groups had a feature is for the glossary alone', async ({ page }) => {
  const OLD = { ...group('acme:old', 'Old team', 'created'), tenant_id: 'acme' }
  await mockPorth(page, { tenant: 'acme', approvers: [], tributaries: [], groups: [...wholeTenant('acme'), OLD] })
  await mockPeople(page, { acme: [person('ann', 'Ann Writer', 'acme')] })
  await page.route(/\/groups\/acme\/users\/ann/, route => json(route, { tenant_id: 'acme', user_id: 'ann',
    groups: [OLD.id], default_group_id: OLD.id, default_groups: {}, group_repositories: {} }))
  await page.goto('/admin/tenant/groups')
  await expect(page.getByLabel('New terms of Ann Writer go to').locator('option:checked')).toHaveText('Old team')
  await expect(page.getByLabel('New templates of Ann Writer go to').locator('option:checked')).toHaveText('Whole tenant')
})

test('a group made before groups had a feature is given one', async ({ page }) => {
  const [OLD, BOTH, ONE] = [group('platform:old', 'Old team', 'created'), group('platform:both', 'Both', 'approver'), group('platform:one', 'One', 'approver')]
  const at = (group_id: string, repository: string, object_type: string, into: string) => ({ ...APPROVER, group_id, repository_id: `sample-app:${repository}`, object_type, receiving_group: into })
  const sent = await mockPorth(page, { groups: [...GROUPS, OLD, BOTH, ONE], approvers: [
    at(BOTH.id, 'invoice-templates', 'template', TEMPLATES_ACME.id), at(BOTH.id, 'glossary', 'term', GLOSSARY_ACME.id),
    { ...at(ONE.id, 'glossary', 'term', GLOSSARY_ALL.id), tributary: 'everyone', scope: '*' }] })
  await page.goto('/admin/tenant/groups')
  const cells = (name: string) => page.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) }).getByRole('cell')
  const feature = page.getByLabel('Feature', { exact: true })
  await expect(cells('Old team').nth(1)).toHaveText('not chosen')
  await cells('Old team').first().click()
  await expect(feature.getByRole('option')).toHaveText(['Choose a feature…', 'Glossary', 'Invoice templates', 'Expenses'])
  await expect(page.getByText(/If it owns any, choose Glossary\./)).toBeVisible()
  await feature.selectOption('Glossary')
  await page.getByRole('button', { name: 'Choose', exact: true }).click()
  await expect(cells('Old team').nth(1)).toHaveText('Glossary')
  await expect(feature).toHaveCount(0)
  expect(sent).toEqual([['changed', OLD.id, FOR_GLOSSARY]])

  // An approver group can only be given the feature it already approves for, and not one of two.
  await cells('One').first().click()
  await expect(feature.getByRole('option')).toHaveText(['Choose a feature…', 'Glossary'])
  await cells('Both').first().click()
  await expect(page.getByText(/^It approves for more than one feature/)).toBeVisible()
  await expect(feature).toHaveCount(0)

  // Only a group with no feature can take over both of what it does. Once there is none, the
  // page says what to do first rather than let Porth refuse it.
  const remove = page.getByRole('button', { name: 'Delete this group' })
  await remove.click()
  await expect(page.getByLabel('Who takes over').getByRole('option')).toHaveText(['One'])
  await cells('One').first().click()
  await feature.selectOption('Glossary')
  await page.getByRole('button', { name: 'Choose', exact: true }).click()
  await expect(cells('One').nth(1)).toHaveText('Glossary')
  await cells('Both').first().click()
  await remove.click()
  await expect(page.getByText(/^No other approver group can do all of this/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled()

  // The approvers page doesn't offer it until it has a feature, says so, and shows where it is set.
  await page.getByRole('link', { name: 'Approver groups' }).first().click()
  await page.getByLabel('Group', { exact: true }).selectOption(TEMPLATES_ACME.name)
  const approver = page.getByLabel('Invoice templates approver')
  await expect(approver.getByRole('option')).toHaveText(['Nobody: items wait', 'Both', 'Template reviewers'])
  await expect(approver).toHaveValue(BOTH.id)
  await expect(page.getByText(/^Not offered until you choose which feature/)).toContainText('Groups: Both.')
})

test('a group for expenses can be opened to other tenants, and each person has a group of their own', async ({ page }) => {
  const FOR_EXPENSES = { repository_id: 'sample-app:expenses' }
  const accounting = { ...group('acme:accounting', 'Accounting', 'created', FOR_EXPENSES), tenant_id: 'acme', open_to_tenants: false }
  const own = (id: string, name: string) => group(`acme:person:${id}`, name, 'personal', { tenant_id: 'acme', person_id: id })
  const sent = await mockPorth(page, { tenant: 'acme', tributaries: [], approvers: [],
    groups: [...wholeTenant('acme'), accounting, group('acme:sales', 'Sales team', 'created', FOR_GLOSSARY), own('ann', 'Ann Lee'), own('bob', 'Bob Day')] })
  await page.route(/\/users\/organization\//, route => json(route, [person('ann', 'Ann Lee', 'acme'), person('bob', 'Bob Day', 'acme')]))
  let bobs: string[] = []
  await page.route(/\/groups\/acme\/users\//, route => {
    const id = new URL(route.request().url()).pathname.split('/users/')[1]
    return json(route, { tenant_id: 'acme', user_id: id, groups: id === 'bob' ? bobs : [], default_group_id: 'acme:tenant', default_groups: {} })
  })
  await page.route(/\/groups\/acme\/[^/]+\/members\//, route => {
    sent.push([route.request().method(), decodeURIComponent(new URL(route.request().url()).pathname.split('/groups/')[1])])
    bobs = ['acme:person:ann']
    return json(route, {})
  })
  await page.goto('/admin/tenant/groups')

  const row = (id: string) => page.getByRole('row').filter({ has: page.getByRole('cell', { name: id, exact: true }) })
  await expect(row('acme:person:ann')).toContainText('Personal')
  await expect(row('acme:person:ann')).toContainText('1 person')
  await expect(row('acme:accounting')).toContainText('Expenses')
  // Nobody's new expenses go to a group, so there is no default to choose.
  await expect(page.getByRole('columnheader', { name: /^New/ })).toHaveText(['New terms go to', 'New templates go to'])

  await row('acme:accounting').click()
  const open = page.getByRole('checkbox', { name: /People in other tenants can share expenses/ })
  await expect(page.getByText('They still belong to whoever made them.')).toBeVisible()
  await open.click()
  await expect(open).toBeChecked()
  await expect(row('acme:accounting')).toContainText('open to other tenants')
  await open.click()
  await expect(row('acme:accounting')).not.toContainText('open to other tenants')
  // No other feature's items go to another tenant's group.
  await row('acme:sales').click()
  await expect(open).toHaveCount(0)

  // Ann's own group: hers, never taken away from her or deleted; a colleague can be added.
  await row('acme:person:ann').click()
  const panel = page.locator('.fixed').filter({ hasText: 'acme:person:ann' })
  await expect(panel).toContainText('whose it is')
  await expect(panel.getByRole('button', { name: /Remove|Delete|Rename/ })).toHaveCount(0)
  await panel.getByLabel('Person to add').selectOption('bob')
  await panel.getByRole('button', { name: 'Add' }).click()
  await expect(panel.getByRole('button', { name: 'Remove' })).toHaveCount(1)
  await expect(page.getByRole('button', { name: "Ann Lee's own" })).toBeVisible()
  expect(sent).toEqual([['changed', 'acme:accounting', { open_to_tenants: true }], ['changed', 'acme:accounting', { open_to_tenants: false }],
    ['PUT', 'acme/acme:person:ann/members/bob']])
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
  const DESIGNERS = group('platform:designers', 'Designers', 'created', FOR_TEMPLATES)
  const sent = await mockPorth(page, { approvers: [], groups: [...GROUPS, DESIGNERS] })
  await page.goto('/admin/tenant/groups')
  const row = page.getByRole('row', { name: /Sales team/ })
  await row.click()
  await page.getByRole('button', { name: 'Delete this group' }).click()
  await expect(page.getByText('Nobody is in it.')).toBeVisible()
  // An approver group owns nothing, and a group for templates owns no terms, so neither is
  // offered to take over what this one owns.
  await expect(page.getByLabel('Who takes over').getByRole('option')).toHaveText(['Whole tenant'])

  await page.getByRole('button', { name: 'Cancel' }).click()
  expect(sent).toEqual([])
  await page.getByRole('button', { name: 'Delete this group' }).click()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(row).toHaveCount(0)
  expect(sent).toEqual([['deleted', SALES.id, 'platform:tenant']])
})

test('deleting a group that approves says so, and another approver group takes over', async ({ page }) => {
  const LEGAL = group('platform:approver:legal', 'Legal', 'approver', FOR_TEMPLATES)
  const sent = await mockPorth(page, { groups: [...GROUPS, LEGAL] })
  await page.goto('/admin/tenant/groups')
  await page.getByRole('row', { name: /Template reviewers/ }).click()
  await page.getByRole('button', { name: 'Delete this group' }).click()
  await expect(page.getByText('approves what comes into Invoice templates: everyone in Acme Corp', { exact: true })).toBeVisible()
  // No other kind approves, nor another feature's group, so none is offered while this one can.
  await expect(page.getByLabel('Who takes over').getByRole('option')).toHaveText(['Legal'])
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect.poll(() => sent).toEqual([['deleted', REVIEWERS.id, LEGAL.id]])
})

test('deleting a feature\'s only approver group leaves what it approves to the graveyard', async ({ page }) => {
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

test('the page reads its groups a few at a time, so none is refused', async ({ page }) => {
  await mockPorth(page)
  // AWS runs only so many calls at once, and the gateway drops the rest without a reason.
  let [running, most, calls] = [0, 0, 0]
  await page.route(/\/(groups|users|organizations|approver-groups)\//, async route => {
    calls += 1
    most = Math.max(most, running += 1)
    const refused = running > 4
    await new Promise(done => setTimeout(done, 100))
    running -= 1
    return refused ? route.abort() : route.fallback()
  })
  await page.goto('/admin/tenant/groups')
  await expect(page.getByRole('row', { name: /Invoice templates: everyone in Acme Corp/ })).toContainText('everyone in 1 tenant')
  await expect(page.getByText('Network Error')).toHaveCount(0)
  expect(calls).toBeGreaterThan(8)
  expect(most).toBe(4)
})

test('any group is picked from one list, and then its approver', async ({ page }) => {
  const sent = await mockPorth(page)
  await page.goto('/admin/tenant/approver-groups')
  const [group, templates, glossary] = ['Group', 'Invoice templates approver', 'Glossary approver'].map(l => page.getByLabel(l, { exact: true }))
  const set = page.getByRole('button', { name: 'Set', exact: true })
  await expect(group.getByRole('option')).toHaveText(['Choose a group…', ...KEPT.map(g => g.name)])
  await expect(templates).toHaveCount(0)
  // This person may not set a created group's approver, and the page says so.
  await expect(page.getByText(/^Not in the list: Sales team\./)).toBeVisible()

  // A group receives one feature's items, so it has one approver, and only that feature's
  // approver groups are offered.
  await group.selectOption(GLOSSARY_ALL.name)
  await expect(templates).toHaveCount(0)
  await expect(glossary.getByRole('option')).toHaveText(['Nobody: items wait', 'Glossary editors'])
  await glossary.selectOption('Glossary editors')
  await set.click()
  await expect.poll(() => sent).toEqual([['sample-app:glossary/term/everyone', { tenant_id: 'platform', group_id: EDITORS.id }]])

  // An organisation's group is picked the same way.
  await group.selectOption(GLOSSARY_ACME.name)
  await glossary.selectOption('Glossary editors')
  await set.click()
  await expect.poll(() => sent[1]).toEqual(['sample-app:glossary/term/organisation', { tenant_id: 'platform', group_id: EDITORS.id, scope: DEFAULT_ORG.id }])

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

test('a tenant admin picks who approves for each feature\'s whole tenant and each created group', async ({ page }) => {
  const LEGAL = group('acme:approver:legal', 'Legal', 'approver', FOR_GLOSSARY)
  const steps = [['invoice-templates', 'Invoice templates', 'template'], ['glossary', 'Glossary', 'term']]
    .flatMap(([r, n, t]) => [{ ...step(r, n, t, 'tenant'), scope: 'acme' }, step(r, n, t, 'tenant-groups')])
  const [SHARING, SHOPS] = [group('acme:sharing', 'Sharing tenant', 'created', FOR_GLOSSARY), group('acme:shops', 'Shops', 'created', FOR_GLOSSARY)]
  const LAYOUTS = group('acme:layouts', 'Layouts', 'created', FOR_TEMPLATES)
  const SET = { repository_id: 'sample-app:glossary', object_type: 'term', tributary: 'tenant-groups', scope: SHOPS.id, receiving_group: SHOPS.id,
    tenant_id: 'acme', group_id: LEGAL.id, set_by: 'e2e', set_at: '2026-12-30T00:00:00Z' }
  const sent = await mockPorth(page, { tenant: 'acme', groups: [...wholeTenant('acme'), LEGAL, SHARING, SHOPS, LAYOUTS, group('acme:old', 'From before', 'created')].map(g => ({ ...g, tenant_id: 'acme' })),
    approvers: [SET], tributaries: steps })
  // The Groups page says who approves for each.
  await page.goto('/admin/tenant/groups')
  for (const name of ['Glossary', 'Invoice templates']) {
    await page.getByRole('cell', { name: `${name}: whole tenant` }).click()
    await expect(page.getByRole('heading', { name: 'Who approves what comes in' })).toBeVisible()
    await expect(page.getByRole('term').filter({ hasText: /^(Invoice templates|Glossary)$/ })).toHaveText([name])
    await expect(page.getByText('nobody yet')).toBeVisible()
  }
  await page.getByRole('cell', { name: 'Shops', exact: true }).click()
  await expect(page.getByRole('definition').getByRole('button', { name: 'Legal' })).toBeVisible()

  await page.goto('/admin/tenant/approver-groups')
  const group_ = page.getByLabel('Group', { exact: true })
  await expect(group_.getByRole('option')).toHaveText(
    ['Choose a group…', 'Glossary: whole tenant', 'Invoice templates: whole tenant', 'Sharing tenant', 'Shops', 'Layouts'])
  // One with no feature can have no approver until it is given one, and the page says so.
  await expect(page.getByText(/^Not offered until you choose which feature they are for, under Groups: From before\.$/)).toBeVisible()
  await expect(page.getByText(/^Not in the list/)).toHaveCount(0)
  // Nobody can approve templates yet: the one approver group is for the glossary.
  await group_.selectOption('Invoice templates: whole tenant')
  await expect(page.getByLabel('Invoice templates approver').getByRole('option')).toHaveText(['Nobody: items wait'])
  await expect(page.getByText(/^There is no approver group for Invoice templates yet\./)).toBeVisible()
  await group_.selectOption('Glossary: whole tenant')
  await expect(page.getByLabel('Glossary approver').getByRole('option')).toHaveText(['Nobody: items wait', 'Legal'])
  await page.getByLabel('Glossary approver').selectOption('Legal')
  await page.getByRole('button', { name: 'Set' }).click()
  await expect.poll(() => sent).toEqual([['sample-app:glossary/term/tenant', { tenant_id: 'acme', group_id: LEGAL.id }]])

  // Each created group has an approver of its own, for its own feature.
  await group_.selectOption('Layouts')
  await expect(page.getByLabel('Glossary approver')).toHaveCount(0)
  await expect(page.getByLabel('Invoice templates approver')).toBeVisible()
  await group_.selectOption('Sharing tenant')
  await page.getByLabel('Glossary approver').selectOption('Legal')
  await page.getByRole('button', { name: 'Set' }).click()
  await expect.poll(() => sent[1]).toEqual(['sample-app:glossary/term/tenant-groups', { tenant_id: 'acme', group_id: LEGAL.id, scope: SHARING.id }])
  await group_.selectOption('Shops')
  await expect(page.getByLabel('Glossary approver')).toHaveValue(LEGAL.id)
  await page.getByLabel('Glossary approver').selectOption('Nobody: items wait')
  await page.getByRole('button', { name: 'Set' }).click()
  await expect.poll(() => sent[2]).toEqual(['sample-app:glossary/term/tenant-groups', `?scope=${SHOPS.id}`])
})
