// PORTH-766 — who approves what comes into each group: the glossary's, the invoice
// templates' (PORTH-790) and any other shared repository's, on Porth's /approver-groups
// routes. An approver group is a tenant plus one of its groups; its members approve from
// their own tenant.
//
// A tenant admin sets the tenant step for their own tenant, from its own groups. A
// platform admin sets, for each organisation's group and for Everyone, who approves what
// is shared into it: a platform group, whose members can come from any tenant (PORTH-787),
// or for an organisation also a group in one of its tenants. The groups items are shared
// into never approve (PORTH-789), so they are not offered: everybody is in them. Porth
// lists only the steps the signed-in person may set.
import { useCallback, useEffect, useState } from 'react'
import { approverGroupsApi, type ApprovalStep, type ApproverGroup, type ApproverGroupsView } from '../api/approverGroups'
import { groupsApi } from '../api/groups'
import { organizationsApi } from '../api/organizations'
import { errorText } from '../api/shared'
import { groupName } from '../components/Approval'
import { NO_TENANT, TenantPicker, type PickedTenant } from '../components/TenantPicker'
import type { Group, Organization } from '../api/types'
import { usePorthContext } from '../context/PorthContext'

const input = 'border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500'
const primary = 'px-3 py-1.5 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed'
const secondary = 'px-3 py-1.5 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50'

const STEP_TITLE: Record<string, string> = {
  tenant: 'Whole tenant',
  'tenant-groups': 'Tenant groups',
  organisation: "Each organisation's group",
  everyone: 'Everyone',
}

const STEP_MEANS: Record<string, string> = {
  tenant: 'Decides what everyone in your tenant can read.',
  'tenant-groups': 'Decides when an item is shared with another group of your tenant.',
  organisation: 'Decides what comes into an organisation\'s group, for everyone in its tenants to read. '
    + 'Set one per organisation: a platform group, or a group in one of its tenants.',
  everyone: 'Decides what comes into Everyone, for every tenant to read. One platform group, whose '
    + 'members can come from any tenant.',
}

const key = (s: { repository_id: string; object_type: string; tributary: string }) =>
  `${s.repository_id}/${s.object_type}/${s.tributary}`

const OTHER = 'other'

/** For an organisation's group: one of the platform's own groups, or one of the
 * organisation's tenants and one of that tenant's groups. */
function OrganisationStepForm({ orgs, platformGroups, platformTenant, onSet, busy }: {
  orgs: Organization[]; platformGroups: Group[]; platformTenant: string; busy: boolean
  onSet: (body: { tenant_id: string; group_id: string; scope: string }) => void
}) {
  const [picked, setPicked] = useState<PickedTenant>(NO_TENANT)
  const [choice, setChoice] = useState('')
  const [group, setGroup] = useState('')
  const { org, tenant } = picked
  const ready = choice === OTHER ? !!tenant && !!group.trim() : !!choice

  return (
    <form className="mt-3 space-y-2" onSubmit={e => {
      e.preventDefault()
      onSet(choice === OTHER
        ? { tenant_id: tenant, group_id: group.trim(), scope: org }
        : { tenant_id: platformTenant, group_id: choice, scope: org })
    }}>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs text-gray-500">Organisation
          <select aria-label="Organisation" value={org} className={`${input} block`}
            onChange={e => { setPicked({ org: e.target.value, tenant: '' }); setChoice(''); setGroup('') }}>
            <option value="">{orgs.length ? 'Choose…' : 'No organisation has a group yet'}</option>
            {orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </label>
        <label className="text-xs text-gray-500">Approver group
          <select aria-label="Approver group" value={choice} disabled={!org} className={`${input} block`}
            onChange={e => setChoice(e.target.value)}>
            <option value="">Choose…</option>
            {platformGroups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
            <option value={OTHER}>A group in one of its tenants…</option>
          </select>
        </label>
        <button type="submit" className={primary} disabled={busy || !org || !ready}>Set</button>
      </div>
      {choice === OTHER && (
        <div className="flex flex-wrap items-end gap-2">
          <TenantPicker orgs={orgs.filter(o => o.id === org)} value={picked} className={input}
            onChange={next => { setPicked({ org, tenant: next.tenant }); setGroup('') }} />
          <label className="text-xs text-gray-500">Group
            <input aria-label="Group" value={group} disabled={!tenant} onChange={e => setGroup(e.target.value)}
              className={`${input} block w-64 font-mono`} title="The id of a group the tenant's admin created (the whole-tenant group never approves)" />
          </label>
        </div>
      )}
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
  /** The organisations that have a group to share into: the platform's own has none. */
  const [receiving, setReceiving] = useState<string[]>([])
  const [picks, setPicks] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    if (!self) return
    setError(null)
    try {
      const v = await approverGroupsApi.list()
      setView(v)
      if (v.tributaries.length) {
        // The caller's own tenant's groups: for a tenant step, and, where that tenant is
        // the platform's, the platform groups the other steps are chosen from. Only a
        // created group approves; the ones that fill themselves never do, but they say
        // which organisations have one to share into.
        const all = await groupsApi.list(tenantId)
        setOwnGroups(all.filter(g => g.kind === 'created'))
        setReceiving(all.flatMap(g => (g.step === 'organisation' && g.organization_id ? [g.organization_id] : [])))
      }
      if (v.tributaries.some(t => t.scope_kind === 'organisation')) setOrgs(await organizationsApi.list())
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

  const groupLabel = (a: Pick<ApproverGroup, 'tenant_id' | 'group_id'>) => {
    const own = a.tenant_id === tenantId ? ownGroups.find(g => g.id === a.group_id) : undefined
    return own ? own.name : groupName(a.group_id)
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
          Who approves what comes into each group before anybody in it sees it. Pick a group, not a
          person: everyone in it approves, from their own tenant. Manage who is in a group under Groups.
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
                        {step.scope_kind === 'organisation' && <span className="mr-2 text-gray-500">Everyone in {orgName(a.scope)}:</span>}
                        {groupLabel(a)}
                        <span className="ml-2 text-xs text-gray-400">set by {a.set_by}</span>
                      </span>
                      <button className={secondary} disabled={busy} onClick={() => act(() => approverGroupsApi.clear(step, a.scope))}>Clear</button>
                    </li>
                  ))}
                  {current.length === 0 && <li className="text-gray-500">Not set: items wait at this step until it is.</li>}
                </ul>

                {step.scope_kind !== 'organisation' ? (
                  <form className="mt-3 flex gap-2" onSubmit={e => {
                    e.preventDefault()
                    void act(() => approverGroupsApi.set(step, { tenant_id: tenantId, group_id: pick }).then(() => setPicks(p => ({ ...p, [key(step)]: '' }))))
                  }}>
                    <select aria-label="Group" value={pick} onChange={e => setPicks(p => ({ ...p, [key(step)]: e.target.value }))} className={input}>
                      <option value="">{ownGroups.length ? 'Choose a group…' : 'Create a group under Groups first'}</option>
                      {ownGroups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                    </select>
                    <button type="submit" className={primary} disabled={busy || !pick}>{current.length ? 'Replace' : 'Set'}</button>
                  </form>
                ) : (
                  <OrganisationStepForm orgs={orgs.filter(o => receiving.includes(o.id))} platformGroups={ownGroups} platformTenant={tenantId} busy={busy}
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
            The group that owns an item once it is approved for everyone and moves into the shared root.
          </p>
          <ul className="text-sm">
            {view.roots.map(r => (
              <li key={r.repository_id} className="py-1">
                {r.repository_name}: {r.owner ? groupLabel(r.owner) : 'no owner group set'}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
