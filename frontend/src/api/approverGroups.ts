// PORTH-766 — who approves what comes into each group of a shared repository, on Porth's
// /approver-groups routes. An approver group is a tenant plus one of its groups;
// its members approve from their own tenant. Nobody is appointed as a person.
//
// A tenant step, and the approver of each group a tenant's admin made to share into, is set
// by that tenant's admin, from inside it. An organisation or
// everyone step is set by a platform admin. Either way the caller also needs the
// step's approver permission (glossary.appoint.*).
import { apiClient } from './client'
import type { Group } from './types'

/** `group`: each group an admin of the tenant made has an approver of its own. */
export type ScopeKind = 'tenant' | 'group' | 'organisation' | 'everyone'

/** A step that needs approval, whose approver group the caller may set. */
export interface ApprovalStep {
  repository_id: string
  repository_name: string
  object_type: string
  tributary: string
  after: string | null
  scope_kind: ScopeKind
  /** The caller's tenant for a tenant step; empty where the caller picks it (a group, an
   * organisation) or there is none (everyone). */
  scope: string
  /** The group of the app's that it leads to, as that group's `step`; empty inside a tenant. */
  into: string
  approver_permission: string
}

/** Whether *step* is how items come into *group*. */
export const leadsTo = (step: ApprovalStep, group: Group): boolean =>
  step.scope_kind === 'tenant' ? group.kind === 'tenant' && group.repository_id === step.repository_id
    : step.scope_kind === 'group' ? group.kind === 'created' && group.repository_id === step.repository_id
    : group.kind === 'application' && group.step === step.into
      && group.kept_by === step.repository_id.split(':')[0]

export interface ApproverGroup {
  repository_id: string
  object_type: string
  tributary: string
  /** The owner tenant, the group shared into, the organisation, or '*' for everyone. */
  scope: string
  tenant_id: string
  group_id: string
  set_by: string
  set_at: string
  /** The group its approval lets items into (PORTH-789). */
  receiving_group: string
}

export interface RootOwner { repository_id: string; tenant_id: string; group_id: string; set_by: string; set_at: string }

export interface ApproverGroupsView {
  tributaries: ApprovalStep[]
  approver_groups: ApproverGroup[]
  roots: { repository_id: string; repository_name: string; owner: RootOwner | null }[]
}

export interface SetApproverGroup { group_id: string; tenant_id?: string; scope?: string }

const path = (s: { repository_id: string; object_type: string; tributary: string }) =>
  `/approver-groups/${s.repository_id}/${s.object_type}/${s.tributary}`

export const approverGroupsApi = {
  list: () => apiClient.get<ApproverGroupsView>('/approver-groups/').then(r => r.data),
  set: (step: ApprovalStep, body: SetApproverGroup) =>
    apiClient.put<Omit<ApproverGroup, 'receiving_group'>>(path(step), body).then(r => r.data),
  clear: (step: ApprovalStep, scope?: string) =>
    apiClient.delete(path(step), { params: scope ? { scope } : {} }),
}
