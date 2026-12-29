// The groups EMS keeps in Porth (PORTH-789): Everyone, and everyone in each organisation.
// They are what templates and terms are shared into. lambdas/sample_app/tenant_groups.py
// decides which there are and writes these keys; this reads them back from a group's id,
// {platform tenant}:app:{application}:{key}, for a page that has only the id.

const APPLICATION = 'sample-app'

/** What to call one of these groups where its name is not known; null for any other group. */
export function tenantGroupLabel(groupId: string): string | null {
  const [, app, namespace, ...rest] = groupId.split(':')
  if (app !== 'app' || namespace !== APPLICATION || !rest.length) return null
  const key = rest.join(':')
  if (key === 'everyone') return 'everyone'
  return key.startsWith('organisation.') ? 'everyone in the organisation' : key
}
