// PORTH-766 — who approves each step of the glossary (and any other shared
// repository), on Porth's /approver-groups routes. Replaces the old per-person
// "glossary approvers" page: an approver group is a tenant plus one of its groups,
// and its members approve from their own tenant.
//
// A tenant admin sets the tenant step for their own tenant, from its own groups.
// A platform admin sets the organisation step (per organisation, a group in one of
// its tenants) and the everyone step (a group in any tenant). Porth lists only the
// steps the signed-in person may set.
import { useCallback, useEffect, useState } from 'react'
import { approverGroupsApi, type ApprovalStep, type ApproverGroup, type ApproverGroupsView } from '../api/approverGroups'
import { groupsApi } from '../api/groups'
import { organizationsApi } from '../api/organizations'
import { tenantsApi } from '../api/tenants'
import { errorText } from '../api/shared'
import type { Group, Organization, Tenant } from '../api/types'
import { usePorthContext } from '../context/PorthContext'

const input = 'border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500'
const primary = 'px-3 py-1.5 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed'
const secondary = 'px-3 py-1.5 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50'

const STEP_TITLE: Record<string, string> = {
  tenant: 'Whole tenant',
  'tenant-groups': 'Tenant groups',
  organisation: 'Whole organisation',
  everyone: 'Everyone',
}

const STEP_MEANS: Record<string, string> = {
  tenant: 'Decides when an item becomes readable by everyone in your tenant.',
  'tenant-groups': 'Decides when an item is shared with another group of your tenant.',
  organisation: 'Decides, for one organisation, when an item becomes readable by every tenant in it. '
    + 'Set one per organisation, from a group in one of its tenants.',
  everyone: 'Decides when an item becomes readable by every tenant. One group, in any tenant.',
}

const key = (s: { repository_id: string; object_type: string; tributary: string }) =>
  `${s.repository_id}/${s.object_type}/${s.tributary}`

/** Choose a tenant (through its organisation) and one of its groups, for a platform admin. */
function OperatorPicker({ step, orgs, onSet, busy }: {
  step: ApprovalStep; orgs: Organization[]; busy: boolean
  onSet: (body: { tenant_id: string; group_id: string; scope?: string }) => void
}) {
  const [org, setOrg] = useState('')
  const [tenants, setTenants] = useState<Tenant[]>([])
  const [tenant, setTenant] = useState('')
  const [group, setGroup] = useState('')

  useEffect(() => {
    setTenants([]); setTenant(''); setGroup('')
    if (org) tenantsApi.listByOrg(org).then(setTenants).catch(() => setTenants([]))
  }, [org])
  useEffect(() => { setGroup('') }, [tenant])

  return (
    <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={e => {
      e.preventDefault()
      onSet({ tenant_id: tenant, group_id: group.trim(), scope: step.scope_kind === 'organisation' ? org : undefined })
    }}>
      <label className="text-xs text-gray-500">Organisation
        <select aria-label="Organisation" value={org} onChange={e => setOrg(e.target.value)} className={`${input} block`}>
          <option value="">Choose…</option>
          {orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
      </label>
      <label className="text-xs text-gray-500">Tenant
        <select aria-label="Tenant" value={tenant} disabled={!org} onChange={e => setTenant(e.target.value)} className={`${input} block`}>
          <option value="">Choose…</option>
          {tenants.map(t => <option key={t.tenant_id} value={t.tenant_id}>{t.display_name || t.tenant_id}</option>)}
        </select>
      </label>
      <label className="text-xs text-gray-500">Group
        <input aria-label="Group" value={group} disabled={!tenant} onChange={e => setGroup(e.target.value)}
          className={`${input} block w-64 font-mono`} title="The id of a group the tenant's admin created (the whole-tenant group never approves)" />
      </label>
      <button type="submit" className={primary} disabled={busy || !tenant || !group.trim()}>Set</button>
    </form>
  )
}

export default function ApproverGroupsPage() {
  const { currentUser } = usePorthContext()
  const self = currentUser?.porthUser
  const tenantId = self?.tenant_id ?? ''

  const [view, setView] = useState<ApproverGroupsView | null>(null)
  const [ownGroups, setOwnGroups] = useState<Group[]>([])
  const [orgs, setOrgs] = useState<Organization[]>([])
  const [picks, setPicks] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    if (!self) return
    setError(null)
    try {
      const v = await approverGroupsApi.list()
      setView(v)
      if (v.tributaries.some(t => t.scope_kind === 'tenant')) {
        // Only a group the tenant's administrator created approves (PORTH-785): the
        // whole-tenant group is implied, never an approver group.
        setOwnGroups((await groupsApi.list(tenantId)).filter(g => g.kind === 'created'))
      }
      if (v.tributaries.some(t => t.scope_kind !== 'tenant')) setOrgs(await organizationsApi.list())
    } catch (e) {
      setError(errorText(e))
    }
  }, [self, tenantId])

  useEffect(() => { void load() }, [load])

  async function act(fn: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try { await fn(); await load() } catch (e) { setError(errorText(e)) } finally { setBusy(false) }
  }

  const groupLabel = (a: ApproverGroup) => {
    const own = a.tenant_id === tenantId ? ownGroups.find(g => g.id === a.group_id) : undefined
    return own ? own.name : `${a.group_id} (${a.tenant_id})`
  }
  const orgName = (id: string) => orgs.find(o => o.id === id)?.name ?? id
  const setFor = (s: ApprovalStep) => (view?.approver_groups ?? []).filter(a => key(a) === key(s))

  const byRepo = new Map<string, ApprovalStep[]>()
  for (const t of view?.tributaries ?? []) {
    byRepo.set(t.repository_name, [...(byRepo.get(t.repository_name) ?? []), t])
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Approver groups</h1>
        <p className="mt-1 text-sm text-gray-500">
          Who approves each step of a shared repository. Pick a group, not a person: everyone in it
          approves, from their own tenant. Manage who is in a group under Groups.
        </p>
      </div>
      {error && <div className="rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {view && view.tributaries.length === 0 && (
        <p className="text-sm text-gray-500">There is no step you may set an approver group for.</p>
      )}

      {[...byRepo.entries()].map(([repo, steps]) => (
        <section key={repo} className="space-y-3">
          <h2 className="text-lg font-medium text-gray-900">{repo}</h2>
          {steps.map(step => {
            const current = setFor(step)
            const pick = picks[key(step)] ?? ''
            return (
              <div key={key(step)} className="rounded-lg border border-gray-200 bg-white p-4">
                <div className="flex items-baseline justify-between">
                  <h3 className="font-medium">{STEP_TITLE[step.tributary] ?? step.tributary}
                    <span className="ml-2 text-xs font-normal text-gray-400">{step.object_type}{step.after ? ` · after ${STEP_TITLE[step.after] ?? step.after}` : ''}</span>
                  </h3>
                  <span className="font-mono text-xs text-gray-400" title="The Porth permission needed to set it">{step.approver_permission}</span>
                </div>
                <p className="text-xs text-gray-500">{STEP_MEANS[step.tributary] ?? ''}</p>

                <ul className="mt-2 text-sm">
                  {current.map(a => (
                    <li key={a.scope} className="flex items-center justify-between py-1">
                      <span>
                        {step.scope_kind === 'organisation' && <span className="mr-2 text-gray-500">{orgName(a.scope)}:</span>}
                        {groupLabel(a)}
                        <span className="ml-2 text-xs text-gray-400">set by {a.set_by}</span>
                      </span>
                      <button className={secondary} disabled={busy} onClick={() => act(() => approverGroupsApi.clear(step, a.scope))}>Clear</button>
                    </li>
                  ))}
                  {current.length === 0 && <li className="text-gray-500">Not set: items wait at this step until it is.</li>}
                </ul>

                {step.scope_kind === 'tenant' ? (
                  <form className="mt-3 flex gap-2" onSubmit={e => {
                    e.preventDefault()
                    void act(() => approverGroupsApi.set(step, { group_id: pick }).then(() => setPicks(p => ({ ...p, [key(step)]: '' }))))
                  }}>
                    <select aria-label="Group" value={pick} onChange={e => setPicks(p => ({ ...p, [key(step)]: e.target.value }))} className={input}>
                      <option value="">Choose a group…</option>
                      {ownGroups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                    </select>
                    <button type="submit" className={primary} disabled={busy || !pick}>{current.length ? 'Replace' : 'Set'}</button>
                  </form>
                ) : (
                  <OperatorPicker step={step} orgs={orgs} busy={busy}
                    onSet={body => void act(() => approverGroupsApi.set(step, body))} />
                )}
              </div>
            )
          })}
        </section>
      ))}

      {view && view.roots.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-lg font-medium text-gray-900">Shared roots</h2>
          <p className="text-xs text-gray-500">
            The group that will own items once they reach everyone and move into the shared root.
            EMS does not move them yet.
          </p>
          <ul className="text-sm">
            {view.roots.map(r => (
              <li key={r.repository_id} className="py-1">
                {r.repository_name}: {r.owner ? `${r.owner.group_id} (${r.owner.tenant_id})` : 'no owner group set'}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
