// The groups EMS keeps in Porth (PORTH-789): for templates and for terms, one for everyone
// and one for each organisation. They are what those items are shared into.
// lambdas/sample_app/tenant_groups.py decides which there are and writes these keys
// ({feature}-everyone, {feature}-organisation.{id}); this reads them back from a group's id,
// {platform tenant}:app:{application}:{key}, for a page about one feature that has only the id.

const APPLICATION = 'sample-app'

/** What to call one of these groups where its name is not known; null for any other group. */
export function tenantGroupLabel(groupId: string): string | null {
  const [, app, namespace, ...rest] = groupId.split(':')
  if (app !== 'app' || namespace !== APPLICATION || !rest.length) return null
  const key = rest.join(':')
  if (/^[a-z]+-everyone$/.test(key)) return 'everyone'
  return /^[a-z]+-organisation\./.test(key) ? 'everyone in the organisation' : key
}
