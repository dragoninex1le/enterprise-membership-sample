// PORTH-766 — who approves what comes into each group: pick the group, then pick its
// approver, separately for each kind of item (glossary terms, invoice templates). On
// Porth's /approver-groups routes.
//
// The groups are the ones items are shared into: for a platform admin Everyone and each
// organisation's (PORTH-789), for a tenant admin their whole tenant. Porth asks for the
// step that leads to a group and, for an organisation's, which organisation; the picked
// group says both, so nobody is asked for them here.
//
// The approver is a group somebody created and added people to, in the signed-in admin's
// own tenant: for a platform admin a platform group, whose members can come from any
// tenant (PORTH-787). An implied group never approves, so none is offered.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { approverGroupsApi, type ApprovalStep, type ApproverGroup, type ApproverGroupsView } from '../api/approverGroups'
import { groupsApi } from '../api/groups'
import { errorText } from '../api/shared'
import { groupName } from '../components/Approval'
import type { Group } from '../api/types'
import { usePorthContext } from '../context/PorthContext'

const input = 'border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500'
const primary = 'px-3 py-1.5 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed'

/** One kind of item coming into one group: what an approver is set for. */
interface Way {
  groupId: string
  groupName: string
  step: ApprovalStep
  /** The organisation, where the group is one organisation's. */
  organisation?: string
  approver?: ApproverGroup
}

const kindOf = (s: Pick<ApprovalStep, 'repository_id' | 'object_type'>) => `${s.repository_id}/${s.object_type}`
const sameStep = (a: ApproverGroup, s: ApprovalStep) => kindOf(a) === kindOf(s) && a.tributary === s.tributary

/** A tenant's other groups are one place to Porth: any of them, with the same approver. */
const OTHER_GROUPS = 'tenant-groups'

/** Whether *step* is how items come into *group*. */
function leadsTo(step: ApprovalStep, group: Group): boolean {
  if (step.tributary === 'tenant') return group.kind === 'tenant'
  return group.kind === 'application' && group.step === step.tributary
    && group.kept_by === step.repository_id.split(':')[0]
}

function waysInto(view: ApproverGroupsView, groups: Group[]): Way[] {
  return view.tributaries.flatMap(step => {
    const held = view.approver_groups.filter(a => sameStep(a, step))
    if (step.tributary === OTHER_GROUPS) {
      return [{ groupId: OTHER_GROUPS, groupName: "Your tenant's other groups", step, approver: held[0] }]
    }
    const ways: Way[] = groups.filter(g => leadsTo(step, g)).map(g => ({
      groupId: g.id, groupName: g.name, step, organisation: g.organization_id ?? undefined,
      approver: held.find(a => a.receiving_group === g.id),
    }))
    // An approver set for a group that isn't there (any more) is still shown, to be cleared.
    const rest = held.filter(a => !ways.some(w => w.approver === a)).map(a => ({
      groupId: a.receiving_group || a.scope, groupName: `${groupName(a.receiving_group)} (${a.scope})`, step,
      organisation: step.scope_kind === 'organisation' ? a.scope : undefined, approver: a,
    }))
    return [...ways, ...rest]
  })
}

/** The approver of one kind of item: a select that starts at what is set. */
function PickApprover({ way, options, busy, nameOf, onSet }: {
  way: Way; options: Group[]; busy: boolean
  nameOf: (a: ApproverGroup) => string; onSet: (groupId: string) => void
}) {
  const current = way.approver?.group_id ?? ''
  const [pick, setPick] = useState(current)
  useEffect(() => { setPick(current) }, [current, way.groupId])
  const label = `${way.step.repository_name} approver`

  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); onSet(pick) }}>
      <label className="text-xs text-gray-500">{label}
        <select aria-label={label} value={pick} onChange={e => setPick(e.target.value)} className={`${input} block w-64`}>
          <option value="">Nobody: items wait</option>
          {way.approver && !options.some(g => g.id === current) && <option value={current}>{nameOf(way.approver)}</option>}
          {options.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
      </label>
      <button type="submit" className={primary} disabled={busy || pick === current}>Set</button>
    </form>
  )
}

export default function ApproverGroupsPage() {
  const { currentUser } = usePorthContext()
  const self = currentUser?.porthUser
  const tenantId = self?.tenant_id ?? ''

  const [view, setView] = useState<ApproverGroupsView | null>(null)
  const [groups, setGroups] = useState<Group[]>([])
  const [picked, setPicked] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    if (!self) return
    setError(null)
    try {
      const v = await approverGroupsApi.list()
      setGroups(v.tributaries.length ? await groupsApi.list(tenantId) : [])
      setView(v)
    } catch (e) {
      setError(errorText(e))
    }
  }, [self, tenantId])

  useEffect(() => { void load() }, [load])

  const approvers = useMemo(() => groups.filter(g => g.kind === 'created'), [groups])
  const ways = useMemo(() => (view ? waysInto(view, groups) : []), [view, groups])
  /** The groups items come into, each once, in the order Porth lists them. */
  const receiving = useMemo(() => {
    const found = new Map(ways.map(w => [w.groupId, w.groupName]))
    const at = (id: string) => { const i = groups.findIndex(g => g.id === id); return i < 0 ? groups.length : i }
    return [...found].map(([id, name]) => ({ id, name })).sort((a, b) => at(a.id) - at(b.id))
  }, [ways, groups])
  const kinds = useMemo(() => [...new Map(ways.map(w => [kindOf(w.step), w.step.repository_name]))], [ways])
  const groupId = receiving.length === 1 ? receiving[0].id : picked

  const nameOf = (a: Pick<ApproverGroup, 'group_id'>) =>
    groups.find(g => g.id === a.group_id)?.name ?? groupName(a.group_id)

  async function set(way: Way, approverId: string) {
    setBusy(true)
    setError(null)
    try {
      if (approverId) {
        await approverGroupsApi.set(way.step, { tenant_id: tenantId, group_id: approverId, scope: way.organisation })
      } else {
        await approverGroupsApi.clear(way.step, way.organisation)
      }
      await load()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Approver groups</h1>
        <p className="mt-1 text-sm text-gray-500 max-w-3xl">
          Pick a group, then who approves what is shared into it. An item reaches the group once its approver
          says yes. The approver is a group too: anyone in it can approve, from their own tenant.
        </p>
      </div>
      {error && <div className="rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {view && ways.length === 0 && (
        <p className="text-sm text-gray-500">There is no group whose approver you may set.</p>
      )}

      {ways.length > 0 && (
        <section className="rounded-lg border border-gray-200 bg-white p-4 space-y-4">
          <label className="block text-xs text-gray-500">Group
            <select aria-label="Group" value={groupId} onChange={e => setPicked(e.target.value)} className={`${input} block w-64`}>
              {receiving.length !== 1 && <option value="">Choose a group…</option>}
              {receiving.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </label>
          {ways.filter(w => w.groupId === groupId).map(w => (
            <PickApprover key={`${w.groupId}/${kindOf(w.step)}`} way={w} options={approvers} busy={busy}
              nameOf={nameOf} onSet={id => void set(w, id)} />
          ))}
          {approvers.length === 0 && (
            <p className="text-xs text-amber-700">There is no group to approve yet. Create one under Groups and add people to it.</p>
          )}
        </section>
      )}

      {ways.length > 0 && (
        <table className="w-full text-sm border border-gray-200 rounded-lg overflow-hidden">
          <thead className="bg-gray-50 text-left text-xs text-gray-500 uppercase tracking-wide">
            <tr>
              <th className="px-4 py-3">Group</th>
              {kinds.map(([kind, name]) => <th key={kind} className="px-4 py-3">{name} approver</th>)}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 bg-white">
            {receiving.map(g => (
              <tr key={g.id} onClick={() => setPicked(g.id)}
                className={`cursor-pointer hover:bg-indigo-50 transition-colors ${groupId === g.id ? 'bg-indigo-50' : ''}`}>
                <td className="px-4 py-3 font-medium text-gray-900">{g.name}</td>
                {kinds.map(([kind]) => {
                  const way = ways.find(w => w.groupId === g.id && kindOf(w.step) === kind)
                  return (
                    <td key={kind} className="px-4 py-3">
                      {!way ? <span className="text-gray-400">not yours to set</span>
                        : way.approver ? <span className="text-gray-700">{nameOf(way.approver)}</span>
                          : <span className="text-amber-700">nobody: items wait</span>}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {view && view.roots.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-lg font-medium text-gray-900">Shared roots</h2>
          <p className="text-xs text-gray-500">
            The group that owns an item once it is approved for everyone and moves into the shared root.
          </p>
          <ul className="text-sm">
            {view.roots.map(r => (
              <li key={r.repository_id} className="py-1">
                {r.repository_name}: {r.owner ? nameOf(r.owner) : 'no owner group set'}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
