import { sampleApiClient } from './sampleApp'
import { sharingApiClient } from './shared'

// The glossary (Porth repositories, shared root, PORTH-722). A term is added from its
// writer's tenant through three approval points: the tenant, its organisation, then
// every tenant. One row throughout, owned by the writer's tenant; each approval widens
// how far it reaches. The writer's side is on the app API (/sample/glossary); reading,
// the approver's desk, suggestions and appointments are on the sharing API.

export type Point = 'tenant' | 'organisation' | 'everyone'
export const POINTS: Point[] = ['tenant', 'organisation', 'everyone']
export const POINT_LABEL: Record<Point, string> = {
  tenant: 'your tenant',
  organisation: 'the organisation',
  everyone: 'every tenant',
}

export interface Revision { title: string; body: string; edited_by?: string; at?: string }

export interface Suggestion {
  id: string
  title: string
  body: string
  see_also: string[]
  by_user: string
  by_tenant: string
  at: string
  reason?: string
  declined_by?: string
  declined_by_tenant?: string
  declined_at?: string
}

export interface SentBack { point: Point; reason: string; by_user: string; by_tenant: string; at: string }

export interface TermStatus {
  approved_to: Point | null
  waiting_at: Point[]
  approved: Point[]
  sent_back?: SentBack | null
}

export interface Term {
  object_id: string
  title: string
  slug: string
  body: string
  see_also: string[]
  owner_tenant_id: string | null
  owner_organization_id?: string | null
  writer_user_id?: string
  contributed_by_tenant?: string
  history?: Revision[]
  status: TermStatus
  updated_at?: string
  my_suggestions?: Suggestion[]
  my_returned?: Suggestion[]
}

export interface DeskEntry {
  kind: 'proposal' | 'change'
  point: Point
  term: Term
  suggestion?: Suggestion
}

export interface GlossaryMe {
  tenant_id: string
  user_id: string
  organization_id: string | null
  platform_operator: boolean
  /** The points this person is appointed to approve at. */
  approves: Point[]
  /** The points whose approvers this person may appoint (they hold that permission). */
  appoints: Point[]
}

export interface Appointment {
  point: Point
  role: string
  tenant_id: string
  user_id: string
  organization_id?: string | null
  at?: string
}

export interface TermBody { title: string; body: string; see_also: string[] }

/** What one term carries and allows, by object role, and what Porth's check decides for
 * the reader on each action today (GET /shared/glossary/{id}/permissions). */
export interface TermPermissions {
  object_id: string
  access_number: string
  fields: Record<string, number>
  owner_tenant_id: string | null
  owner_organization_id: string | null
  writer_user_id: string | null
  approved_at: Point[]
  waiting_at: Point[]
  switches: { action: string; bit: number; on: boolean }[]
  roles: { role: string; point: Point | null; actions: string[] }[]
  you: {
    roles: string[]
    actions: { action: string; allowed: boolean; reason: string; detail: string }[]
  }
}

/** The point after *p* on the path, if any. */
export function nextPoint(p: Point | null): Point | null {
  if (p === null) return 'tenant'
  const i = POINTS.indexOf(p)
  return i < POINTS.length - 1 ? POINTS[i + 1] : null
}

export const glossaryApi = {
  // The writer's side.
  mine: () => sampleApiClient.get<Term[]>('/sample/glossary/mine').then(r => r.data),
  write: (body: TermBody) => sampleApiClient.post<Term>('/sample/glossary/mine', body).then(r => r.data),
  edit: (id: string, body: TermBody) => sampleApiClient.put<Term>(`/sample/glossary/mine/${id}`, body).then(r => r.data),
  /** The writer offers their term at *point* (the first is offered as it is written). */
  proposeMine: (id: string, point: Point) =>
    sampleApiClient.post<Term>(`/sample/glossary/mine/${id}/propose`, { point }).then(r => r.data),
  withdraw: (id: string, point: Point) =>
    sampleApiClient.post<Term>(`/sample/glossary/mine/${id}/withdraw`, { point }).then(r => r.data),
  remove: (id: string) => sampleApiClient.delete(`/sample/glossary/mine/${id}`),

  // Behind the sharing authorizer.
  read: () => sharingApiClient.get<Term[]>('/shared/glossary').then(r => r.data),
  term: (id: string) => sharingApiClient.get<Term>(`/shared/glossary/${id}`).then(r => r.data),
  permissions: (id: string) =>
    sharingApiClient.get<TermPermissions>(`/shared/glossary/${id}/permissions`).then(r => r.data),
  me: () => sharingApiClient.get<GlossaryMe>('/shared/glossary/me').then(r => r.data),
  desk: () => sharingApiClient.get<DeskEntry[]>('/shared/glossary/desk').then(r => r.data),
  /** The approver of the point before offers the term on at *point*. */
  propose: (id: string, point: Point) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/propose`, { point }).then(r => r.data),
  approve: (id: string, point: Point) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/approve`, { point }).then(r => r.data),
  sendBack: (id: string, point: Point, reason: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/decline`, { point, reason }).then(r => r.data),
  suggest: (id: string, body: TermBody) =>
    sharingApiClient.post<Suggestion>(`/shared/glossary/${id}/suggestions`, body).then(r => r.data),
  acceptChange: (id: string, sid: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/suggestions/${sid}/accept`).then(r => r.data),
  sendBackChange: (id: string, sid: string, reason: string) =>
    sharingApiClient.post<Term>(`/shared/glossary/${id}/suggestions/${sid}/decline`, { reason }).then(r => r.data),
  removeRootTerm: (id: string) => sharingApiClient.delete(`/shared/glossary/${id}`),

  appointments: () => sharingApiClient.get<Appointment[]>('/shared/glossary/appointments').then(r => r.data),
  appoint: (body: { point: Point; tenant_id: string; user_id: string; organization_id: string | null }) =>
    sharingApiClient.post<Appointment>('/shared/glossary/appointments', body).then(r => r.data),
  endAppointment: (a: Appointment) =>
    sharingApiClient.delete(`/shared/glossary/appointments/${a.point}/${a.tenant_id}/${a.user_id}`),
}
