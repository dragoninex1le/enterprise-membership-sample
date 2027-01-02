import { useEffect, useState } from 'react'
import { errorText, sharingAvailable } from '../api/shared'
import { inGroup, takenOutOf } from '../api/glossary'
import {
  expensesApi, type Category, type Currency, type Expense, type ExpenseBody, type ExpenseDeskEntry, type ExpensesMe,
} from '../api/expenses'
import type { ShareableGroup } from '../api/types'
import {
  btn, Decide, groupName, InGroups, isWaiting, nameOfPlace, placeName, placeOf, reach, useGroupsToShareInto, WHILE_WAITING,
} from '../components/Approval'
import { usePorthContext } from '../context/PorthContext'
import { EXPENSES } from '../lib/tenantGroups'

// Expenses (Porth repositories, PORTH-722): the example of an item that belongs to one person.
// Only its maker sees one until they share it with a group, which they need not be in: one their
// admin made for expenses, or one another tenant opened. It waits for that group's approver
// group, and can't be changed while it does. Approved, the people in the group read it, and
// later edits wait for the same approver group.

const CURRENCIES: Currency[] = ['USD', 'EUR', 'GBP']
const CATEGORIES: Category[] = ['travel', 'meals', 'accommodation', 'supplies', 'other']
const field = 'rounded-md border border-gray-300 px-2 py-1.5 text-sm'

/** What the form holds: the amount as typed. */
type Form = Omit<ExpenseBody, 'amount'> & { amount: string }
const empty = (): Form => {
  const now = new Date()
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
  return { title: '', amount: '', currency: 'USD', spent_on: today, category: 'other', notes: '' }
}

/** An amount as typed, in hundredths; null where it is not one. */
export function hundredths(typed: string): number | null {
  const m = typed.trim().match(/^(\d{1,8})(?:\.(\d{1,2}))?$/)
  const found = m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0')) : 0
  return found > 0 ? found : null
}

const money = (e: Pick<ExpenseBody, 'amount' | 'currency'>) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: e.currency }).format(e.amount / 100)
const day = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString()
const maker = (e: Expense) => e.created_by_name || e.created_by

/** Where an expense stands, in words. */
function standing(e: Expense, nameOf: (id: string) => string): string {
  const { read, waiting } = reach(e.status, nameOf)
  const now = read.length ? `Read by ${read.join(', ')}` : `Private to ${e.yours === false ? maker(e) : 'you'}`
  return waiting.length ? `${now}; waiting for approval for ${waiting.join(', ')}` : now
}

const SHOWN: [string, (e: ExpenseBody) => string][] = [
  ['What', e => e.title], ['Amount', money], ['Date', e => day(e.spent_on)], ['Category', e => e.category], ['Notes', e => e.notes],
]

/** An expense in full; for a held edit, what would change. */
function Details({ now, after }: { now: ExpenseBody; after?: ExpenseBody }) {
  return (
    <dl className="mt-1 grid grid-cols-[5rem_1fr] gap-x-3 gap-y-0.5 text-xs text-gray-700">
      {SHOWN.filter(([, show]) => (after ? show(after) !== show(now) : show(now))).map(([label, show]) => (
        <div key={label} className="contents">
          <dt className="text-gray-500">{label}</dt>
          <dd className="whitespace-pre-wrap">
            {after ? <><span className="text-gray-400 line-through">{show(now) || '(empty)'}</span>{' '}
              <span className="text-indigo-800">{show(after) || '(empty)'}</span></> : show(now)}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** Share one with a group it is not with yet, in this tenant or another. */
function ShareWith({ expense, groups, nameOf, onShare }: {
  expense: Expense; groups: ShareableGroup[]; nameOf: (id: string) => string; onShare: (groupId: string) => void
}) {
  const [to, setTo] = useState('')
  const left = groups.filter(g => !expense.status.groups.some(x => x.group_id === g.id))
  if (left.length === 0) return null
  return (
    <form className="flex items-center justify-end gap-2" onSubmit={e => { e.preventDefault(); onShare(to); setTo('') }}>
      <select aria-label={`Share ${expense.title} with`} value={to} onChange={e => setTo(e.target.value)}
        className="max-w-[16rem] rounded-md border border-gray-300 px-2 py-1 text-xs">
        <option value="">Share with a group…</option>
        {left.map(g => <option key={g.id} value={g.id}>{nameOf(g.id)}</option>)}
      </select>
      <button type="submit" className={btn} disabled={!to}>Share</button>
    </form>
  )
}

export default function ExpensesPage() {
  const { currentUser } = usePorthContext()
  const sharing = sharingAvailable()

  const [me, setMe] = useState<ExpensesMe | null>(null)
  const [mine, setMine] = useState<Expense[]>([])
  const [shared, setShared] = useState<Expense[]>([])
  const [desk, setDesk] = useState<ExpenseDeskEntry[]>([])
  const [form, setForm] = useState(empty)
  const [editing, setEditing] = useState<string | null>(null)
  const [viewing, setViewing] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const fail = (err: unknown) => setError(errorText(err))
  const { groups, nameOf } = useGroupsToShareInto(EXPENSES.id, !!currentUser, fail)

  function load() {
    setError(null)
    if (!sharing) return
    expensesApi.mine().then(setMine).catch(fail)
    expensesApi.shared().then(setShared).catch(fail)
    expensesApi.me().then(m => {
      setMe(m)
      if (m.desks.length) expensesApi.desk().then(setDesk).catch(fail)
      else setDesk([])
    }).catch(fail)
  }
  useEffect(() => { if (currentUser) load() }, [currentUser])

  function act(p: Promise<unknown>) {
    setNotice(null)
    p.then(load).catch(fail)
  }

  function startEdit(e: Expense) {
    setEditing(e.object_id)
    setForm({ title: e.title, amount: (e.amount / 100).toFixed(2), currency: e.currency, spent_on: e.spent_on, category: e.category, notes: e.notes })
  }

  function stopEdit() {
    setEditing(null)
    setForm(empty())
  }

  function save(ev: React.FormEvent) {
    ev.preventDefault()
    setNotice(null)
    const amount = hundredths(form.amount)
    if (amount === null) { setError('The amount is a number above zero, such as 42.50.'); return }
    const body = { ...form, amount }
    const saving = editing
      ? expensesApi.edit(editing, body).then(r => {
        if (r.edit_held) setNotice('Your edit waits for the approver group. Everybody keeps the approved version until it is accepted.')
      })
      : expensesApi.create(body)
    saving.then(() => { stopEdit(); load() }).catch(fail)
  }

  function deskEntry(e: ExpenseDeskEntry) {
    const x = e.expense
    const edit = e.suggestion
    const to = placeOf(e.step, e.scope)
    return (
      <li key={`${e.kind}-${x.object_id}-${edit?.id ?? e.scope}`} className="py-3">
        <p>
          <span className="font-medium">{x.title}</span>{' '}
          <span className="text-xs text-gray-500">
            {edit ? `changed by ${edit.by_name || edit.by_user} (${edit.by_tenant}) · read by ` : `from ${maker(x)} (${x.owner_tenant_id}) · for `}
            {placeName(e.step, e.scope, nameOf)}
          </span>
        </p>
        <Details now={x} after={edit} />
        <Decide yes={edit ? 'Accept' : 'Approve'} no="Send back"
          onYes={() => act(edit ? expensesApi.accept(x.object_id, edit.id) : expensesApi.approve(x.object_id, to, x.proposed_at))}
          onNo={reason => act(edit ? expensesApi.reject(x.object_id, edit.id, reason) : expensesApi.decline(x.object_id, to, reason))} />
      </li>
    )
  }

  function mineRow(e: Expense) {
    const waits = isWaiting(e.status)
    const { sent_back: back, taken_out: out } = e.status
    return (
      <tr key={e.object_id}>
        <td className="py-2 pr-3">
          <p className="font-medium text-gray-900">{e.title}</p>
          <p className="text-xs text-gray-500">{day(e.spent_on)} · {e.category}{e.yours === false && ` · ${maker(e)}'s`}</p>
          {e.notes && <p className="whitespace-pre-wrap text-xs text-gray-500">{e.notes}</p>}
        </td>
        <td className="whitespace-nowrap py-2 pr-3">{money(e)}</td>
        <td className="space-y-1 py-2 pr-3">
          <p>{standing(e, nameOf)}</p>
          {back && <p className="text-xs text-amber-800">Sent back from {placeName(back.step, back.to_group, nameOf)}: “{back.reason}”</p>}
          {out && <p className="text-xs text-amber-800">Taken out of {placeName(out.step, out.to_group, nameOf)}: “{out.reason}”</p>}
          {(e.held?.length ?? 0) > 0 && <p className="text-xs text-gray-500">{e.held!.length === 1 ? 'One edit is' : `${e.held!.length} edits are`} waiting for approval</p>}
          {e.returned?.slice(-1).map(r => <p key={r.id} className="text-xs text-amber-800">The last edit was sent back: “{r.reason}”</p>)}
        </td>
        <td className="space-y-1 py-2">
          <div className="flex flex-wrap justify-end gap-1">
            <button className={btn} disabled={waits} title={waits ? WHILE_WAITING : undefined} onClick={() => startEdit(e)}>
              {e.status.edits_decided_at ? 'Edit (held for approval)' : 'Edit'}</button>
            <button className={btn} disabled={e.status.groups.length > 0}
              title={e.status.groups.length ? 'Take it back from every group first' : undefined}
              onClick={() => act(expensesApi.remove(e.object_id))}>Delete</button>
          </div>
          <ShareWith expense={e} groups={groups} nameOf={nameOf} onShare={g => act(expensesApi.share(e.object_id, inGroup(g)))} />
          <div className="flex justify-end">
            <InGroups status={e.status} nameOf={nameOf} onStop={from => act(expensesApi.unshare(e.object_id, from))} />
          </div>
        </td>
      </tr>
    )
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Expenses</h1>
        <p className="mt-1 max-w-3xl text-sm text-gray-500">
          An expense is yours alone until you share it with a group. It waits for the people who approve for that
          group, and nobody can change it while it waits. Once they say yes, the people in the group can read it.
        </p>
      </div>

      {error && <div className="rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {notice && <div className="rounded-md bg-indigo-50 p-3 text-sm text-indigo-800">{notice}</div>}
      {!sharing && <p className="text-sm text-gray-400">Expenses need the tenant API hosts; this environment has none.</p>}

      {me && me.desks.length > 0 && (
        <section className="rounded-lg border border-amber-200 bg-amber-50 p-4">
          <h2 className="font-medium">For your approver groups to decide</h2>
          <p className="text-xs text-gray-600">
            You approve {me.desks.map(d => `${placeName(d.tributary, d.scope, nameOf)}, as ${groupName(d.group)}`).join('; ')}.
            Your own are left to somebody else.
          </p>
          <ul className="mt-2 divide-y divide-amber-100 text-sm">
            {desk.map(deskEntry)}
            {desk.length === 0 && <li className="py-2 text-gray-500">Nothing is waiting for you.</li>}
          </ul>
        </section>
      )}

      {(me?.may_write || editing) && (
        <form onSubmit={save} aria-label={editing ? 'Edit expense' : 'New expense'} className="space-y-3 rounded-lg border border-gray-200 bg-white p-4">
          <h2 className="font-medium">{editing ? 'Edit expense' : 'New expense'}</h2>
          <div className="flex flex-wrap gap-3">
            <input required maxLength={120} placeholder="What it was for" aria-label="What it was for" value={form.title}
              onChange={e => setForm({ ...form, title: e.target.value })} className={`${field} min-w-[14rem] flex-1`} />
            <input required inputMode="decimal" placeholder="0.00" aria-label="Amount" value={form.amount}
              onChange={e => setForm({ ...form, amount: e.target.value })} className={`${field} w-28`} />
            <select aria-label="Currency" value={form.currency} onChange={e => setForm({ ...form, currency: e.target.value as Currency })} className={field}>
              {CURRENCIES.map(c => <option key={c}>{c}</option>)}
            </select>
            <input required type="date" aria-label="Date" value={form.spent_on} onChange={e => setForm({ ...form, spent_on: e.target.value })} className={field} />
            <select aria-label="Category" value={form.category} onChange={e => setForm({ ...form, category: e.target.value as Category })} className={field}>
              {CATEGORIES.map(c => <option key={c}>{c}</option>)}
            </select>
          </div>
          <textarea rows={2} maxLength={2000} placeholder="Notes" aria-label="Notes" value={form.notes}
            onChange={e => setForm({ ...form, notes: e.target.value })} className={`${field} w-full`} />
          <div className="flex justify-end gap-2">
            {editing && <button type="button" className={btn} onClick={stopEdit}>Cancel</button>}
            <button type="submit" className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white">{editing ? 'Save' : 'Add expense'}</button>
          </div>
        </form>
      )}
      {me && !me.may_write && (
        <p className="text-sm text-gray-500">Your role can't create expenses. An administrator can add “Create expenses” to it.</p>
      )}

      <section>
        <h2 className="text-lg font-medium text-gray-900">Yours</h2>
        <table className="mt-2 min-w-full divide-y divide-gray-200 text-sm">
          <thead><tr className="text-left text-gray-500"><th className="py-2">Expense</th><th>Amount</th><th>Who sees it</th><th /></tr></thead>
          <tbody className="divide-y divide-gray-100">
            {mine.map(mineRow)}
            {mine.length === 0 && <tr><td colSpan={4} className="py-4 text-gray-400">No expenses yet.</td></tr>}
          </tbody>
        </table>
        {me && groups.length === 0 && mine.length > 0 && (
          <p className="mt-2 text-xs text-gray-500">There is no group to share them with yet. An administrator makes one under Groups, for Expenses.</p>
        )}
      </section>

      <section>
        <h2 className="text-lg font-medium text-gray-900">Shared with your groups</h2>
        <ul className="mt-2 divide-y divide-gray-100 text-sm">
          {shared.map(e => (
            <li key={e.object_id} className="py-2">
              <div className="flex items-start justify-between gap-4">
                <span>
                  <span className="font-medium text-gray-900">{e.title}</span> {money(e)}{' '}
                  <span className="text-xs text-gray-400">from {maker(e)} ({e.owner_tenant_id}) · {day(e.spent_on)}</span>
                </span>
                <span className="flex flex-wrap justify-end gap-1">
                  <button className={btn} onClick={() => setViewing(viewing === e.object_id ? null : e.object_id)}>{viewing === e.object_id ? 'Close' : 'View'}</button>
                  {takenOutOf(e, me?.desks ?? []).map(p => (
                    <Decide key={nameOfPlace(p, nameOf)} yes="" no={`Take out of ${nameOfPlace(p, nameOf)}`} onYes={() => undefined}
                      onNo={reason => act(expensesApi.takeOut(e.object_id, p, reason))} />
                  ))}
                </span>
              </div>
              {viewing === e.object_id && <Details now={e} />}
            </li>
          ))}
          {shared.length === 0 && <li className="py-4 text-gray-400">Nothing is shared with your groups.</li>}
        </ul>
      </section>
    </div>
  )
}
