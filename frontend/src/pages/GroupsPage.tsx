// PORTH-763 — a tenant's groups, their members, and each person's default group.
//
// A group is the only holder of rights on an object in a shared repository (the
// glossary, invoice templates). It never carries permissions: those stay on roles.
// Porth manages a tenant's groups only from inside that tenant, so this screen is
// always about the signed-in admin's own tenant - the platform tenant for a
// platform admin, whose only group with members is the graveyard.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { usePorthContext } from '../context/PorthContext'
import { groupsApi } from '../api/groups'
import { usersApi } from '../api/users'
import { errorText } from '../api/shared'
import type { Group, GroupKind, User, UserGroups } from '../api/types'

const KIND_LABEL: Record<GroupKind, string> = {
  created: 'Created',
  tenant: 'Whole tenant',
  organisation: 'Whole organisation',
  everyone: 'Everyone',
  graveyard: 'Graveyard',
}

const KIND_MEANS: Record<GroupKind, string> = {
  created: 'Its members are the people added to it here.',
  tenant: 'Everyone in this tenant. It is each person\'s default group until one is set, '
    + 'and a new object goes to it when its creator is in no group.',
  organisation: 'Every user of every tenant in this tenant\'s organisation.',
  everyone: 'Every user of every tenant.',
  graveyard: 'Holds objects left behind when their tenant is deleted. Its members are the '
    + 'platform operators who look after them.',
}

/** Only these have members stored; the others follow from a person's tenant and organisation. */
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

  const [groups, setGroups] = useState<Group[]>([])
  const [people, setPeople] = useState<User[]>([])
  const [memberships, setMemberships] = useState<Record<string, UserGroups>>({})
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
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }, [self, tenantId])

  useEffect(() => { void load() }, [load])

  const byId = useMemo(() => Object.fromEntries(groups.map(g => [g.id, g])), [groups])
  const membersOf = useCallback((groupId: string) =>
    people.filter(u => memberships[u.id]?.groups.includes(groupId)), [people, memberships])
  const wholeTenant = groups.find(g => g.kind === 'tenant')
  const open = openId ? byId[openId] : undefined

  function openGroup(g: Group) {
    setOpenId(g.id)
    setRename(g.name)
    setPick('')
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
    await groupsApi.addMember(tenantId, open.id, pick)
    await membershipOf(pick)
    setPick('')
  })

  const removeMember = (userId: string) => act(async () => {
    if (!open) return
    await groupsApi.removeMember(tenantId, open.id, userId)
    await membershipOf(userId)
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
    if (!hasMembers(g.kind)) return <span className="text-gray-400">implied</span>
    const n = membersOf(g.id).length
    return <span className="text-gray-700">{n === 1 ? '1 person' : `${n} people`}</span>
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
              {groups.map(g => (
                <tr key={g.id} onClick={() => openGroup(g)}
                  className={`cursor-pointer hover:bg-indigo-50 transition-colors ${openId === g.id ? 'bg-indigo-50' : ''}`}>
                  <td className="px-4 py-3 font-medium text-gray-900">{g.name}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${
                      g.built_in ? 'bg-gray-100 text-gray-600' : 'bg-indigo-100 text-indigo-700'}`}>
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
            <p className="text-sm text-gray-600">{KIND_MEANS[open.kind]}</p>

            {!open.built_in && (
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
                    {membersOf(open.id).map(u => (
                      <li key={u.id} className="flex items-center justify-between px-3 py-2">
                        <div className="min-w-0">
                          <div className="text-sm text-gray-900 truncate">{nameOf(u)}</div>
                          <div className="text-xs text-gray-400 truncate">
                            {u.email}
                            {memberships[u.id]?.default_group_id === open.id && <span className="ml-2 text-indigo-600">default</span>}
                          </div>
                        </div>
                        <button onClick={() => void removeMember(u.id)} disabled={busy}
                          className="text-xs text-red-600 hover:underline disabled:opacity-50">Remove</button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex gap-2 mt-3">
                  <select aria-label="Person to add" value={pick} onChange={e => setPick(e.target.value)}
                    className="flex-1 border border-gray-300 rounded-lg px-2 py-1.5 text-sm">
                    <option value="">Add a person…</option>
                    {people.filter(u => u.status === 'active' && !memberships[u.id]?.groups.includes(open.id))
                      .map(u => <option key={u.id} value={u.id}>{nameOf(u)}</option>)}
                  </select>
                  <button onClick={() => void addMember()} disabled={busy || !pick} className={secondary}>Add</button>
                </div>
                {people.length === 0 && (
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
