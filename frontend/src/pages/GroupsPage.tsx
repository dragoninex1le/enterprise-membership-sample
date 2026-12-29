// PORTH-763 — a tenant's groups, their members, and each person's default group.
//
// A group is the only holder of rights on an object in a shared repository (the
// glossary, invoice templates). It never carries permissions: those stay on roles.
// Porth manages a tenant's groups only from inside that tenant, so this screen is
// always about the signed-in admin's own tenant - the platform tenant for a
// platform admin. A platform group (one made there, or the graveyard) can have
// people from any tenant as its members, each acting from their own (PORTH-787).
//
// The platform admin also sees the groups EMS keeps (PORTH-789): Everyone, and everyone in
// each organisation. Templates and terms are shared into them; each has its own approvers,
// a separate group for each kind of item, set under Approver groups.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { usePorthContext } from '../context/PorthContext'
import { approverGroupsApi, type ApprovalStep, type ApproverGroupsView } from '../api/approverGroups'
import { groupsApi } from '../api/groups'
import { organizationsApi } from '../api/organizations'
import { tenantsApi } from '../api/tenants'
import { usersApi } from '../api/users'
import { errorText } from '../api/shared'
import { groupName } from '../components/Approval'
import { NO_TENANT, TenantPicker, type PickedTenant } from '../components/TenantPicker'
import { PLATFORM_TENANT_ID } from '../hooks/useManagedTenant'
import type { Group, GroupKind, Organization, User, UserGroups } from '../api/types'

const KIND_LABEL: Record<GroupKind, string> = {
  created: 'Created',
  tenant: 'Whole tenant (implied)',
  graveyard: 'Graveyard',
  application: 'Kept by the app',
}

const KIND_MEANS: Record<GroupKind, string> = {
  created: 'Its members are the people added to it here.',
  tenant: 'Everyone in this tenant. It is each person\'s default group until one is set, '
    + 'and a new object goes to it when its creator is in no group.',
  graveyard: 'Holds objects left behind when their tenant is deleted. Its members are the '
    + 'people who look after them.',
  application: 'Everyone in the tenants below is in it, people who join them later included, '
    + 'and reads what is shared into it. The app keeps it up to date, so nobody edits it here. '
    + 'It approves nothing and owns nothing.',
}

const PLATFORM_CREATED_MEANS = 'Its members are the people added to it here, from any tenant. '
  + 'Each one acts from their own tenant.'

/** A person in a group: who they are, where known, and their own tenant. */
interface Member { id: string; tenantId: string; user?: User }

/** Only these have members stored; the whole tenant follows from a person's tenant. */
const hasMembers = (kind: GroupKind) => kind === 'created' || kind === 'graveyard'

function nameOf(u: User): string {
  return u.display_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email
}

const input = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500'
const primary = 'px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed'
const secondary = 'px-3 py-1.5 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50'

export default function GroupsPage() {
  const { currentUser } = usePorthContext()
  const self = currentUser?.porthUser
  const tenantId = self?.tenant_id ?? ''
  const isPlatform = tenantId === PLATFORM_TENANT_ID

  const [groups, setGroups] = useState<Group[]>([])
  const [people, setPeople] = useState<User[]>([])
  const [memberships, setMemberships] = useState<Record<string, UserGroups>>({})
  // Platform groups only: each group's members with their own tenant, as the group itself
  // lists them, and the people of the other tenants those members or the picker name.
  const [rosters, setRosters] = useState<Record<string, Record<string, string>>>({})
  const [outsiders, setOutsiders] = useState<Record<string, User>>({})
  // An application's group: the tenants in it.
  const [holds, setHolds] = useState<Record<string, string[]>>({})
  // Who approves what comes into each application's group.
  const [approvals, setApprovals] = useState<ApproverGroupsView | null>(null)
  const [tenantNames, setTenantNames] = useState<Record<string, string>>({})
  const [orgs, setOrgs] = useState<Organization[]>([])
  const [from, setFrom] = useState<PickedTenant>(NO_TENANT)
  /** The people of the tenant chosen in the picker; null until they are read. */
  const [candidates, setCandidates] = useState<User[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)
  const [rename, setRename] = useState('')
  const [pick, setPick] = useState('')
  const [busy, setBusy] = useState(false)
  const [panelError, setPanelError] = useState<string | null>(null)

  const membershipOf = useCallback((userId: string) =>
    groupsApi.userGroups(tenantId, userId).then(ug => setMemberships(m => ({ ...m, [userId]: ug }))),
  [tenantId])

  const rosterOf = useCallback((groupId: string) =>
    groupsApi.get(tenantId, groupId).then(d => setRosters(r => ({ ...r, [groupId]: d.member_tenants }))),
  [tenantId])

  /** Who the members from other tenants are. A tenant that can't be read leaves its people
   * shown by id, never missing. */
  const nameOutsiders = useCallback(async (found: Record<string, string>[]) => {
    const others = [...new Set(found.flatMap(r => Object.values(r)))].filter(t => t !== tenantId)
    await Promise.all(others.map(async id => {
      try {
        const tenant = await tenantsApi.find(id)
        if (!tenant) return
        const users = await usersApi.listByTenant(tenant.org_id, id)
        setTenantNames(n => ({ ...n, [id]: tenant.display_name || id }))
        setOutsiders(o => ({ ...o, ...Object.fromEntries(users.map(u => [u.id, u])) }))
      } catch { /* shown by id */ }
    }))
  }, [tenantId])

  const load = useCallback(async () => {
    if (!self) return
    setLoading(true)
    setError(null)
    try {
      const [gs, us] = await Promise.all([
        groupsApi.list(tenantId),
        usersApi.listByTenant(self.organization_id, tenantId),
      ])
      setGroups(gs)
      const sorted = [...us].sort((a, b) => nameOf(a).localeCompare(nameOf(b)))
      setPeople(sorted)
      const all = await Promise.all(sorted.map(u => groupsApi.userGroups(tenantId, u.id)))
      setMemberships(Object.fromEntries(all.map(ug => [ug.user_id, ug])))
      if (isPlatform) {
        const [details, kept, organisations, approving] = await Promise.all([
          Promise.all(gs.filter(g => hasMembers(g.kind)).map(g => groupsApi.get(tenantId, g.id))),
          Promise.all(gs.filter(g => g.kind === 'application').map(g => groupsApi.get(tenantId, g.id))),
          organizationsApi.list().catch(e => { setError(errorText(e)); return [] }),
          approverGroupsApi.list().catch(e => { setError(errorText(e)); return null }),
        ])
        setApprovals(approving)
        setRosters(Object.fromEntries(details.map(d => [d.group.id, d.member_tenants])))
        setHolds(Object.fromEntries(kept.map(d => [d.group.id, d.tenants ?? []])))
        setOrgs(organisations)
        void nameOutsiders(details.map(d => d.member_tenants))
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }, [self, tenantId, isPlatform, nameOutsiders])

  useEffect(() => { void load() }, [load])

  // The people of the tenant chosen in the picker.
  useEffect(() => {
    let current = true
    setCandidates(null)
    setPick('')
    if (from.tenant) {
      usersApi.listByTenant(from.org, from.tenant)
        .then(us => {
          if (current) setCandidates([...us].sort((a, b) => nameOf(a).localeCompare(nameOf(b))))
        })
        .catch(e => { if (current) setPanelError(errorText(e)) })
    }
    return () => { current = false }
  }, [from])

  const byId = useMemo(() => Object.fromEntries(groups.map(g => [g.id, g])), [groups])
  const membersOf = useCallback((groupId: string): Member[] => {
    if (!isPlatform) {
      return people.filter(u => memberships[u.id]?.groups.includes(groupId))
        .map(u => ({ id: u.id, tenantId, user: u }))
    }
    const own = Object.fromEntries(people.map(u => [u.id, u]))
    const label = (m: Member) => (m.user ? nameOf(m.user) : m.id)
    return Object.entries(rosters[groupId] ?? {})
      .map(([id, home]) => ({ id, tenantId: home, user: own[id] ?? outsiders[id] }))
      .sort((a, b) => label(a).localeCompare(label(b)))
  }, [isPlatform, people, memberships, rosters, outsiders, tenantId])
  const wholeTenant = groups.find(g => g.kind === 'tenant')
  const kept = groups.filter(g => g.kind === 'application')
  /** The steps that share into the groups the app keeps, by kind of item. */
  const itemSteps = useMemo(() => {
    const kinds = new Map<string, ApprovalStep[]>()
    for (const s of approvals?.tributaries ?? []) {
      if (s.scope_kind === 'tenant') continue
      const kind = `${s.repository_id}/${s.object_type}`
      kinds.set(kind, [...(kinds.get(kind) ?? []), s])
    }
    return [...kinds.values()]
  }, [approvals])
  const open = openId ? byId[openId] : undefined

  function openGroup(g: Group) {
    setOpenId(g.id)
    setRename(g.name)
    setPick('')
    setFrom(NO_TENANT)
    setPanelError(null)
  }

  async function act(fn: () => Promise<unknown>) {
    setBusy(true)
    setPanelError(null)
    try {
      await fn()
    } catch (e) {
      setPanelError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  async function createGroup(e: React.FormEvent) {
    e.preventDefault()
    await act(async () => {
      const g = await groupsApi.create(tenantId, newName.trim())
      setGroups(await groupsApi.list(tenantId))
      setRosters(r => ({ ...r, [g.id]: {} }))
      setCreating(false)
      setNewName('')
      openGroup(g)
    })
  }

  const renameGroup = () => act(async () => {
    if (!open) return
    const g = await groupsApi.rename(tenantId, open.id, rename.trim())
    setGroups(gs => gs.map(x => (x.id === g.id ? g : x)))
  })

  const addMember = () => act(async () => {
    if (!open || !pick) return
    const outsider = isPlatform && from.tenant !== tenantId ? candidates?.find(u => u.id === pick) : undefined
    await groupsApi.addMember(tenantId, open.id, pick, outsider?.tenant_id)
    if (outsider) {
      setOutsiders(o => ({ ...o, [outsider.id]: outsider }))
      await nameOutsiders([{ [outsider.id]: outsider.tenant_id }])
    } else {
      await membershipOf(pick)
    }
    if (isPlatform) await rosterOf(open.id)
    setPick('')
  })

  const removeMember = (m: Member) => act(async () => {
    if (!open) return
    await groupsApi.removeMember(tenantId, open.id, m.id)
    if (m.tenantId === tenantId) await membershipOf(m.id)
    if (isPlatform) await rosterOf(open.id)
  })

  async function setDefault(userId: string, groupId: string) {
    setError(null)
    try {
      const ug = await groupsApi.setDefault(tenantId, userId, groupId)
      setMemberships(m => ({ ...m, [userId]: ug }))
    } catch (e) {
      setError(errorText(e))
    }
  }

  const membersCell = (g: Group) => {
    // Not read, because a call failed: say so rather than count none.
    if (g.kind === 'application' ? !holds[g.id] : isPlatform && hasMembers(g.kind) && !rosters[g.id]) {
      return <span className="text-gray-400">not known</span>
    }
    if (g.kind === 'application') {
      const n = holds[g.id].length
      return <span className="text-gray-700">everyone in {n === 1 ? '1 tenant' : `${n} tenants`}</span>
    }
    if (!hasMembers(g.kind)) return <span className="text-gray-400">implied</span>
    const n = membersOf(g.id).length
    return <span className="text-gray-700">{n === 1 ? '1 person' : `${n} people`}</span>
  }

  /** Who approves one kind of item before it comes into a group the app keeps. */
  const approvedBy = (g: Group, steps: ApprovalStep[]) => {
    const step = steps.find(s => s.tributary === g.step)
    // Porth lists only the steps whose approvers this person may set.
    if (!step) return <span className="text-gray-400">not yours to set</span>
    const found = approvals?.approver_groups.find(a => a.repository_id === step.repository_id
      && a.object_type === step.object_type && a.receiving_group === g.id)
    if (!found) return <span className="text-amber-700">nobody yet</span>
    const own = byId[found.group_id]
    return own
      ? <button className="text-indigo-700 hover:underline" onClick={e => { e.stopPropagation(); openGroup(own) }}>{own.name}</button>
      : <span className="text-gray-700">{groupName(found.group_id)}</span>
  }

  /** Who can be added to the open group: the picker's tenant for a platform group. */
  const addable = (g: Group) => {
    const already = new Set(membersOf(g.id).map(m => m.id))
    return (isPlatform ? candidates ?? [] : people).filter(u => u.status === 'active' && !already.has(u.id))
  }

  if (!self) return null

  return (
    <div className="relative">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-2xl font-bold text-gray-900">Groups</h1>
        <button onClick={() => { setCreating(true); setNewName(''); setPanelError(null) }} className={primary}>
          + New Group
        </button>
      </div>
      <p className="text-sm text-gray-500 mb-6 max-w-3xl">
        A group holds rights on objects in shared repositories, such as glossary terms. Groups never
        carry permissions: those stay on roles. These are the groups of <span className="font-mono">{tenantId}</span>.
        {isPlatform && ' Their members can come from any tenant.'}
      </p>

      {error && (
        <div className="mb-4 rounded-md bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">{error}</div>
      )}

      {loading ? (
        <div className="space-y-3">
          {[...Array(4)].map((_, i) => <div key={i} className="animate-pulse bg-gray-200 rounded h-6 w-full" />)}
        </div>
      ) : (
        <>
          {kept.length > 0 && (
            <section className="mb-10">
              <h2 className="text-lg font-semibold text-gray-900 mb-1">Groups items are shared into</h2>
              <p className="text-sm text-gray-500 mb-4 max-w-3xl">
                The app fills these itself, so nobody maintains a list. An item proposed to one is seen by its
                approvers first, and by everybody in the group once they approve it. Where there is nobody yet,
                items wait. Set them under <Link to="/admin/tenant/approver-groups" className="text-indigo-700 underline">Approver groups</Link>.
              </p>
              <table className="w-full text-sm border border-gray-200 rounded-lg overflow-hidden">
                <thead className="bg-gray-50 text-left text-xs text-gray-500 uppercase tracking-wide">
                  <tr>
                    <th className="px-4 py-3">Group</th>
                    <th className="px-4 py-3">Who is in it</th>
                    {itemSteps.map(([s]) => (
                      <th key={`${s.repository_id}/${s.object_type}`} className="px-4 py-3">{s.repository_name} approved by</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 bg-white">
                  {kept.map(g => (
                    <tr key={g.id} onClick={() => openGroup(g)}
                      className={`cursor-pointer hover:bg-indigo-50 transition-colors ${openId === g.id ? 'bg-indigo-50' : ''}`}>
                      <td className="px-4 py-3 font-medium text-gray-900">{g.name}</td>
                      <td className="px-4 py-3">{membersCell(g)}</td>
                      {itemSteps.map(steps => (
                        <td key={`${steps[0].repository_id}/${steps[0].object_type}`} className="px-4 py-3">{approvedBy(g, steps)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {kept.length > 0 && <h2 className="text-lg font-semibold text-gray-900 mb-3">Groups of people</h2>}
          <table className="w-full text-sm border border-gray-200 rounded-lg overflow-hidden mb-10">
            <thead className="bg-gray-50 text-left text-xs text-gray-500 uppercase tracking-wide">
              <tr>
                <th className="px-4 py-3">Name</th>
                <th className="px-4 py-3">Kind</th>
                <th className="px-4 py-3">Members</th>
                <th className="px-4 py-3">Id</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 bg-white">
              {groups.filter(g => g.kind !== 'application').map(g => (
                <tr key={g.id} onClick={() => openGroup(g)}
                  className={`cursor-pointer hover:bg-indigo-50 transition-colors ${openId === g.id ? 'bg-indigo-50' : ''}`}>
                  <td className="px-4 py-3 font-medium text-gray-900">{g.name}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${
                      g.kind === 'created' ? 'bg-indigo-100 text-indigo-700' : 'bg-gray-100 text-gray-600'}`}>
                      {KIND_LABEL[g.kind]}
                    </span>
                  </td>
                  <td className="px-4 py-3">{membersCell(g)}</td>
                  <td className="px-4 py-3 text-xs text-gray-400 font-mono">{g.id}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2 className="text-lg font-semibold text-gray-900 mb-1">People</h2>
          <p className="text-sm text-gray-500 mb-4 max-w-3xl">
            {isPlatform && 'The people of the platform tenant itself. '}
            A person's default group owns the objects they create. It can be the whole tenant or a
            group they are in.
          </p>
          {people.length === 0 ? (
            <p className="text-gray-500 text-sm">No people in this tenant yet.</p>
          ) : (
            <table className="w-full text-sm border border-gray-200 rounded-lg overflow-hidden">
              <thead className="bg-gray-50 text-left text-xs text-gray-500 uppercase tracking-wide">
                <tr>
                  <th className="px-4 py-3">Person</th>
                  <th className="px-4 py-3">Groups</th>
                  <th className="px-4 py-3">Default group</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 bg-white">
                {people.map(u => {
                  const ug = memberships[u.id]
                  const inGroups = (ug?.groups ?? []).map(id => byId[id]).filter((g): g is Group => !!g)
                  const choices = [...(wholeTenant ? [wholeTenant] : []), ...inGroups.filter(g => g.kind === 'created')]
                  return (
                    <tr key={u.id}>
                      <td className="px-4 py-3">
                        <div className="font-medium text-gray-900">{nameOf(u)}</div>
                        <div className="text-xs text-gray-400">
                          {u.email}{u.status === 'suspended' && <span className="ml-2 text-amber-600">suspended</span>}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {inGroups.length === 0 ? <span className="text-gray-400">none</span> : (
                          <div className="flex flex-wrap gap-1">
                            {inGroups.map(g => (
                              <button key={g.id} onClick={() => openGroup(g)}
                                className="px-2 py-0.5 rounded-full text-xs bg-indigo-50 text-indigo-700 hover:bg-indigo-100">
                                {g.name}
                              </button>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {ug && (
                          <select value={ug.default_group_id} onChange={e => void setDefault(u.id, e.target.value)}
                            className="border border-gray-300 rounded-lg px-2 py-1 text-sm">
                            {choices.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                            {!choices.some(g => g.id === ug.default_group_id) && (
                              <option value={ug.default_group_id}>{byId[ug.default_group_id]?.name ?? ug.default_group_id}</option>
                            )}
                          </select>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </>
      )}

      {/* The open group */}
      {open && (
        <div className="fixed top-0 right-0 h-full w-96 bg-white shadow-2xl border-l border-gray-200 z-40 flex flex-col overflow-hidden">
          <div className="flex items-start justify-between px-5 py-4 border-b border-gray-100">
            <div className="flex-1 min-w-0 pr-4">
              <h2 className="text-base font-semibold text-gray-900 truncate">{open.name}</h2>
              <p className="text-xs text-gray-400 font-mono mt-0.5 truncate">{open.id}</p>
              <span className="inline-flex items-center mt-1 px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-600">
                {KIND_LABEL[open.kind]}
              </span>
            </div>
            <button onClick={() => setOpenId(null)} aria-label="Close"
              className="text-gray-400 hover:text-gray-600 text-xl font-light leading-none mt-0.5">×</button>
          </div>

          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-6">
            <p className="text-sm text-gray-600">
              {isPlatform && open.kind === 'created' ? PLATFORM_CREATED_MEANS : KIND_MEANS[open.kind]}
            </p>

            {open.kind === 'application' && itemSteps.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Who approves what comes in</h3>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  {itemSteps.map(steps => (
                    <div key={`${steps[0].repository_id}/${steps[0].object_type}`} className="contents">
                      <dt className="text-gray-500">{steps[0].repository_name}</dt>
                      <dd>{approvedBy(open, steps)}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}

            {open.kind === 'application' && (
              <div>
                <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Tenants</h3>
                {!holds[open.id]?.length ? <p className="text-sm text-gray-500">{holds[open.id] ? 'None.' : 'Not known.'}</p> : (
                  <ul className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                    {holds[open.id].map(id => <li key={id} className="px-3 py-2 text-sm font-mono text-gray-700">{id}</li>)}
                  </ul>
                )}
              </div>
            )}

            {open.kind === 'created' && (
              <div>
                <label htmlFor="group-name" className="block text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Name</label>
                <div className="flex gap-2">
                  <input id="group-name" value={rename} onChange={e => setRename(e.target.value)} className={input} />
                  <button onClick={() => void renameGroup()} className={secondary}
                    disabled={busy || !rename.trim() || rename.trim() === open.name}>Rename</button>
                </div>
              </div>
            )}

            {hasMembers(open.kind) && (
              <div>
                <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Members</h3>
                {membersOf(open.id).length === 0 ? (
                  <p className="text-sm text-gray-500">Nobody yet.</p>
                ) : (
                  <ul className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                    {membersOf(open.id).map(m => (
                      <li key={m.id} className="flex items-center justify-between px-3 py-2">
                        <div className="min-w-0">
                          <div className="text-sm text-gray-900 truncate">{m.user ? nameOf(m.user) : m.id}</div>
                          <div className="text-xs text-gray-400 truncate">
                            {m.user?.email}
                            {memberships[m.id]?.default_group_id === open.id && <span className="ml-2 text-indigo-600">default</span>}
                          </div>
                          {isPlatform && (
                            <div className="text-xs text-gray-500 truncate">
                              {m.tenantId === tenantId ? 'Platform tenant' : tenantNames[m.tenantId] ?? m.tenantId}
                            </div>
                          )}
                        </div>
                        <button onClick={() => void removeMember(m)} disabled={busy}
                          className="text-xs text-red-600 hover:underline disabled:opacity-50">Remove</button>
                      </li>
                    ))}
                  </ul>
                )}
                {isPlatform && (
                  <div className="mt-4 space-y-2">
                    <TenantPicker orgs={orgs} value={from} onChange={setFrom}
                      className="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
                  </div>
                )}
                <div className="flex gap-2 mt-3">
                  <select aria-label="Person to add" value={pick} onChange={e => setPick(e.target.value)}
                    disabled={isPlatform && !from.tenant}
                    className="flex-1 min-w-0 border border-gray-300 rounded-lg px-2 py-1.5 text-sm">
                    <option value="">Add a person…</option>
                    {addable(open).map(u => <option key={u.id} value={u.id}>{nameOf(u)} ({u.email})</option>)}
                  </select>
                  <button onClick={() => void addMember()} disabled={busy || !pick} className={secondary}>Add</button>
                </div>
                {(isPlatform ? candidates?.length === 0 : people.length === 0) && (
                  <p className="text-xs text-gray-400 mt-2">People appear here once they have signed in.</p>
                )}
              </div>
            )}

            {panelError && (
              <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{panelError}</div>
            )}
          </div>
        </div>
      )}

      {/* New group */}
      {creating && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6">
            <h2 className="text-lg font-semibold text-gray-900 mb-4">New Group</h2>
            {panelError && (
              <div className="mb-3 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{panelError}</div>
            )}
            <form onSubmit={e => void createGroup(e)} className="space-y-4">
              <div>
                <label htmlFor="new-group-name" className="block text-sm font-medium text-gray-700 mb-1">Name</label>
                <input id="new-group-name" required maxLength={100} value={newName}
                  onChange={e => setNewName(e.target.value)} className={input} />
              </div>
              <div className="flex justify-end gap-3 pt-2">
                <button type="button" onClick={() => setCreating(false)} className={secondary}>Cancel</button>
                <button type="submit" disabled={busy || !newName.trim()} className={primary}>
                  {busy ? 'Creating…' : 'Create'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
