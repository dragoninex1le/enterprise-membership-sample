import { sampleApiClient } from './sampleApp'
import { sharingApiClient } from './shared'
import { STEPS, type Decided, type Desk, type Step } from './glossary'

// Invoice templates (Porth repositories, root-per-tenant; PORTH-780). The owner group's
// side is on the sample app's API; readers and the approver groups are on the sharing API.
// A template belongs to its writer's default group for templates (the whole tenant unless an
// admin set one; PORTH-789). It is proposed to the whole tenant, the whole organisation, then
// everyone, and waits at each for that step's approver group (PORTH-790). Once a step shares
// it, edits are held for the approver group of the widest step.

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
  step?: Step
  /** Made by the person reading it (an owner's own list only). */
  mine?: boolean
  reason?: string
}

export interface TemplateStatus {
  shared: Step[]
  waiting: Step[]
  widest: Step | null
  /** The step whose approver group decides edits; null while edits go live. */
  edits_decided_at: Step | null
  sent_back?: Decided | null
  taken_out?: Decided | null
}

export interface Template extends TemplateBody {
  object_id: string
  owner_tenant_id: string
  owner_organization_id?: string | null
  owner_group: string
  source?: string
  conditions: string[]
  take_up_allowed: boolean
  logo_url?: string | null
  status: TemplateStatus
  /** The owner group's own list: edits waiting for approval, and those sent back. */
  held?: TemplateEdit[]
  returned?: TemplateEdit[]
}

export interface TemplateDeskEntry {
  kind: 'proposal' | 'change'
  step: Step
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

/** The next step the owner may propose the template to, if any: the one after the widest it
 * is shared through, since a template shared before there was a step for the whole tenant
 * passed over that one. A tenant in no organisation skips the organisation step; a copy is
 * never shared on. */
export function nextTemplateStep(t: Template): Step | null {
  if (t.source || t.status.waiting.length) return null
  const after = t.status.widest ? STEPS.indexOf(t.status.widest) + 1 : 0
  return STEPS.slice(after).find(s => s !== 'organisation' || t.owner_organization_id) ?? null
}

const own = '/sample/templates'
const shared = '/shared/templates'

export const templatesApi = {
  // The owner group.
  me: () => sampleApiClient.get<TemplatesMe>(`${own}/me`).then(r => r.data),
  mine: () => sampleApiClient.get<Template[]>(own).then(r => r.data),
  create: (body: TemplateBody) => sampleApiClient.post<Template>(own, body).then(r => r.data),
  /** Live until a step shares the template; held (202) after that. */
  edit: (id: string, body: TemplateBody) =>
    sampleApiClient.put<Template | { held: true; step: Step }>(`${own}/${id}`, body).then(r => r.data),
  setConditions: (id: string, conditions: string[]) =>
    sampleApiClient.put(`${own}/${id}/conditions`, { conditions }),
  allowCopies: (id: string, allowed: boolean) => sampleApiClient.put(`${own}/${id}/take-up`, { allowed }),
  changeOwner: (id: string, groupId: string) => sampleApiClient.put(`${own}/${id}/owner`, { group_id: groupId }),
  propose: (id: string, group: Step) => sampleApiClient.post(`${own}/${id}/share`, { group }),
  /** Withdraw a proposal still waiting, or stop sharing from a step on. */
  unshare: (id: string, group: Step) => sampleApiClient.post(`${own}/${id}/unshare`, { group }),
  recall: (id: string) => sampleApiClient.post(`${own}/${id}/recall`),
  track: (id: string) => sampleApiClient.get<TrackRow[]>(`${own}/${id}/track`).then(r => r.data),
  remove: (id: string) => sampleApiClient.delete(`${own}/${id}`),

  // Readers.
  shared: () => sharingApiClient.get<Template[]>(shared).then(r => r.data),
  open: (id: string) => sharingApiClient.get<Template>(`${shared}/${id}`).then(r => r.data),
  copy: (id: string) => sharingApiClient.post(`${shared}/${id}/take-up`),

  // Approver groups.
  desk: () => sharingApiClient.get<TemplateDesk>(`${shared}/desk`).then(r => r.data),
  approve: (id: string, group: Step) => sharingApiClient.post(`${shared}/${id}/approve`, { group }),
  decline: (id: string, group: Step, reason: string) =>
    sharingApiClient.post(`${shared}/${id}/decline`, { group, reason }),
  takeOut: (id: string, group: Step, reason: string) =>
    sharingApiClient.post(`${shared}/${id}/take-out`, { group, reason }),
  accept: (id: string, edit: string) => sharingApiClient.post(`${shared}/${id}/suggestions/${edit}/accept`),
  reject: (id: string, edit: string, reason: string) =>
    sharingApiClient.post(`${shared}/${id}/suggestions/${edit}/reject`, { reason }),
}
