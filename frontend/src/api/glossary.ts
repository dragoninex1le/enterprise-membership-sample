import { sharingApiClient } from './shared'

// The glossary (Porth repositories, shared root, PORTH-779), all on the sharing API.
// A term is written as a private addition owned by its writer's default group. Anybody in a
// group who can read it may propose it to that group, in any order: the whole tenant, the
// whole organisation, everyone, or a group an admin made to share into. It waits there for
// that place's approver group, set in Porth's administration (Approver groups).
// Once a term is shared through a step, edits to it are held for the approver group of
// the widest step, and readers keep the approved text.

export type Step = 'tenant' | 'organisation' | 'everyone'
export const STEPS: Step[] = ['tenant', 'organisation', 'everyone']
/** Sharing with groups an admin made: not one step but one for each group, which `to_group`
 * names wherever one is meant. */
export const IN_GROUPS = 'tenant-groups'
export type Where = Step | typeof IN_GROUPS
export const STEP_LABEL: Record<Where, string> = {
  tenant: 'the whole tenant',
  organisation: 'the whole organisation',
  everyone: 'everyone',
  [IN_GROUPS]: 'a group it is shared with',
}
/** What an item is shared through, as the API is told it. */
export type Place = { group: Step } | { group: typeof IN_GROUPS; to_group: string }
export const inGroup = (id: string): Place => ({ group: IN_GROUPS, to_group: id })

/** The root's desk (PORTH-770): readers' suggestions for terms already in the shared
 * glossary, decided by the root's owner group. */
export const ROOT_DESK = 'root'
export type DeskStep = Where | typeof ROOT_DESK
export const DESK_LABEL: Record<DeskStep, string> = { ...STEP_LABEL, root: 'everyone (the shared glossary)' }

export interface Revision { title: string; body: string; edited_by?: string; at?: string }

export interface Suggestion {
  id: string
  title: string
  body: string
  see_also: string[]
  by_user: string
  by_tenant: string
  at: string
  step?: DeskStep
  reason?: string
  declined_by?: string
  declined_by_tenant?: string
  declined_at?: string
}

/** A decline or a taking-out, with its reason for the owner group. */
export interface Decided {
  step: Where; to_group?: string | null; reason: string; by_user: string; by_tenant: string; at: string
}

/** What the Propose buttons need to know of an item. `propose_to`: the steps and groups the
 * reader is in, so may propose it to. */
export interface Proposable {
  owner_group: string
  owner_tenant_id: string | null
  owner_organization_id?: string | null
  propose_to?: string[]
  status: Status
}

/** Where an item stands on its way to the people who read it. */
export interface Status {
  shared: Step[]
  waiting: Step[]
  widest: Step | null
  /** The groups an admin made that it is shared with, or proposed to. Somebody outside its
   * owner group is told only of those they are in or approve for. */
  groups: { group_id: string; waiting: boolean; name?: string; tenant_name?: string }[]
  /** The step whose approver group decides edits; null while edits go live. */
  edits_decided_at: Where | null
  sent_back?: Decided | null
  taken_out?: Decided | null
}

export interface TermStatus extends Status {
  /** Part of the shared glossary: approved at the last step, so its root's owner group
   * looks after it (PORTH-770). */
  in_root: boolean
  /** The addition it was promoted from, on a root term. */
  promoted_from?: { object_id: string; tenant_id: string | null; group: string | null } | null
}

export interface Term {
  object_id: string
  title: string
  slug: string
  body: string
  see_also: string[]
  owner_tenant_id: string | null
  owner_organization_id?: string | null
  owner_group: string
  propose_to?: string[]
  created_by?: string
  edited_by?: string
  history?: Revision[]
  status: TermStatus
  updated_at?: string
  my_suggestions?: Suggestion[]
  my_returned?: Suggestion[]
}

/** One approver desk: a step, at one scope, that one of the caller's groups approves on. */
export interface Desk { repository_id: string; object_type: string; tributary: Where; scope: string; group: string }

/** Where one of these desks' approver groups may take an item of their own back out of. */
export function takenOutOf(item: { owner_tenant_id: string | null; owner_organization_id?: string | null; status: Status }, desks: Desk[]): Place[] {
  return desks.flatMap((d): Place[] => {
    if (d.tributary === IN_GROUPS) {
      return item.status.groups.some(g => g.group_id === d.scope && !g.waiting) ? [inGroup(d.scope)] : []
    }
    const scope = d.tributary === 'tenant' ? item.owner_tenant_id
      : d.tributary === 'organisation' ? item.owner_organization_id : '*'
    return d.scope === scope && item.status.shared.includes(d.tributary) ? [{ group: d.tributary }] : []
  })
}

/** What any desk says of an entry, whatever the item is. */
export interface OnDesk {
  kind: 'proposal' | 'change'
  /** The group it is for, where the step is one of those. */
  scope: string
  /** The caller's approver group that decides it. */
  group: string
  /** When it was proposed there. An approval says it, so one that changed since is not approved unread. */
  proposed_at?: string
  /** An edit to an item that also waits somewhere: it can be sent back, and accepted once that is decided. */
  waits?: boolean
}

export interface DeskEntry extends OnDesk {
  step: DeskStep
  term: Term
  suggestion?: Suggestion
}

export interface GlossaryMe {
  tenant_id: string
  user_id: string
  organization_id: string | null
  /** Every group the caller is in, their whole tenant and the groups EMS keeps included. */
  groups: string[]
  /** Those that may own a term: the glossary's whole tenant first, then the created ones. */
  owner_groups: string[]
  /** What a new term of theirs belongs to. */
  default_group: string
  may_write: boolean
  desks: Desk[]
  /** One of the caller's groups owns the shared glossary's root: it edits root terms and
   * decides what readers suggest for them. */
  owns_root: boolean
  steps: { group: Step; after: Step | null; rights: string[]; requires_approval: boolean }[]
}

export interface TermBody { title: string; body: string; see_also: string[] }

/** An edit held for an approver group, not yet live. */
export interface Held { held: true; step: Where; suggestion: Suggestion }

/** What one term carries, how far it reaches, and what Porth's check decides for the
 * reader on every act (GET /shared/glossary/{id}/permissions). */
export interface TermPermissions {
  object_id: string
  access_number: string
  fields: Record<string, number>
  owner_tenant_id: string | null
  owner_organization_id: string | null
  owner_group: string | null
  flags: { flag: string; bit: number; on: boolean }[]
  steps: { group: Step; after: Step | null; rights: string[]; requires_approval: boolean;
           shared: boolean; waiting: boolean; scope: string | null }[]
  group_rows: { group_id: string; rights: number; pending: boolean }[]
  you: {
    groups: string[]
    reach: { group: string; rights: string[] }[]
    actions: { action: string; step: Where | null; to_group: string | null; allowed: boolean; reason: string; detail: string; group: string | null }[]
  }
}

export const glossaryApi = {
  read: () => sharingApiClient.get<Term[]>('/shared/glossary').then(r => r.data),
  mine: () => sharingApiClient.get<Term[]>('/shared/glossary/mine').then(r => r.data),
  me: () => sharingApiClient.get<GlossaryMe>('/shared/glossary/me').then(r => r.data),
  desk: () => sharingApiClient.get<DeskEntry[]>('/shared/glossary/desk').then(r => r.data),
  term: (id: string) => sharingApiClient.get<Term>(`/shared/glossary/${id}`).then(r => r.data),
  permissions: (id: string) =>
    sharingApiClient.get<TermPermissions>(`/shared/glossary/${id}/permissions`).then(r => r.data),

  // The owner group's side.
  write: (body: TermBody) => sharingApiClient.post<Term>('/shared/glossary', body).then(r => r.data),
  /** Live before any step needing approval; held (202) after one. */
  edit: (id: string, body: TermBody) =>
    sharingApiClient.put<Term | Held>(`/shared/glossary/${id}`, body).then(r => r.data),
  propose: (id: string, to: Place) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/share`, to).then(r => r.data),
  /** Withdraw a proposal still waiting, or remove access from a step or a group. */
  unshare: (id: string, from: Place) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/unshare`, from).then(r => r.data),
  changeOwner: (id: string, groupId: string) =>
    sharingApiClient.put<Term>(`/shared/glossary/${id}/owner`, { group_id: groupId }).then(r => r.data),
  remove: (id: string) => sharingApiClient.delete(`/shared/glossary/${id}`),

  // Readers.
  suggest: (id: string, body: TermBody) =>
    sharingApiClient.post<Suggestion>(`/shared/glossary/${id}/suggestions`, body).then(r => r.data),

  // Approver groups.
  approve: (id: string, at: Place, seen?: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/approve`, { ...at, seen }).then(r => r.data),
  decline: (id: string, at: Place, reason: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/decline`, { ...at, reason }).then(r => r.data),
  takeOut: (id: string, from: Place, reason: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/take-out`, { ...from, reason }).then(r => r.data),
  accept: (id: string, sid: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/suggestions/${sid}/accept`).then(r => r.data),
  reject: (id: string, sid: string, reason: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/suggestions/${sid}/reject`, { reason }).then(r => r.data),
}
