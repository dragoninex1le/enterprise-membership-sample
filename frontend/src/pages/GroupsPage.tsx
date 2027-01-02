// PORTH-763 — a tenant's groups, their members, and each person's default group.
//
// A group is the only holder of rights on an object in a shared repository (the
// glossary, invoice templates, expenses). It never carries permissions: those stay on roles.
// Porth manages a tenant's groups only from inside that tenant, so this screen is
// always about the signed-in admin's own tenant - the platform tenant for a
// platform admin. A platform group (one made there, or the graveyard) can have
// people from any tenant as its members, each acting from their own (PORTH-787).
//
// Every group is for one feature, the glossary, invoice templates or expenses (PORTH-789): an
// admin says which when making it, and it then owns, or approves, that feature's items alone.
// An expense belongs to the person who made it, so a group for expenses only has them shared
// with it, and an admin can open one to other tenants, whose people can then share into it
// too, as its approver group allows (PORTH-722). One made
// before groups had a feature keeps what it has, and an admin chooses its feature here, once.
//
// Every group is in one list, and its kind says how people come to be in it:
//   implied         the whole tenant, once for invoice templates and once for the glossary.
//                   Being in the tenant is being in both; nobody made them.
//   auto-populated  the groups EMS makes and fills with tenants (PORTH-789), which a
//                   platform admin sees: for invoice templates and for the glossary, one
//                   for everyone and one for each organisation. Items are shared into
//                   those; who approves what comes in is set under Approver groups.
//   created         made here to own items or have them shared with it, and people are added
//                   to it here. It has an approver group of its own. When one is
//                   deleted, what it owns goes to the group named to take over.
//   approver        made here to approve what comes into other groups, and people are added
//                   to it here. It owns nothing. When one is deleted, another approver group
//                   approves in its place. Only a created or approver group is deleted here.
//   personal        one for each person, with only them in it, which owns what is theirs
//                   (PORTH-722). Nobody makes or deletes one. Somebody an admin adds to it has
//                   everything of theirs, which is how it is looked after once they leave.
// Opening any group lists the people in it: a created group's members, everyone in the
// tenant for the whole tenant, and everyone in each of its tenants for an auto-populated one.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { usePorthContext } from '../context/PorthContext'
import { approverGroupsApi, leadsTo, type ApprovalStep, type ApproverGroupsView } from '../api/approverGroups'
import { groupsApi } from '../api/groups'
import { organizationsApi } from '../api/organizations'
import { tenantsApi } from '../api/tenants'
import { usersApi } from '../api/users'
import { errorText } from '../api/shared'
import { groupName } from '../components/Approval'
import { defaultFor, FEATURES, featureOf } from '../lib/tenantGroups'
import { NO_TENANT, TenantPicker, type PickedTenant } from '../components/TenantPicker'
import { PLATFORM_TENANT_ID } from '../hooks/useManagedTenant'
import type { Group, GroupKind, Organization, User, UserGroups } from '../api/types'

const KIND_LABEL: Record<GroupKind, string> = {
  created: 'Created',
  approver: 'Approver',
  tenant: 'Implied',
  graveyard: 'Graveyard',
  application: 'Auto-populated',
  personal: 'Personal',
}

const KIND_COLOUR: Record<GroupKind, string> = {
  created: 'bg-indigo-100 text-indigo-700',
  approver: 'bg-amber-100 text-amber-800',
  tenant: 'bg-gray-100 text-gray-600',
  graveyard: 'bg-gray-100 text-gray-600',
  application: 'bg-emerald-100 text-emerald-700',
  personal: 'bg-sky-100 text-sky-700',
}

/** The list's order: the widest first, then those people are added to. */
const KIND_ORDER: GroupKind[] = ['application', 'tenant', 'created', 'approver', 'graveyard', 'personal']

const KIND_MEANS: Record<GroupKind, string> = {
  created: 'It can own its feature\'s items, and items can be shared with it once its approver '
    + 'group says yes. Its members are the people added to it here.',
  approver: 'It approves what comes into its feature\'s groups. Its members are the people added to it here.',
  tenant: 'Everyone in this tenant, because they are in the tenant: nobody made it or adds '
    + 'people to it. It owns its feature\'s items that belong to the whole tenant.',
  graveyard: 'Holds objects left behind when their tenant is deleted. Its members are the '
    + 'people who look after them.',
  application: 'The app made it and fills it. Everyone in the tenants below is in it, people '
    + 'who join them later included, and reads what is shared into it. Nobody edits it here. '
    + 'It approves nothing and owns nothing.',
  personal: 'It owns what belongs to this one person, such as their expenses. Anyone you add has '
    + 'all of it: they can read it, change it and share it. Add somebody to look after it once '
    + 'the person has left.',
}
/** A group for a feature whose items belong to people owns none of them. */
const ONLY_SHARED_WITH = 'Its feature\'s items are shared with it, each once its approver group says yes, '
  + 'and the people added to it here can read them. They still belong to whoever made them.'

const FROM_ANY_TENANT = ' They can be from any tenant, and each one acts from their own.'

/** The kinds an admin makes here: what each is for. */
const MADE_KINDS: { kind: 'created' | 'approver'; means: string }[] = [
  { kind: 'created', means: 'Owns items, or has them shared with it. Expenses are only shared.' },
  { kind: 'approver', means: 'Approves what comes into the feature\'s groups.' },
]
const isMade = (kind: GroupKind) => MADE_KINDS.some(m => m.kind === kind)

/** A person in a group: who they are, where known, and their own tenant. */
interface Member { id: string; tenantId: string; user?: User }

/** Only these have members stored; the whole tenant follows from a person's tenant. */
const hasMembers = (kind: GroupKind) => isMade(kind) || kind === 'graveyard' || kind === 'personal'

function nameOf(u: User): string {
  return u.display_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email
}

const byName = (users: User[]) => [...users].sort((a, b) => nameOf(a).localeCompare(nameOf(b)))

const input = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500'
const primary = 'px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed'
const secondary = 'px-3 py-1.5 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50'

const heading = 'text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2'

/** The people of one tenant. Porth knows a person from their first sign-in on. */
function PeopleList({ people }: { people: User[] }) {
  if (people.length === 0) return <p className="text-sm text-gray-500">Nobody has signed in yet.</p>
  return (
    <ul className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
      {people.map(u => (
        <li key={u.id} className="px-3 py-2">
          <div className="text-sm text-gray-900 truncate">{nameOf(u)}</div>
          <div className="text-xs text-gray-400 truncate">
            {u.email}{u.status === 'suspended' && <span className="ml-2 text-amber-600">suspended</span>}
          </div>
        </li>
      ))}
    </ul>
  )
}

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
  /** The people of each other tenant read so far; null where they could not be read. */
  const [tenantPeople, setTenantPeople] = useState<Record<string, User[] | null>>({})
  // An application's group: the tenants in it.
  const [holds, setHolds] = useState<Record<string, string[]>>({})
  // Who approves what comes into each group.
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
  const [newKind, setNewKind] = useState<'created' | 'approver'>('created')
  const [newFeature, setNewFeature] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)
  const [rename, setRename] = useState('')
  const [pick, setPick] = useState('')
  /** The feature chosen for an open group that has none. */
  const [feature, setFeature] = useState('')
  const [deleting, setDeleting] = useState(false)
  /** The group that takes over from the one being deleted. */
  const [successor, setSuccessor] = useState('')
  const [busy, setBusy] = useState(false)
  const [panelError, setPanelError] = useState<string | null>(null)

  const membershipOf = useCallback((userId: string) =>
    groupsApi.userGroups(tenantId, userId).then(ug => setMemberships(m => ({ ...m, [userId]: ug }))),
  [tenantId])

  const rosterOf = useCallback((groupId: string) =>
    groupsApi.get(tenantId, groupId).then(d => setRosters(r => ({ ...r, [groupId]: d.member_tenants }))),
  [tenantId])

  /** Another tenant's name and its people. One that can't be read is noted as such. */
  const readTenant = useCallback(async (id: string) => {
    try {
      const tenant = await tenantsApi.find(id)
      if (!tenant) throw new Error(`no tenant ${id}`)
      const users = await usersApi.listByTenant(tenant.org_id, id)
      setTenantNames(n => ({ ...n, [id]: tenant.display_name || id }))
      setOutsiders(o => ({ ...o, ...Object.fromEntries(users.map(u => [u.id, u])) }))
      setTenantPeople(t => ({ ...t, [id]: byName(users) }))
    } catch {
      setTenantPeople(t => ({ ...t, [id]: null }))
    }
  }, [])

  /** Who the members from other tenants are. A tenant that can't be read leaves its people
   * shown by id, never missing. */
  const nameOutsiders = useCallback(async (found: Record<string, string>[]) => {
    const others = [...new Set(found.flatMap(r => Object.values(r)))].filter(t => t !== tenantId)
    await Promise.all(others.map(readTenant))
  }, [tenantId, readTenant])

  const load = useCallback(async () => {
    if (!self) return
    setLoading(true)
    setError(null)
    try {
      const [gs, us, approving] = await Promise.all([
        groupsApi.list(tenantId),
        usersApi.listByTenant(self.organization_id, tenantId),
        approverGroupsApi.list().catch(e => { setError(errorText(e)); return null }),
      ])
      setGroups(gs)
      setApprovals(approving)
      const sorted = byName(us)
      setPeople(sorted)
      const all = await Promise.all(sorted.map(u => groupsApi.userGroups(tenantId, u.id)))
      setMemberships(Object.fromEntries(all.map(ug => [ug.user_id, ug])))
      if (isPlatform) {
        const [details, kept, organisations] = await Promise.all([
          Promise.all(gs.filter(g => hasMembers(g.kind)).map(g => groupsApi.get(tenantId, g.id))),
          Promise.all(gs.filter(g => g.kind === 'application').map(g => groupsApi.get(tenantId, g.id))),
          organizationsApi.list().catch(e => { setError(errorText(e)); return [] }),
        ])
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
        .then(us => { if (current) setCandidates(byName(us)) })
        .catch(e => { if (current) setPanelError(errorText(e)) })
    }
    return () => { current = false }
  }, [from])

  const byId = useMemo(() => Object.fromEntries(groups.map(g => [g.id, g])), [groups])
  const membersOf = useCallback((groupId: string): Member[] => {
    if (!isPlatform) {
      // A person is in their own group because it is theirs; only others are added to it.
      return people.filter(u => u.id === byId[groupId]?.person_id || memberships[u.id]?.groups.includes(groupId))
        .map(u => ({ id: u.id, tenantId, user: u }))
    }
    const own = Object.fromEntries(people.map(u => [u.id, u]))
    const label = (m: Member) => (m.user ? nameOf(m.user) : m.id)
    return Object.entries(rosters[groupId] ?? {})
      .map(([id, home]) => ({ id, tenantId: home, user: own[id] ?? outsiders[id] }))
      .sort((a, b) => label(a).localeCompare(label(b)))
  }, [isPlatform, people, memberships, rosters, outsiders, tenantId, byId])
  // The whole tenant with no feature named: a choice below, not a group of its own. An item
  // given to it goes to its feature's.
  const wholeTenant = groups.find(g => g.kind === 'tenant' && !g.repository_id)
  const listed = useMemo(
    () => groups.filter(g => g.kind !== 'tenant' || g.repository_id)
      .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)), [groups])
  const open = openId ? byId[openId] : undefined
  /** Whether the open group takes people of any tenant: a platform group, but not a person's own. */
  const fromAnyTenant = isPlatform && open?.kind !== 'personal'
  /** The open auto-populated group's tenants, each with everyone in it. */
  const inTenants = open?.kind !== 'application' ? undefined : holds[open.id]?.map(id => ({
    id,
    name: id === tenantId ? 'Platform tenant' : tenantNames[id] ?? id,
    people: id === tenantId ? people : tenantPeople[id],
  }))
  /** How items come into the open group. Porth lists only the steps this person may set. */
  const waysIn = open ? (approvals?.tributaries ?? []).filter(s => leadsTo(s, open)) : []

  /** What the open group approves, and the shared roots it owns: whoever takes over does. */
  const places = !open || !approvals ? [] : [
    ...approvals.approver_groups.filter(a => a.group_id === open.id).map(a => {
      const kind = approvals.tributaries.find(s => s.repository_id === a.repository_id && s.object_type === a.object_type)
      const into = byId[a.receiving_group]
      // The name of a feature's group says what comes into it.
      const what = `approves what comes into ${into?.name ?? groupName(a.receiving_group)}`
        + (into ? '' : ` (${kind?.repository_name ?? a.object_type})`)
      return { what, repository: a.repository_id }
    }),
    ...approvals.roots.filter(r => r.owner?.group_id === open.id)
      .map(r => ({ what: `owns the shared root of ${r.repository_name}`, repository: r.repository_id })),
  ]
  /** Whether *g*, with its feature if it has one, can take over what is in *repository*. */
  const canTake = (g: Group, repository: string | null | undefined) => !g.repository_id || g.repository_id === repository
  /** The features a group with none can still be given: only the one it approves in, if it does. */
  const choices = FEATURES.filter(f => places.every(p => p.repository === f.id))
  const others = (kind: GroupKind) => groups.filter(g => g.kind === kind && g.id !== openId)
  // An approver group's places go to another approver group if one can take any of them. With
  // none, Porth gives them to the graveyard until somebody sets another. It has nothing else to
  // take over, so the whole tenant is named and nobody is asked. A created group may own items.
  const approverTakesOver = open?.kind === 'approver' && places.length > 0
    && others('approver').some(g => places.some(p => canTake(g, p.repository)))
  const successors = approverTakesOver ? others('approver').filter(g => places.every(p => canTake(g, p.repository)))
    : [...(wholeTenant ? [wholeTenant] : []),
      ...(open?.kind === 'created' ? others('created').filter(g => canTake(g, open.repository_id)) : [])]

  function openGroup(g: Group) {
    setOpenId(g.id)
    setRename(g.name)
    setFeature('')
    setPick('')
    setFrom(NO_TENANT)
    setDeleting(false)
    setPanelError(null)
    if (g.kind === 'application') void readPeople(g.id)
  }

  /** Who is in an auto-populated group now: its tenants, then the people of each. */
  async function readPeople(groupId: string) {
    try {
      const { tenants = [] } = await groupsApi.get(tenantId, groupId)
      setHolds(h => ({ ...h, [groupId]: tenants }))
      await Promise.all(tenants.filter(id => id !== tenantId).map(readTenant))
    } catch (e) {
      setPanelError(errorText(e))
    }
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
      const g = await groupsApi.create(tenantId, newName.trim(), newKind, newFeature)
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

  const setOpenToTenants = (to: boolean) => act(async () => {
    if (!open) return
    const g = await groupsApi.setOpen(tenantId, open.id, to)
    setGroups(gs => gs.map(x => (x.id === g.id ? g : x)))
  })

  const chooseFeature = () => act(async () => {
    if (!open || !feature) return
    await groupsApi.setRepository(tenantId, open.id, feature)
    setFeature('')
    // Whose default group it was, everywhere, now has it as that feature's.
    await load()
  })

  const deleteGroup = () => act(async () => {
    if (!open || !successor) return
    await groupsApi.remove(tenantId, open.id, successor)
    setOpenId(null)
    await load()
  })

  const addMember = () => act(async () => {
    if (!open || !pick) return
    const outsider = fromAnyTenant && from.tenant !== tenantId ? candidates?.find(u => u.id === pick) : undefined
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

  async function setDefault(userId: string, groupId: string, repositoryId: string) {
    setError(null)
    try {
      const ug = await groupsApi.setDefault(tenantId, userId, groupId, repositoryId)
      setMemberships(m => ({ ...m, [userId]: ug }))
    } catch (e) {
      setError(errorText(e))
    }
  }

  /** Which feature a group is for; one an admin made before groups had one has yet to be told. */
  const featureCell = (g: Group) => {
    const found = featureOf(g)
    if (found) return <span className="text-gray-700">{found.name}</span>
    return isMade(g.kind) ? <span className="text-amber-700">not chosen</span> : <span className="text-gray-400">—</span>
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
    if (g.kind === 'tenant') return <span className="text-gray-700">everyone in this tenant</span>
    const n = membersOf(g.id).length
    return <span className="text-gray-700">{n === 1 ? '1 person' : `${n} people`}</span>
  }

  /** Who approves what comes into a group through *step*. */
  const approvedBy = (g: Group, step: ApprovalStep) => {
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
    return (fromAnyTenant ? candidates ?? [] : people).filter(u => u.status === 'active' && !already.has(u.id))
  }

  if (!self) return null

  return (
    <div className="relative">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-2xl font-bold text-gray-900">Groups</h1>
        <button onClick={() => { setCreating(true); setNewName(''); setNewKind('created'); setNewFeature(''); setPanelError(null) }} className={primary}>
          + New Group
        </button>
      </div>
      <p className="text-sm text-gray-500 mb-3 max-w-3xl">
        A group holds rights on one feature's items: glossary terms, invoice templates or expenses. Groups never
        carry permissions: those stay on roles. These are the groups of <span className="font-mono">{tenantId}</span>.
        {isPlatform && ' Their members can come from any tenant.'}
      </p>
      <dl className="text-sm text-gray-500 mb-6 max-w-3xl grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="font-medium text-gray-700">Implied</dt>
        <dd>The whole tenant, for each feature. Being in the tenant puts a person in it.</dd>
        {isPlatform && <>
          <dt className="font-medium text-gray-700">Auto-populated</dt>
          <dd>Made by the app, which adds and removes the people.</dd>
        </>}
        <dt className="font-medium text-gray-700">Created</dt>
        <dd>Made here, to own a feature's items or have them shared with it. You add the people, and you can delete it.</dd>
        <dt className="font-medium text-gray-700">Approver</dt>
        <dd>Made here, to approve what comes into a feature's groups. You add the people, and you can delete it.</dd>
        <dt className="font-medium text-gray-700">Personal</dt>
        <dd>One for each person, which owns what is theirs alone, such as their expenses.</dd>
      </dl>

      {error && (
        <div className="mb-4 rounded-md bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">{error}</div>
      )}

      {loading ? (
        <div className="space-y-3">
          {[...Array(4)].map((_, i) => <div key={i} className="animate-pulse bg-gray-200 rounded h-6 w-full" />)}
        </div>
      ) : (
        <>
          <table className="w-full text-sm border border-gray-200 rounded-lg overflow-hidden mb-10">
            <thead className="bg-gray-50 text-left text-xs text-gray-500 uppercase tracking-wide">
              <tr>
                <th className="px-4 py-3">Name</th>
                <th className="px-4 py-3">Feature</th>
                <th className="px-4 py-3">Kind</th>
                <th className="px-4 py-3">Who is in it</th>
                <th className="px-4 py-3">Id</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 bg-white">
              {listed.map(g => (
                <tr key={g.id} onClick={() => openGroup(g)}
                  className={`cursor-pointer hover:bg-indigo-50 transition-colors ${openId === g.id ? 'bg-indigo-50' : ''}`}>
                  <td className="px-4 py-3 font-medium text-gray-900">{g.name}</td>
                  <td className="px-4 py-3">{featureCell(g)}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ${KIND_COLOUR[g.kind]}`}>
                      {KIND_LABEL[g.kind]}
                    </span>
                    {g.open_to_tenants && <span className="ml-2 text-xs text-gray-500">open to other tenants</span>}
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
            A person's default group owns what they write. They have one for each feature: the whole
            tenant, or a created group they are in that is for that feature. Their expenses are their own.
          </p>
          {people.length === 0 ? (
            <p className="text-gray-500 text-sm">No people in this tenant yet.</p>
          ) : (
            <table className="w-full text-sm border border-gray-200 rounded-lg overflow-hidden">
              <thead className="bg-gray-50 text-left text-xs text-gray-500 uppercase tracking-wide">
                <tr>
                  <th className="px-4 py-3">Person</th>
                  <th className="px-4 py-3">Groups</th>
                  {FEATURES.filter(f => !f.personal).map(f => <th key={f.id} className="px-4 py-3">New {f.items} go to</th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 bg-white">
                {people.map(u => {
                  const ug = memberships[u.id]
                  const inGroups = (ug?.groups ?? []).map(id => byId[id]).filter((g): g is Group => !!g)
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
                                {g.kind === 'personal' ? `${g.name}'s own` : g.name}
                              </button>
                            ))}
                          </div>
                        )}
                      </td>
                      {FEATURES.filter(f => !f.personal).map(f => {
                        const offered = [...(wholeTenant ? [wholeTenant] : []),
                          ...inGroups.filter(g => g.kind === 'created' && g.repository_id === f.id)]
                        const now = ug && defaultFor(ug, f, byId[ug.default_group_id], wholeTenant?.id ?? ug.default_group_id)
                        return (
                          <td key={f.id} className="px-4 py-3">
                            {now && (
                              <select aria-label={`New ${f.items} of ${nameOf(u)} go to`} value={now}
                                onChange={e => void setDefault(u.id, e.target.value, f.id)}
                                className="border border-gray-300 rounded-lg px-2 py-1 text-sm max-w-[14rem]">
                                {offered.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                                {!offered.some(g => g.id === now) && <option value={now}>{byId[now]?.name ?? now}</option>}
                              </select>
                            )}
                          </td>
                        )
                      })}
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
              <span className={`inline-flex items-center mt-1 px-2 py-0.5 rounded-full text-xs font-medium ${KIND_COLOUR[open.kind]}`}>
                {KIND_LABEL[open.kind]}
              </span>
              {featureOf(open) && <span className="ml-2 text-xs text-gray-600">{featureOf(open)!.name}</span>}
            </div>
            <button onClick={() => setOpenId(null)} aria-label="Close"
              className="text-gray-400 hover:text-gray-600 text-xl font-light leading-none mt-0.5">×</button>
          </div>

          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-6">
            <p className="text-sm text-gray-600">
              {open.kind === 'created' && featureOf(open)?.personal ? ONLY_SHARED_WITH : KIND_MEANS[open.kind]}
              {isPlatform && isMade(open.kind) && FROM_ANY_TENANT}
            </p>

            {open.kind === 'created' && featureOf(open)?.personal && (
              <div>
                <h3 className={heading}>Other tenants</h3>
                <label className="flex items-start gap-2 text-sm text-gray-700">
                  <input type="checkbox" className="mt-1" checked={!!open.open_to_tenants} disabled={busy}
                    onChange={e => void setOpenToTenants(e.target.checked)} />
                  <span>People in other tenants can share {featureOf(open)!.items} with this group
                    <span className="block text-xs text-gray-500">
                      They see its name and this tenant's, not who is in it. Its approver group still decides each one.
                      {open.open_to_tenants && ' Unticking this keeps what they have already shared.'}
                    </span>
                  </span>
                </label>
              </div>
            )}

            {waysIn.length > 0 && (
              <div>
                <h3 className={heading}>Who approves what comes in</h3>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  {waysIn.map(step => (
                    <div key={`${step.repository_id}/${step.object_type}`} className="contents">
                      <dt className="text-gray-500">{step.repository_name}</dt>
                      <dd>{approvedBy(open, step)}</dd>
                    </div>
                  ))}
                </dl>
                <p className="mt-2 text-xs text-gray-500">
                  Set under <Link to="/admin/tenant/approver-groups" className="text-indigo-700 underline">Approver groups</Link>.
                </p>
              </div>
            )}

            {open.kind === 'tenant' && (
              <div>
                <h3 className={heading}>People ({people.length})</h3>
                <PeopleList people={people} />
              </div>
            )}

            {open.kind === 'application' && (
              <div className="space-y-4">
                <h3 className={heading}>People{inTenants && inTenants.every(t => t.people) &&
                  ` (${inTenants.reduce((n, t) => n + (t.people?.length ?? 0), 0)})`}</h3>
                {!inTenants?.length && <p className="text-sm text-gray-500">{inTenants ? 'No tenant is in it.' : 'Not known.'}</p>}
                {inTenants?.map(t => (
                  <section key={t.id} aria-label={t.name}>
                    <h4 className="text-sm font-medium text-gray-700 mb-1">
                      {t.name}{t.people && <span className="font-normal text-gray-400"> ({t.people.length})</span>}
                      {t.name !== t.id && <span className="ml-2 font-mono font-normal text-xs text-gray-400">{t.id}</span>}
                    </h4>
                    {t.people ? <PeopleList people={t.people} />
                      : t.people === null ? <p className="text-sm text-amber-700">Its people couldn't be read.</p>
                        : <p className="text-sm text-gray-400">Loading…</p>}
                  </section>
                ))}
              </div>
            )}

            {isMade(open.kind) && (
              <div>
                <label htmlFor="group-name" className="block text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Name</label>
                <div className="flex gap-2">
                  <input id="group-name" value={rename} onChange={e => setRename(e.target.value)} className={input} />
                  <button onClick={() => void renameGroup()} className={secondary}
                    disabled={busy || !rename.trim() || rename.trim() === open.name}>Rename</button>
                </div>
              </div>
            )}

            {isMade(open.kind) && !open.repository_id && (
              <div className="rounded-md border border-amber-200 bg-amber-50 p-3 space-y-2 text-sm text-gray-700">
                <h3 className={heading}>Feature</h3>
                {choices.length === 0 ? (
                  <p>
                    It approves for more than one feature, so it can't be given one yet. Make an approver group for
                    one of them, set it under <Link to="/admin/tenant/approver-groups" className="text-indigo-700 underline">Approver groups</Link>,
                    then come back here.
                  </p>
                ) : (
                  <>
                    <p>
                      {open.kind === 'created'
                        ? 'It was made before groups had a feature, when a group could own only glossary terms. If it owns any, choose Glossary. Until you choose, nobody can be given it as a default group.'
                        : 'It was made before groups had a feature. Until you choose, it can\'t be set as an approver anywhere new.'}
                      {' '}It can't be changed later.
                    </p>
                    <div className="flex gap-2">
                      <select aria-label="Feature" value={feature} onChange={e => setFeature(e.target.value)}
                        className="flex-1 min-w-0 border border-gray-300 rounded-lg px-2 py-1.5 text-sm bg-white">
                        <option value="">Choose a feature…</option>
                        {choices.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
                      </select>
                      <button onClick={() => void chooseFeature()} disabled={busy || !feature} className={secondary}>Choose</button>
                    </div>
                  </>
                )}
              </div>
            )}

            {hasMembers(open.kind) && (
              <div>
                <h3 className={heading}>Members</h3>
                {membersOf(open.id).length === 0 ? (
                  <p className="text-sm text-gray-500">Nobody yet.</p>
                ) : (
                  <ul className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                    {membersOf(open.id).map(m => (
                      <li key={m.id} className="flex items-center justify-between px-3 py-2">
                        <div className="min-w-0">
                          <div className="text-sm text-gray-900 truncate">{m.user ? nameOf(m.user) : m.id}</div>
                          <div className="text-xs text-gray-400 truncate">
                            {m.user?.email}{m.id === open.person_id && <span className="ml-2 text-sky-700">whose it is</span>}
                            {memberships[m.id] && [memberships[m.id].default_group_id, ...Object.values(memberships[m.id].default_groups)].includes(open.id) && <span className="ml-2 text-indigo-600">default</span>}
                          </div>
                          {fromAnyTenant && (
                            <div className="text-xs text-gray-500 truncate">
                              {m.tenantId === tenantId ? 'Platform tenant' : tenantNames[m.tenantId] ?? m.tenantId}
                            </div>
                          )}
                        </div>
                        {m.id !== open.person_id && <button onClick={() => void removeMember(m)} disabled={busy}
                          className="text-xs text-red-600 hover:underline disabled:opacity-50">Remove</button>}
                      </li>
                    ))}
                  </ul>
                )}
                {fromAnyTenant && (
                  <div className="mt-4 space-y-2">
                    <TenantPicker orgs={orgs} value={from} onChange={setFrom}
                      className="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm" />
                  </div>
                )}
                <div className="flex gap-2 mt-3">
                  <select aria-label="Person to add" value={pick} onChange={e => setPick(e.target.value)}
                    disabled={fromAnyTenant && !from.tenant}
                    className="flex-1 min-w-0 border border-gray-300 rounded-lg px-2 py-1.5 text-sm">
                    <option value="">Add a person…</option>
                    {addable(open).map(u => <option key={u.id} value={u.id}>{nameOf(u)} ({u.email})</option>)}
                  </select>
                  <button onClick={() => void addMember()} disabled={busy || !pick} className={secondary}>Add</button>
                </div>
                {(fromAnyTenant ? candidates?.length === 0 : people.length === 0) && (
                  <p className="text-xs text-gray-400 mt-2">People appear here once they have signed in.</p>
                )}
              </div>
            )}

            {isMade(open.kind) && (
              <div>
                <h3 className={heading}>Delete</h3>
                {!deleting ? (
                  <button disabled={busy} className="px-3 py-1.5 text-sm text-red-700 border border-red-300 rounded-lg hover:bg-red-50 disabled:opacity-50"
                    onClick={() => { setDeleting(true); setSuccessor(successors[0]?.id ?? ''); setPanelError(null) }}>
                    Delete this group
                  </button>
                ) : (
                  <div className="space-y-3 text-sm text-gray-600">
                    <p>
                      {membersOf(open.id).length === 0 ? 'Nobody is in it.'
                        : `${membersOf(open.id).length === 1 ? '1 person leaves' : `${membersOf(open.id).length} people leave`} it.`}
                      {open.kind === 'created' && (featureOf(open)?.personal
                        ? ' What is shared with it waits for the approver of the group that takes over. If that is the whole tenant, it just stops being shared here.'
                        : ' It may still own items, so another group takes over from it.')}
                      {' '}This can't be undone.
                    </p>
                    {places.length > 0 && (
                      <div>
                        <p>{!approverTakesOver ? 'There is no other approver group to do this, so the graveyard does until you set another approver:'
                          : successors.length > 0 ? 'The group that takes over does this:'
                            : 'No other approver group can do all of this, since each is for one feature. Set another approver for each under Approver groups first:'}</p>
                        <ul className="list-disc pl-5">{places.map(p => <li key={p.what}>{p.what}</li>)}</ul>
                      </div>
                    )}
                    {(open.kind === 'created' || (approverTakesOver && successors.length > 0)) && (
                      <label className="block">
                        <span className="block text-gray-700 mb-1">Who takes over</span>
                        <select value={successor} onChange={e => setSuccessor(e.target.value)}
                          className="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm">
                          {successors.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                        </select>
                      </label>
                    )}
                    <div className="flex gap-2">
                      <button onClick={() => void deleteGroup()} disabled={busy || !successor}
                        className="px-3 py-1.5 text-sm bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50">
                        {busy ? 'Deleting…' : 'Delete'}
                      </button>
                      <button onClick={() => { setDeleting(false); setPanelError(null) }} disabled={busy} className={secondary}>Cancel</button>
                    </div>
                  </div>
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
              <fieldset>
                <legend className="block text-sm font-medium text-gray-700 mb-1">Feature</legend>
                {FEATURES.map(f => (
                  <label key={f.id} className="flex items-center gap-2 py-1 text-sm font-medium text-gray-900">
                    <input type="radio" name="new-group-feature" required checked={newFeature === f.id}
                      onChange={() => setNewFeature(f.id)} />
                    {f.name}
                  </label>
                ))}
              </fieldset>
              <fieldset>
                <legend className="block text-sm font-medium text-gray-700 mb-1">Kind</legend>
                {MADE_KINDS.map(({ kind, means }) => (
                  <label key={kind} className="flex items-start gap-2 py-1 text-sm">
                    <input type="radio" name="new-group-kind" className="mt-1" checked={newKind === kind}
                      onChange={() => setNewKind(kind)} />
                    <span><span className="font-medium text-gray-900">{KIND_LABEL[kind]}</span>
                      <span className="block text-gray-500">{means}</span></span>
                  </label>
                ))}
                <p className="text-xs text-gray-400">Neither the feature nor the kind can be changed later.</p>
              </fieldset>
              <div className="flex justify-end gap-3 pt-2">
                <button type="button" onClick={() => setCreating(false)} className={secondary}>Cancel</button>
                <button type="submit" disabled={busy || !newName.trim() || !newFeature} className={primary}>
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
