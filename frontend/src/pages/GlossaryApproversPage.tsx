import { useEffect, useState } from 'react'
import { organizationsApi } from '../api/organizations'
import { tenantsApi } from '../api/tenants'
import { usersApi } from '../api/users'
import { errorText, sharingAvailable } from '../api/shared'
import { glossaryApi, POINT_LABEL, POINTS, type Appointment, type Point } from '../api/glossary'
import type { Organization, Tenant, User } from '../api/types'
import { usePorthContext } from '../context/PorthContext'
import { PERMISSIONS } from '../constants'

// The glossary's approvers, for a platform admin (PORTH-722, PORTH-758). A term is
// added to the shared glossary through the repository's three tributaries, in order:
// its tenant, its organisation, every tenant (permissions.json, repository "glossary").
// Each tributary has its own section, listing its approvers. A section appoints
// where this person holds the tributary's appoint permission: a tenant's approver from
// that tenant, an organisation's from its tenants, and every tenant's from any tenant.
// A tenant admin appoints the tenant and organisation approvers (both tenant-admin
// permissions) on their Glossary page; a platform admin the every-tenant ones here.

const btn = 'rounded-md px-2.5 py-1 text-xs font-medium ring-1 ring-inset ring-gray-300 hover:bg-gray-50 disabled:opacity-40'
const pick = 'rounded-md border-gray-300 text-sm'

const EXPLAIN: Record<Point, string> = {
  tenant: 'A term starts here. An approver for a tenant accepts terms written in that tenant, for that tenant\'s readers.',
  organisation: 'Next, an approver for an organisation accepts a term its tenant approved, for every tenant of the organisation.',
  everyone: 'Last, an approver for every tenant accepts a term its organisation approved, into the shared glossary.',
}

// The permission that lets someone appoint at each tributary (its appoint_permission).
const APPOINT: Record<Point, string> = {
  tenant: PERMISSIONS.GLOSSARY_APPOINT_TENANT,
  organisation: PERMISSIONS.GLOSSARY_APPOINT_ORGANISATION,
  everyone: PERMISSIONS.GLOSSARY_APPOINT_EVERYONE,
}

function nameOf(u: User): string {
  return u.display_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email
}

export default function GlossaryApproversPage() {
  // Where this person may appoint, from the permissions the app already holds, so
  // the sections show without waiting on the sharing service (a cold start there
  // costs seconds). The sharing service still decides every appointment.
  const { currentUser } = usePorthContext()
  const perms = currentUser?.permissions ?? []
  const appoints = POINTS.filter(p => perms.includes(APPOINT[p]))
  const [rows, setRows] = useState<Appointment[]>([])
  const [orgs, setOrgs] = useState<Organization[]>([])
  const [tenants, setTenants] = useState<Tenant[]>([])
  // People by tenant, loaded as the screen needs them.
  const [people, setPeople] = useState<Record<string, User[]>>({})
  const [error, setError] = useState<string | null>(null)

  const fail = (err: unknown) => setError(errorText(err))

  function load() {
    setError(null)
    glossaryApi.appointments().then(setRows).catch(fail)
  }

  useEffect(() => {
    if (!sharingAvailable()) return
    load()
    organizationsApi.list().then(async os => {
      setOrgs(os)
      const ts = (await Promise.all(os.map(o => tenantsApi.listByOrg(o.id).catch(() => [] as Tenant[])))).flat()
      setTenants(ts.filter(t => t.status === 'active'))
    }).catch(fail)
  }, [])

  function peopleOf(orgId: string | null | undefined, tenantId: string) {
    if (!orgId || people[tenantId]) return
    usersApi.listByTenant(orgId, tenantId)
      .then(us => setPeople(p => ({ ...p, [tenantId]: us.filter(u => u.status === 'active').sort((a, b) => nameOf(a).localeCompare(nameOf(b))) })))
      .catch(() => setPeople(p => ({ ...p, [tenantId]: [] })))
  }

  // Names for everyone listed.
  useEffect(() => {
    for (const r of rows) peopleOf(r.organization_id ?? tenants.find(t => t.tenant_id === r.tenant_id)?.org_id, r.tenant_id)
  }, [rows, tenants])

  const who = (r: Appointment) => {
    const u = people[r.tenant_id]?.find(p => p.id === r.user_id)
    return u ? `${nameOf(u)} (${u.email})` : r.user_id
  }
  const tenantName = (id: string) => tenants.find(t => t.tenant_id === id)?.display_name ?? id
  const orgName = (id?: string | null) => orgs.find(o => o.id === id)?.name ?? id ?? ''

  if (!sharingAvailable()) {
    return <p className="text-sm text-gray-400">The glossary's approvers need the tenant API hosts.</p>
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Glossary approvers</h1>
        <p className="text-sm text-gray-500">A term reaches more readers each time an approver at the next step accepts it. Each step needs at least one approver, and keeps its last one.</p>
      </div>
      {error && <div className="rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</div>}

      {POINTS.map((point, i) => {
        const here = rows.filter(r => r.point === point)
        const canAppoint = appoints.includes(point)
        return (
          <section key={point} className="rounded-lg border border-gray-200 bg-white p-4">
            <h2 className="font-medium">{i + 1}. For {POINT_LABEL[point]}</h2>
            <p className="text-xs text-gray-500">{EXPLAIN[point]}</p>
            <table className="mt-2 w-full text-sm">
              <tbody className="divide-y divide-gray-100">
                {here.map(r => (
                  <tr key={`${r.tenant_id}/${r.user_id}`}>
                    {point === 'organisation' && <td className="py-1.5 font-medium">{orgName(r.organization_id)}</td>}
                    {point === 'tenant' && <td className="py-1.5 font-medium">{tenantName(r.tenant_id)}</td>}
                    <td className="py-1.5">{who(r)}</td>
                    {point !== 'tenant' && <td className="py-1.5 text-gray-500">from {tenantName(r.tenant_id)}</td>}
                    <td className="py-1.5 text-right">
                      {canAppoint && <button className={btn} onClick={() => glossaryApi.endAppointment(r).then(load).catch(fail)}>Remove</button>}
                    </td>
                  </tr>
                ))}
                {here.length === 0 && <tr><td className="py-1.5 text-gray-500">Nobody yet: terms stop before this step.</td></tr>}
              </tbody>
            </table>
            {!canAppoint && (
              <p className="mt-2 text-xs text-gray-500">Each tenant's admin appoints these, on their Glossary page.</p>
            )}
            {canAppoint && (
              <AppointHere point={point} orgs={orgs} tenants={tenants} people={people} rows={rows}
                loadPeople={peopleOf} orgName={orgName}
                onAppoint={body => glossaryApi.appoint({ point, ...body }).then(load).catch(fail)} />
            )}
          </section>
        )
      })}
    </div>
  )
}

// Appointing at one tributary, under its own section. What you choose follows what the
// step means: for a tenant, the tenant and then one of its people; for an organisation,
// the organisation and then anyone from its tenants; for every tenant, anyone at all.
function AppointHere({ point, orgs, tenants, people, rows, loadPeople, orgName, onAppoint }: {
  point: Point
  orgs: Organization[]
  tenants: Tenant[]
  people: Record<string, User[]>
  rows: Appointment[]
  loadPeople: (orgId: string | null | undefined, tenantId: string) => void
  orgName: (id?: string | null) => string
  onAppoint: (body: { tenant_id: string; user_id: string; organization_id: string | null }) => Promise<unknown>
}) {
  const [open, setOpen] = useState(false)
  const [scope, setScope] = useState('') // a tenant id (tenant step) or organisation id (organisation step)
  const [person, setPerson] = useState('') // "tenant_id/user_id"

  // The tenants whose people may be appointed here.
  const from = point === 'tenant' ? tenants.filter(t => t.tenant_id === scope)
    : point === 'organisation' ? tenants.filter(t => t.org_id === scope)
    : tenants

  useEffect(() => {
    if (open) for (const t of from) loadPeople(t.org_id, t.tenant_id)
  }, [open, scope, tenants.length])

  const loading = from.some(t => !people[t.tenant_id])
  const choices = from.flatMap(t => (people[t.tenant_id] ?? [])
    .filter(u => !rows.some(r => r.point === point && r.tenant_id === t.tenant_id && r.user_id === u.id))
    .map(u => ({ key: `${t.tenant_id}/${u.id}`, tenant: t, user: u })))

  // Porth keeps an organisation once its last tenant leaves (it has no delete), so
  // offer only those with an active tenant to appoint from.
  const orgsWithTenants = orgs.filter(o => tenants.some(t => t.org_id === o.id))

  if (!open) {
    return <button className={`${btn} mt-3`} onClick={() => setOpen(true)}>Appoint an approver for {POINT_LABEL[point]}</button>
  }

  const chosen = choices.find(c => c.key === person)
  const needsScope = point !== 'everyone'
  return (
    <form className="mt-3 flex flex-wrap items-center gap-2 border-t border-gray-100 pt-3" onSubmit={e => {
      e.preventDefault()
      if (!chosen) return
      onAppoint({
        tenant_id: chosen.tenant.tenant_id,
        user_id: chosen.user.id,
        organization_id: point === 'organisation' ? scope : chosen.tenant.org_id ?? null,
      }).then(() => setPerson(''))
    }}>
      {point === 'tenant' && (
        <select aria-label="Tenant" value={scope} onChange={e => { setScope(e.target.value); setPerson('') }} className={pick}>
          <option value="">Which tenant…</option>
          {tenants.map(t => <option key={t.tenant_id} value={t.tenant_id}>{t.display_name} ({orgName(t.org_id)})</option>)}
        </select>
      )}
      {point === 'organisation' && (
        <select aria-label="Organisation" value={scope} onChange={e => { setScope(e.target.value); setPerson('') }} className={pick}>
          <option value="">Which organisation…</option>
          {orgsWithTenants.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
      )}
      <select aria-label="Person" value={person} disabled={needsScope && !scope} onChange={e => setPerson(e.target.value)} className={pick}>
        <option value="">{needsScope && !scope ? 'Who…' : loading ? 'Loading people…' : choices.length ? 'Who…' : 'Nobody left to appoint'}</option>
        {choices.map(c => (
          <option key={c.key} value={c.key}>
            {nameOf(c.user)} ({c.user.email}){point === 'tenant' ? '' : ` · ${c.tenant.display_name}`}
          </option>
        ))}
      </select>
      <button type="submit" className={btn} disabled={!chosen}>Appoint</button>
      <button type="button" className={btn} onClick={() => { setOpen(false); setScope(''); setPerson('') }}>Cancel</button>
    </form>
  )
}
