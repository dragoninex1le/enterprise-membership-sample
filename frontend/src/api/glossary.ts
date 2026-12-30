import { sharingApiClient } from './shared'

// The glossary (Porth repositories, shared root, PORTH-779), all on the sharing API.
// A term is written as a private addition owned by its writer's default group, then
// proposed step by step: the whole tenant, the whole organisation, everyone. Each step
// waits for that step's approver group, set in Porth's administration (Approver groups).
// Once a term is shared through a step, edits to it are held for the approver group of
// the widest step, and readers keep the approved text.

export type Step = 'tenant' | 'organisation' | 'everyone'
export const STEPS: Step[] = ['tenant', 'organisation', 'everyone']
export const STEP_LABEL: Record<Step, string> = {
  tenant: 'the whole tenant',
  organisation: 'the whole organisation',
  everyone: 'everyone',
}

/** The root's desk (PORTH-770): readers' suggestions for terms already in the shared
 * glossary, decided by the root's owner group. */
export const ROOT_DESK = 'root'
export type DeskStep = Step | typeof ROOT_DESK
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
export interface Decided { step: Step; reason: string; by_user: string; by_tenant: string; at: string }

export interface TermStatus {
  shared: Step[]
  waiting: Step[]
  widest: Step | null
  /** The step whose approver group decides edits; null while edits go live. */
  edits_decided_at: Step | null
  sent_back?: Decided | null
  taken_out?: Decided | null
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
  created_by?: string
  edited_by?: string
  history?: Revision[]
  status: TermStatus
  updated_at?: string
  my_suggestions?: Suggestion[]
  my_returned?: Suggestion[]
}

/** One approver desk: a step, at one scope, that one of the caller's groups approves on. */
export interface Desk { repository_id: string; object_type: string; tributary: Step; scope: string; group: string }

export interface DeskEntry {
  kind: 'proposal' | 'change'
  step: DeskStep
  scope: string
  /** The caller's approver group that decides it. */
  group: string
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
export interface Held { held: true; step: Step; suggestion: Suggestion }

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
    actions: { action: string; step: Step | null; allowed: boolean; reason: string; detail: string; group: string | null }[]
  }
}

/** The next step the owner group may propose the term to, if any. A tenant in no
 * organisation skips the organisation step. */
export function nextStep(t: Term): Step | null {
  if (t.status.waiting.length) return null
  for (const s of STEPS) {
    if (s === 'organisation' && !t.owner_organization_id) continue
    if (!t.status.shared.includes(s)) return s
  }
  return null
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
  propose: (id: string, step: Step) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/share`, { group: step }).then(r => r.data),
  /** Withdraw a proposal still waiting, or remove access from a step and every step after. */
  unshare: (id: string, step: Step) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/unshare`, { group: step }).then(r => r.data),
  changeOwner: (id: string, groupId: string) =>
    sharingApiClient.put<Term>(`/shared/glossary/${id}/owner`, { group_id: groupId }).then(r => r.data),
  remove: (id: string) => sharingApiClient.delete(`/shared/glossary/${id}`),

  // Readers.
  suggest: (id: string, body: TermBody) =>
    sharingApiClient.post<Suggestion>(`/shared/glossary/${id}/suggestions`, body).then(r => r.data),

  // Approver groups.
  approve: (id: string, step: Step) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/approve`, { group: step }).then(r => r.data),
  decline: (id: string, step: Step, reason: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/decline`, { group: step, reason }).then(r => r.data),
  takeOut: (id: string, step: Step, reason: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/take-out`, { group: step, reason }).then(r => r.data),
  accept: (id: string, sid: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/suggestions/${sid}/accept`).then(r => r.data),
  reject: (id: string, sid: string, reason: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/suggestions/${sid}/reject`, { reason }).then(r => r.data),
}
