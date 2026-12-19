import { useEffect, useMemo, useState } from 'react'
import { organizationsApi } from '../api/organizations'
import { tenantsApi } from '../api/tenants'
import { usersApi } from '../api/users'
import { errorText, sharingAvailable } from '../api/shared'
import { glossaryApi, POINT_LABEL, POINTS, type Appointment, type Point } from '../api/glossary'
import type { Organization, Tenant, User } from '../api/types'
import { usePorthContext } from '../context/PorthContext'
import { PERMISSIONS } from '../constants'

// The glossary's approvers, for a platform admin (PORTH-722). A term is added to the
// shared glossary through three approval points: its tenant, its organisation, every
// tenant. Tenant admins appoint their own tenant's approvers; this page appoints the
// organisation's and every tenant's, and shows everyone appointed anywhere.

const btn = 'rounded-md px-2.5 py-1 text-xs font-medium ring-1 ring-inset ring-gray-300 hover:bg-gray-50 disabled:opacity-40'

const EXPLAIN: Record<Point, string> = {
  tenant: 'approves terms written in their own tenant (appointed by that tenant\'s admin)',
  organisation: 'approves terms for every tenant of their organisation',
  everyone: 'approves terms for every tenant: the shared glossary',
}

// The permission that lets someone appoint at each point (permissions.json, the
// glossary repository's tributaries).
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
  // the form shows without waiting on the sharing service (a cold start there costs
  // seconds). The sharing service still decides every appointment.
  const { currentUser } = usePorthContext()
  const perms = currentUser?.permissions ?? []
  const appoints = POINTS.filter(p => perms.includes(APPOINT[p]))
  const [rows, setRows] = useState<Appointment[]>([])
  const [orgs, setOrgs] = useState<Organization[]>([])
  const [tenants, setTenants] = useState<Tenant[]>([])
  // People by tenant, loaded as the screen needs them.
  const [people, setPeople] = useState<Record<string, User[]>>({})
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState<{ point: Point | ''; org: string; tenant: string; user: string }>({ point: '', org: '', tenant: '', user: '' })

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
  useEffect(() => { if (form.tenant) peopleOf(form.org, form.tenant) }, [form.tenant])

  const who = (r: Appointment) => {
    const u = people[r.tenant_id]?.find(p => p.id === r.user_id)
    return u ? `${nameOf(u)} (${u.email})` : r.user_id
  }
  const tenantName = (id: string) => tenants.find(t => t.tenant_id === id)?.display_name ?? id
  const orgName = (id?: string | null) => orgs.find(o => o.id === id)?.name ?? id ?? ''
  // Porth keeps an organisation once its last tenant leaves (it has no delete), so
  // offer only those with an active tenant to appoint from.
  const orgsWithTenants = orgs.filter(o => tenants.some(t => t.org_id === o.id))

  const choices = useMemo(() => (people[form.tenant] ?? []).filter(
    u => !rows.some(r => r.point === form.point && r.tenant_id === form.tenant && r.user_id === u.id),
  ), [people, form, rows])

  if (!sharingAvailable()) {
    return <p className="text-sm text-gray-400">The glossary's approvers need the tenant API hosts.</p>
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Glossary approvers</h1>
        <p className="text-sm text-gray-500">A term reaches more readers each time an approver at the next point accepts it. Each point needs at least one approver, and keeps its last one.</p>
      </div>
      {error && <div className="rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</div>}

      {POINTS.map(point => {
        const here = rows.filter(r => r.point === point)
        return (
          <section key={point} className="rounded-lg border border-gray-200 bg-white p-4">
            <h2 className="font-medium">For {POINT_LABEL[point]}</h2>
            <p className="text-xs text-gray-500">An approver here {EXPLAIN[point]}.</p>
            <table className="mt-2 w-full text-sm">
              <tbody className="divide-y divide-gray-100">
                {here.map(r => (
                  <tr key={`${r.tenant_id}/${r.user_id}`}>
                    <td className="py-1.5">{who(r)}</td>
                    <td className="py-1.5 text-gray-500">{tenantName(r.tenant_id)}</td>
                    <td className="py-1.5 text-gray-500">{orgName(r.organization_id)}</td>
                    <td className="py-1.5 text-right">
                      {appoints.includes(point) && <button className={btn} onClick={() => glossaryApi.endAppointment(r).then(load).catch(fail)}>Remove</button>}
                    </td>
                  </tr>
                ))}
                {here.length === 0 && <tr><td className="py-1.5 text-gray-500">Nobody yet.</td></tr>}
              </tbody>
            </table>
          </section>
        )
      })}

      {appoints.length > 0 && (
        <form className="space-y-2 rounded-lg border border-gray-200 bg-white p-4" onSubmit={e => {
          e.preventDefault()
          if (!form.point) return
          glossaryApi.appoint({ point: form.point, tenant_id: form.tenant, user_id: form.user, organization_id: form.org || null })
            .then(() => { setForm(f => ({ ...f, user: '' })); load() }).catch(fail)
        }}>
          <h2 className="font-medium">Appoint an approver</h2>
          <div className="flex flex-wrap gap-2">
            <select aria-label="Point" value={form.point} onChange={e => setForm({ ...form, point: e.target.value as Point, user: '' })} className="rounded-md border-gray-300 text-sm">
              <option value="">For…</option>
              {appoints.map(p => <option key={p} value={p}>{POINT_LABEL[p]}</option>)}
            </select>
            <select aria-label="Organisation" value={form.org} onChange={e => setForm({ ...form, org: e.target.value, tenant: '', user: '' })} className="rounded-md border-gray-300 text-sm">
              <option value="">Organisation…</option>
              {orgsWithTenants.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
            <select aria-label="Tenant" value={form.tenant} disabled={!form.org} onChange={e => setForm({ ...form, tenant: e.target.value, user: '' })} className="rounded-md border-gray-300 text-sm">
              <option value="">Tenant…</option>
              {tenants.filter(t => t.org_id === form.org).map(t => <option key={t.tenant_id} value={t.tenant_id}>{t.display_name}</option>)}
            </select>
            <select aria-label="Person" value={form.user} disabled={!form.tenant} onChange={e => setForm({ ...form, user: e.target.value })} className="rounded-md border-gray-300 text-sm">
              <option value="">{form.tenant && people[form.tenant] && !choices.length ? 'Nobody left to appoint' : 'Person…'}</option>
              {choices.map(u => <option key={u.id} value={u.id}>{nameOf(u)} ({u.email})</option>)}
            </select>
            <button type="submit" className={btn} disabled={!form.point || !form.tenant || !form.user}>Appoint</button>
          </div>
          {form.point === 'organisation' && <p className="text-xs text-gray-500">They approve for every tenant of {orgName(form.org) || 'the organisation you pick'}.</p>}
        </form>
      )}
    </div>
  )
}
