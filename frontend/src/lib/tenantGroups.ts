// EMS's features whose items groups own or share, and the groups EMS keeps for them.
//
// The groups EMS keeps in Porth (PORTH-789): for templates and for terms, one for everyone
// and one for each organisation. They are what those items are shared into.
// lambdas/sample_app/tenant_groups.py decides which there are and writes these keys
// ({feature}-everyone, {feature}-organisation.{id}); this reads them back from a group's id,
// {platform tenant}:app:{application}:{key}, for a page about one feature that has only the id.

import type { Group, UserGroups } from '../api/types'

const APPLICATION = 'sample-app'

/** Each is a Porth repository, declared in deploy/sample-app/permissions.json. `key` is what
 * the groups EMS keeps for it begin with. `personal`: each item belongs to the person who made
 * it, so a group only has them shared with it, and may be open to other tenants. */
export interface Feature { id: string; key: string; name: string; items: string; personal: boolean }
export const GLOSSARY: Feature = { id: `${APPLICATION}:glossary`, key: 'glossary', name: 'Glossary', items: 'terms', personal: false }
export const TEMPLATES: Feature = { id: `${APPLICATION}:invoice-templates`, key: 'templates', name: 'Invoice templates', items: 'templates', personal: false }
export const EXPENSES: Feature = { id: `${APPLICATION}:expenses`, key: 'expenses', name: 'Expenses', items: 'expenses', personal: true }
export const FEATURES = [GLOSSARY, TEMPLATES, EXPENSES]

/** The feature a group is for; undefined for the graveyard, and for a group made before
 * groups had one, until an admin chooses it. */
export const featureOf = (g: Group): Feature | undefined =>
  FEATURES.find(f => f.id === g.repository_id
    || (g.kept_by === APPLICATION && !!g.step?.startsWith(`${f.key}-`)))

/** The default group a person has for a feature: its own, or else the one they have
 * everywhere. A group from before groups had a feature owns terms alone, so where that one is
 * theirs everywhere it is their glossary default only (lambdas/sample_app/shared_content.py). */
export function defaultFor(ug: UserGroups, feature: Feature, everywhere: Group | undefined, wholeTenantId: string): string {
  const own = ug.default_groups[feature.id]
  if (own) return own
  return everywhere?.kind === 'created' && feature.key !== 'glossary' ? wholeTenantId : ug.default_group_id
}

/** What to call one of these groups where its name is not known; null for any other group. */
export function tenantGroupLabel(groupId: string): string | null {
  const [, app, namespace, ...rest] = groupId.split(':')
  if (app !== 'app' || namespace !== APPLICATION || !rest.length) return null
  const key = rest.join(':')
  if (/^[a-z]+-everyone$/.test(key)) return 'everyone'
  return /^[a-z]+-organisation\./.test(key) ? 'everyone in the organisation' : key
}
