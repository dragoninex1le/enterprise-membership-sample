// PORTH-763 — a tenant's groups and their members, on Porth's /groups routes.
// Porth answers them only inside the group's own tenant, for a holder of
// tenant.groups.manage (platform.groups.manage in the platform tenant).
import { apiClient } from './client'
import type { Group, GroupMembers, ShareableGroup, UserGroups } from './types'

// Group ids carry a colon ({tenant}:{id}); encode them like any path segment.
const seg = encodeURIComponent

export const groupsApi = {
  /** The tenant's built-in groups first, then those its administrator made, by name. */
  list: (tenantId: string) =>
    apiClient.get<Group[]>('/groups/', { params: { tenant_id: tenantId } }).then(r => r.data),
  /** The groups an admin of the caller's tenant made to share one repository's items into, by
   * name, then those other tenants opened, where its items can go to one. For whoever shares: it needs no permission, and says nothing of who is in them. */
  shareable: (repositoryId: string) =>
    apiClient.get<ShareableGroup[]>('/groups/shareable', { params: { repository_id: repositoryId } }).then(r => r.data),
  /** Neither its kind nor the repository it is for can be changed afterwards. */
  create: (tenantId: string, name: string, kind: 'created' | 'approver', repositoryId: string) =>
    apiClient.post<Group>('/groups/', { tenant_id: tenantId, name, kind, repository_id: repositoryId }).then(r => r.data),
  /** A group and, for one an admin made or the graveyard, its members and their tenants. */
  get: (tenantId: string, groupId: string) =>
    apiClient.get<GroupMembers>(`/groups/${seg(tenantId)}/${seg(groupId)}`).then(r => r.data),
  rename: (tenantId: string, groupId: string, name: string) =>
    apiClient.patch<Group>(`/groups/${seg(tenantId)}/${seg(groupId)}`, { name }).then(r => r.data),
  /** Say which repository a group made without one is for, once. A member whose default
   * group it was everywhere has it as their default there instead. */
  setRepository: (tenantId: string, groupId: string, repositoryId: string) =>
    apiClient.patch<Group>(`/groups/${seg(tenantId)}/${seg(groupId)}`, { repository_id: repositoryId }).then(r => r.data),
  /** Let people in other tenants share into a created group, or stop that. What they shared
   * before stays. */
  setOpen: (tenantId: string, groupId: string, open: boolean) =>
    apiClient.patch<Group>(`/groups/${seg(tenantId)}/${seg(groupId)}`, { open_to_tenants: open }).then(r => r.data),
  /** Delete a created or approver group. Porth can't see what a group owns in each
   * application, so it asks which takes over: the whole tenant, or another created group.
   * Where an approver group approves, another approver group does. */
  remove: (tenantId: string, groupId: string, successor: string) =>
    apiClient.delete(`/groups/${seg(tenantId)}/${seg(groupId)}`, { params: { successor } }),
  /** `memberTenantId` is the person's own tenant, when it is not the group's: only a
   * platform group takes another tenant's people (PORTH-787). */
  addMember: (tenantId: string, groupId: string, userId: string, memberTenantId?: string) =>
    apiClient.put(`/groups/${seg(tenantId)}/${seg(groupId)}/members/${seg(userId)}`, undefined,
      { params: memberTenantId ? { member_tenant_id: memberTenantId } : {} }),
  removeMember: (tenantId: string, groupId: string, userId: string) =>
    apiClient.delete(`/groups/${seg(tenantId)}/${seg(groupId)}/members/${seg(userId)}`),
  userGroups: (tenantId: string, userId: string) =>
    apiClient.get<UserGroups>(`/groups/${seg(tenantId)}/users/${seg(userId)}`).then(r => r.data),
  /** Their default group in one repository: the whole-tenant group, or a created group the
   * user is in. */
  setDefault: (tenantId: string, userId: string, groupId: string, repositoryId: string) =>
    apiClient.put<UserGroups>(`/groups/${seg(tenantId)}/users/${seg(userId)}/default`,
      { group_id: groupId, repository_id: repositoryId }).then(r => r.data),
}
