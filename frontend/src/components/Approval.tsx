// What the glossary and the invoice templates share on screen about approver groups
// (PORTH-779, PORTH-790).
import { useState } from 'react'
import { tenantGroupLabel } from '../lib/tenantGroups'

export const btn = 'rounded-md px-2.5 py-1 text-xs font-medium ring-1 ring-inset ring-gray-300 hover:bg-gray-50 disabled:opacity-40'

/** A group id as people read it. */
export function groupName(id: string | null | undefined): string {
  if (!id) return '—'
  if (id.startsWith('root:')) return "the shared glossary's owner group"
  const kept = tenantGroupLabel(id)
  if (kept) return kept
  // An approver group's id has its kind before its own part: {tenant}:approver:{id}.
  const [tenant, local] = id.replace(':approver:', ':').split(':')
  return local === 'tenant' ? `the whole of ${tenant}` : `${local} (${tenant})`
}

/** Hand an item to another of your groups that may own one of its kind. */
export function HandOver({ owner, groups, onHandOver }: {
  owner: string; groups: string[]; onHandOver: (groupId: string) => void
}) {
  const [to, setTo] = useState('')
  const others = groups.filter(g => g !== owner)
  if (others.length === 0) return null
  return (
    <form className="mt-3 flex items-center gap-2 text-xs" onSubmit={e => { e.preventDefault(); onHandOver(to); setTo('') }}>
      <span className="text-gray-500">Change owner group</span>
      <select aria-label="Owner group" value={to} onChange={e => setTo(e.target.value)} className="rounded-md border-gray-300 text-xs">
        <option value="">Choose a group…</option>
        {others.map(g => <option key={g} value={g}>{groupName(g)}</option>)}
      </select>
      <button type="submit" className={btn} disabled={!to}>Hand over</button>
    </form>
  )
}

/** A yes, or a no with a reason the owner group (or whoever suggested it) reads. */
export function Decide({ yes, no, onYes, onNo }: {
  yes: string; no: string; onYes: () => void; onNo: (reason: string) => void
}) {
  const [reason, setReason] = useState('')
  const [asking, setAsking] = useState(false)
  return asking ? (
    <div className="mt-2 space-y-1">
      <textarea rows={2} placeholder="Why (they read this)" value={reason} onChange={e => setReason(e.target.value)} className="w-full rounded-md border-gray-300 text-xs" />
      <div className="flex gap-2">
        <button className={btn} disabled={!reason.trim()} onClick={() => onNo(reason.trim())}>{no}</button>
        <button className={btn} onClick={() => setAsking(false)}>Cancel</button>
      </div>
    </div>
  ) : (
    <div className="mt-2 flex gap-2">
      {yes && <button className={btn} onClick={onYes}>{yes}</button>}
      <button className={btn} onClick={() => setAsking(true)}>{no}…</button>
    </div>
  )
}
