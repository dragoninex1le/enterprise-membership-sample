// The groups of tenants EMS keeps in Porth (PORTH-789): everyone, everyone in an
// organisation, an organisation's tenants of one type. lambdas/sample_app/tenant_groups.py
// decides which there are and writes these keys; this reads them back from a group's id,
// {platform tenant}:app:{application}:{key}, for a page that has only the id.

const APPLICATION = 'sample-app'

function keyOf(groupId: string): string | null {
  const [, app, namespace, ...key] = groupId.split(':')
  return app === 'app' && namespace === APPLICATION && key.length ? key.join(':') : null
}

/** Whether every tenant in the group is in this organisation, so it can approve there. */
export function isOrganisationsGroup(groupId: string, organisationId: string): boolean {
  const base = `organisation.${organisationId}`
  const key = keyOf(groupId)
  return !!organisationId && (key === base || !!key?.startsWith(`${base}.`))
}

/** What to call one of these groups where its name is not known; null for any other group. */
export function tenantGroupLabel(groupId: string): string | null {
  const key = keyOf(groupId)
  if (!key) return null
  if (key === 'everyone') return 'everyone, in every tenant'
  const type = key.match(/\.(production|staging|development|sandbox)$/)?.[1]
  if (key.startsWith('organisation.')) return type ? `the organisation's ${type} tenants` : 'everyone in the organisation'
  return key
}
