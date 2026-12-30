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
