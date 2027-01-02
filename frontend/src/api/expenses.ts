import { sharingApiClient } from './shared'
import type { Desk, Place, Status, Where } from './glossary'

// Expenses (Porth repositories, PORTH-722), all on the sharing API. Each belongs to the person
// who made it and nobody else sees it, until they share it with a group: one their admin made for
// expenses, or one another tenant opened. They need not be in it. It waits there for that
// group's approver group, and can't be changed while it does.

export type Currency = 'USD' | 'EUR' | 'GBP'
export type Category = 'travel' | 'meals' | 'accommodation' | 'supplies' | 'other'

export interface ExpenseBody {
  title: string
  /** In the currency's hundredths. */
  amount: number
  currency: Currency
  /** A day, as 2026-12-31. */
  spent_on: string
  category: Category
  notes: string
}

/** An edit held for approval. */
export interface ExpenseEdit extends ExpenseBody {
  id: string
  by_user: string
  by_tenant: string
  by_name?: string
  at: string
  mine?: boolean
}

export interface Expense extends ExpenseBody {
  object_id: string
  owner_tenant_id: string
  owner_group: string
  created_by: string
  created_by_name?: string
  proposed_at?: string
  status: Status
  /** False on a colleague's, whose own group an admin added the reader to. Only on the
   * owner's side, as are the edits waiting for approval and those sent back. */
  yours?: boolean
  held?: ExpenseEdit[]
  returned?: (ExpenseEdit & { reason?: string })[]
}

export interface ExpenseDeskEntry {
  kind: 'proposal' | 'change'
  step: Where
  /** The group it was shared with. */
  scope: string
  /** The caller's approver group that decides it. */
  group: string
  expense: Expense
  suggestion?: ExpenseEdit
}

export interface ExpensesMe { tenant_id: string; user_id: string; may_write: boolean; desks: Desk[] }

const at = '/shared/expenses'
const post = <T = Expense>(path: string, body: unknown = {}) => sharingApiClient.post<T>(`${at}${path}`, body).then(r => r.data)

export const expensesApi = {
  me: () => sharingApiClient.get<ExpensesMe>(`${at}/me`).then(r => r.data),
  mine: () => sharingApiClient.get<Expense[]>(`${at}/mine`).then(r => r.data),
  create: (body: ExpenseBody) => post('', body),
  /** Live until a group has it; `edit_held` once one does. */
  edit: (id: string, body: ExpenseBody) =>
    sharingApiClient.put<Expense & { edit_held: boolean }>(`${at}/${id}`, body).then(r => r.data),
  share: (id: string, to: Place) => post(`/${id}/share`, to),
  /** Withdraw one still waiting for a group, or take it back from one. */
  unshare: (id: string, from: Place) => post(`/${id}/unshare`, from),
  remove: (id: string) => sharingApiClient.delete(`${at}/${id}`),

  /** What reached the caller's groups. */
  shared: () => sharingApiClient.get<Expense[]>(at).then(r => r.data),

  // Approver groups.
  desk: () => sharingApiClient.get<ExpenseDeskEntry[]>(`${at}/desk`).then(r => r.data),
  approve: (id: string, to: Place, seen?: string) => post(`/${id}/approve`, { ...to, seen }),
  decline: (id: string, to: Place, reason: string) => post(`/${id}/decline`, { ...to, reason }),
  takeOut: (id: string, from: Place, reason: string) => post(`/${id}/take-out`, { ...from, reason }),
  accept: (id: string, edit: string) => post(`/${id}/suggestions/${edit}/accept`),
  reject: (id: string, edit: string, reason: string) => post(`/${id}/suggestions/${edit}/reject`, { reason }),
}
