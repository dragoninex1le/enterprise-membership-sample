import { sampleApiClient } from './sampleApp'
import { sharingApiClient } from './shared'
import type { Desk, Place, Status, Where } from './glossary'

// Invoice templates (Porth repositories, root-per-tenant; PORTH-780). The owner group's
// side is on the sample app's API; readers and the approver groups are on the sharing API.
// A template belongs to its writer's default group for templates (the whole tenant unless an
// admin set one; PORTH-789). Anybody in a group who can read it may propose it to that group,
// in any order: the whole tenant, the whole organisation, everyone, or a group an admin made
// to share into. It waits there for that place's approver group (PORTH-790). Once anybody else
// has it, edits are held for the approver group of the widest step.

export interface TemplateBody {
  name: string
  header: string
  footer: string
  payment_terms: string
  accent_colour: string
}

/** An edit held for approval, or one that was sent back. */
export interface TemplateEdit extends TemplateBody {
  id: string
  by_user: string
  by_tenant: string
  at: string
  step?: Where
  /** Made by the person reading it (an owner's own list only). */
  mine?: boolean
  reason?: string
}

export interface Template extends TemplateBody {
  object_id: string
  owner_tenant_id: string
  owner_organization_id?: string | null
  owner_group: string
  propose_to?: string[]
  source?: string
  conditions: string[]
  take_up_allowed: boolean
  logo_url?: string | null
  /** When it was last proposed, which an approval says. */
  proposed_at?: string
  status: Status
  /** The owner group's own list: edits waiting for approval, and those sent back. */
  held?: TemplateEdit[]
  returned?: TemplateEdit[]
}

export interface TemplateDeskEntry {
  kind: 'proposal' | 'change'
  step: Where
  scope: string
  group: string
  template: Template
  suggestion?: TemplateEdit
}

/** The steps the caller's groups approve for templates, and what waits there. */
export interface TemplateDesk { desks: Desk[]; waiting: TemplateDeskEntry[] }

/** Your groups that may own a template (the whole tenant first), and the one a new template
 * of yours belongs to. */
export interface TemplatesMe { owner_groups: string[]; default_group: string }

export interface TrackRow { act: string; actor_tenant_id: string; actor_user_id: string; at: string; tributary?: string }

const own = '/sample/templates'
const shared = '/shared/templates'

export const templatesApi = {
  // The owner group.
  me: () => sampleApiClient.get<TemplatesMe>(`${own}/me`).then(r => r.data),
  mine: () => sampleApiClient.get<Template[]>(own).then(r => r.data),
  create: (body: TemplateBody) => sampleApiClient.post<Template>(own, body).then(r => r.data),
  /** Live until a step shares the template; held (202) after that. */
  edit: (id: string, body: TemplateBody) =>
    sampleApiClient.put<Template | { held: true; step: Where }>(`${own}/${id}`, body).then(r => r.data),
  setConditions: (id: string, conditions: string[]) =>
    sampleApiClient.put(`${own}/${id}/conditions`, { conditions }),
  allowCopies: (id: string, allowed: boolean) => sampleApiClient.put(`${own}/${id}/take-up`, { allowed }),
  changeOwner: (id: string, groupId: string) => sampleApiClient.put(`${own}/${id}/owner`, { group_id: groupId }),
  propose: (id: string, to: Place) => sampleApiClient.post(`${own}/${id}/share`, to),
  /** Withdraw a proposal still waiting, or stop sharing with a step or a group. */
  unshare: (id: string, from: Place) => sampleApiClient.post(`${own}/${id}/unshare`, from),
  recall: (id: string) => sampleApiClient.post(`${own}/${id}/recall`),
  track: (id: string) => sampleApiClient.get<TrackRow[]>(`${own}/${id}/track`).then(r => r.data),
  remove: (id: string) => sampleApiClient.delete(`${own}/${id}`),

  // Readers.
  shared: () => sharingApiClient.get<Template[]>(shared).then(r => r.data),
  open: (id: string) => sharingApiClient.get<Template>(`${shared}/${id}`).then(r => r.data),
  proposeShared: (id: string, to: Place) => sharingApiClient.post(`${shared}/${id}/share`, to),
  copy: (id: string) => sharingApiClient.post(`${shared}/${id}/take-up`),

  // Approver groups.
  desk: () => sharingApiClient.get<TemplateDesk>(`${shared}/desk`).then(r => r.data),
  approve: (id: string, at: Place, seen?: string) => sharingApiClient.post(`${shared}/${id}/approve`, { ...at, seen }),
  decline: (id: string, at: Place, reason: string) =>
    sharingApiClient.post(`${shared}/${id}/decline`, { ...at, reason }),
  takeOut: (id: string, from: Place, reason: string) =>
    sharingApiClient.post(`${shared}/${id}/take-out`, { ...from, reason }),
  accept: (id: string, edit: string) => sharingApiClient.post(`${shared}/${id}/suggestions/${edit}/accept`),
  reject: (id: string, edit: string, reason: string) =>
    sharingApiClient.post(`${shared}/${id}/suggestions/${edit}/reject`, { reason }),
}
