// What the glossary, the invoice templates and expenses share on screen about approver groups
// (PORTH-779, PORTH-790, PORTH-722).
import { useEffect, useState } from 'react'
import { DESK_LABEL, inGroup, IN_GROUPS, STEP_LABEL, STEPS, type DeskStep, type Place, type Proposable, type Status } from '../api/glossary'
import { groupsApi } from '../api/groups'
import type { ShareableGroup } from '../api/types'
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

/** A group as somebody sharing with it sees it, and its tenant where that is another one. */
const shownAs = (g: { name: string; tenant_name?: string }) => (g.tenant_name ? `${g.name} (${g.tenant_name})` : g.name)

/** The groups an admin of this tenant made to share one feature's items into, those other
 * tenants opened where it takes them, and what to call a group. One with no feature chosen is not among them: nobody can be set to approve for it. */
export function useGroupsToShareInto(feature: string, ready: boolean, onError: (e: unknown) => void) {
  const [groups, setGroups] = useState<ShareableGroup[]>([])
  useEffect(() => {
    if (ready) groupsApi.shareable(feature).then(gs => setGroups(gs.filter(g => g.repository_id === feature))).catch(onError)
  }, [feature, ready])
  return {
    groups,
    nameOf: (id: string) => { const g = groups.find(x => x.id === id); return g ? shownAs(g) : groupName(id) },
  }
}

/** Whether an approver group has yet to decide on an item somewhere. Until then it can't change. */
export const isWaiting = (s: Status): boolean => s.waiting.length > 0 || s.groups.some(g => g.waiting)
export const WHILE_WAITING = "It can't be changed while it waits for approval. Withdraw it first."

type NameOf = (groupId: string) => string

/** What an item is shared through, in words: a step, or the group it names. */
export const placeName = (step: DeskStep, group: string | null | undefined, nameOf: NameOf): string =>
  step === IN_GROUPS && group ? nameOf(group) : DESK_LABEL[step]
export const nameOfPlace = (p: Place, nameOf: NameOf): string =>
  placeName(p.group, 'to_group' in p ? p.to_group : null, nameOf)

/** A desk entry's or a desk's place: its scope is the group, where it is one's. */
export const placeOf = (step: DeskStep, scope: string): Place =>
  step === IN_GROUPS ? inGroup(scope) : { group: step } as Place

/** A group an item is in or waits for. One of another tenant's carries its name on the item, which
 * is what there is once that tenant has closed it. */
export const placeOfGroup = (g: Status['groups'][number], nameOf: NameOf): string =>
  (g.name ? shownAs({ name: g.name, tenant_name: g.tenant_name }) : nameOf(g.group_id))

/** Who reads an item beside its owner group, and who may once an approver says so. */
export function reach(s: Status, nameOf: NameOf): { read: string[]; waiting: string[] } {
  const named = (waiting: boolean) => s.groups.filter(g => g.waiting === waiting).map(g => placeOfGroup(g, nameOf))
  return {
    read: [...(s.widest ? [STEP_LABEL[s.widest]] : []), ...named(false)],
    waiting: [...s.waiting.map(w => STEP_LABEL[w]), ...named(true)],
  }
}

/** A button for every place an item is not in and does not wait for: the whole tenant, the
 * whole organisation, everyone, and each group an admin of its tenant made to share into.
 * Disabled where the reader is not in that group. */
export function ProposeTo({ item, groups, onPropose }: {
  item: Proposable; groups: ShareableGroup[]; onPropose: (to: Place) => void
}) {
  const s = item.status
  const places: { key: string; name: string; to: Place }[] = [
    ...STEPS.filter(p => !s.shared.includes(p) && !s.waiting.includes(p) && (p !== 'organisation' || item.owner_organization_id))
      .map(p => ({ key: p, name: STEP_LABEL[p], to: { group: p } })),
    ...groups.filter(g => g.id.startsWith(`${item.owner_tenant_id}:`) && g.id !== item.owner_group && !s.groups.some(x => x.group_id === g.id))
      .map(g => ({ key: g.id, name: g.name, to: inGroup(g.id) })),
  ]
  return <>{places.map(({ key, name, to }) => {
    const member = item.propose_to?.includes(key) ?? false
    return <button key={key} className={btn} disabled={!member} title={member ? undefined : 'You are not in this group'}
      onClick={() => onPropose(to)}>Propose to {name}</button>
  })}</>
}

/** Out of each step an item waits at, or is shared through. */
export function OutOfSteps({ status, onStop }: { status: Status; onStop: (from: Place) => void }) {
  return <>
    {status.waiting.map(w => <button key={w} className={btn} onClick={() => onStop({ group: w })}>Withdraw from {STEP_LABEL[w]}</button>)}
    {status.shared.map(w => <button key={w} className={btn} onClick={() => onStop({ group: w })}>Stop sharing with {STEP_LABEL[w]}</button>)}
  </>
}

/** The groups an item is in or waits for, each to be stopped. */
export function InGroups({ status, nameOf, onStop }: {
  status: Status; nameOf: NameOf; onStop: (from: Place) => void
}) {
  if (status.groups.length === 0) return null
  return (
    <div className="mt-3 space-y-1 text-xs">
      {status.groups.map(g => (
        <p key={g.group_id} className="flex items-center gap-2">
          <span className="text-gray-700">{placeOfGroup(g, nameOf)}{g.waiting ? ': waiting for its approver' : ' has it'}</span>
          <button className={btn} onClick={() => onStop(inGroup(g.group_id))}>
            {g.waiting ? 'Withdraw from' : 'Stop sharing with'} {placeOfGroup(g, nameOf)}</button>
        </p>
      ))}
    </div>
  )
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
      <select aria-label="Owner group" value={to} onChange={e => setTo(e.target.value)} className="rounded-md border border-gray-300 px-2 py-1 text-xs">
        <option value="">Choose a group…</option>
        {others.map(g => <option key={g} value={g}>{groupName(g)}</option>)}
      </select>
      <button type="submit" className={btn} disabled={!to}>Hand over</button>
    </form>
  )
}

/** Show what is there once *p* is done, and also when it was refused: somebody else may have
 * decided first, and a page left as it was would only be refused again. */
export function thenReload(p: Promise<unknown>, load: () => void, fail: (e: unknown) => void, after?: () => void) {
  p.then(() => { after?.(); load() }, e => { load(); fail(e) })
}

/** A yes, or a no with a reason the owner group (or whoever suggested it) reads. *waits*: the
 * yes has to wait until somebody else has decided. */
export function Decide({ yes, no, waits, onYes, onNo }: {
  yes: string; no: string; waits?: boolean; onYes: () => void; onNo: (reason: string) => void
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
      {yes && <button className={btn} disabled={waits} onClick={onYes}>{yes}</button>}
      <button className={btn} onClick={() => setAsking(true)}>{no}…</button>
      {waits && <span className="self-center text-xs text-gray-500">It is also waiting for another group, so this can't be accepted until they decide.</span>}
    </div>
  )
}
