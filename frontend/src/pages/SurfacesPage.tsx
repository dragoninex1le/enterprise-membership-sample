// The surfaces of EMS, for a platform admin: the ways in, what somebody can do by each, and the
// hatches it accepts. EMS's deployment says what those are (deploy/sample-app/permissions.json);
// what can be changed here is whether an identity provider is on, for every tenant at once.
// One tenant's own hatches are on its page (TenantHatchesPage.tsx).
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { surfacesApi } from '../api/surfaces'
import type { Surface, SurfaceHatch } from '../api/types'
import { protocolLabel } from '../components/IdpFields'
import { PLATFORM_TENANT_ID, tenantPagePath } from '../hooks/useManagedTenant'

function nameOf({ source, name }: SurfaceHatch): string {
  if (source === 'identity-provider') return protocolLabel(name ?? undefined)
  return source === 'connector' ? `${name} connector` : 'Script credential'
}

export default function SurfacesPage() {
  const [surfaces, setSurfaces] = useState<Surface[] | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const run = useCallback(async (change?: () => Promise<unknown>) => {
    setBusy(true); setProblem(null)
    try {
      await change?.()
      setSurfaces(await surfacesApi.list())
    } catch (e: unknown) { setProblem(e instanceof Error ? e.message : 'Failed') } finally { setBusy(false) }
  }, [])
  useEffect(() => { run() }, [run])

  function flip(surface: Surface, hatch: SurfaceHatch) {
    const label = nameOf(hatch)
    const who = hatch.tenants?.length
      ? `Nobody in ${hatch.tenants.join(', ')} will be able to sign in with it. Their settings are kept.`
      : 'No tenant uses it now, and none can be given it until you turn it on again.'
    if (hatch.on && !window.confirm(`Turn off ${label} on ${surface.display_name}, for every tenant?\n\n${who}`)) return
    run(() => surfacesApi.switchHatch(surface.id, hatch.hatch, !hatch.on))
  }

  return (
    <div>
      <h1 className="text-2xl font-bold text-gray-900">Surfaces</h1>
      <p className="mt-1 mb-6 max-w-3xl text-sm text-gray-500">
        A surface is a way in to EMS. Its hatches are what people can sign in with there. Turning one off
        applies to every tenant in this environment, and takes up to a minute.
      </p>
      {problem && <div role="alert" className="mb-4 rounded-md bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">{problem}</div>}
      {!surfaces && !problem && <p role="status" className="text-sm text-gray-500">Loading…</p>}
      <div className="space-y-6">
        {surfaces?.map(surface => (
          <section key={surface.id} aria-label={surface.display_name} className="bg-white border border-gray-200 rounded-lg">
            <div className="px-4 py-3 border-b border-gray-200">
              <h2 className="text-lg font-semibold text-gray-900">{surface.display_name}</h2>
              <p className="text-xs font-mono text-gray-400">{surface.id}</p>
              <Permissions surface={surface} />
              {surface.mcp_sign_in && (
                <p className="mt-1 text-sm text-gray-500">AI assistants (MCP) sign in here, through the tenant's identity provider on it, or its main one if it has none.</p>
              )}
              {surface.max_identity_providers !== null && (
                <p className="mt-1 text-sm text-gray-500">Most identity providers a tenant can have here: {surface.max_identity_providers}.</p>
              )}
              {surface.min_identity_providers !== null && (
                <p className="mt-1 text-sm text-gray-500">Fewest a tenant must keep turned on here: {surface.min_identity_providers}.</p>
              )}
            </div>
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-gray-500 uppercase tracking-wide">
                <tr>
                  <th className="px-4 py-2 w-1/4">Hatch</th>
                  <th className="px-4 py-2">Tenants using it</th>
                  <th className="px-4 py-2 w-24">On</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {surface.hatches.map(hatch => (
                  <tr key={hatch.hatch}>
                    <td className="px-4 py-3 align-top font-medium text-gray-900">
                      {nameOf(hatch)}
                      {hatch.requires.length > 0 && (
                        <p className="text-xs font-normal text-gray-500">Requires: {hatch.requires.join(', ').replace(/_/g, ' ')}</p>
                      )}
                    </td>
                    <td className="px-4 py-3 align-top text-gray-600">
                      <Tenants ids={hatch.tenants} />
                      {hatch.stays_on && <p className="mt-1 text-xs text-gray-500">Can't be turned off: {hatch.stays_on}.</p>}
                    </td>
                    <td className="px-4 py-3 align-top">
                      <button type="button" role="switch" aria-checked={hatch.on} aria-label={`${nameOf(hatch)} on ${surface.display_name}`}
                        data-prawfid={`surfaces.${surface.id}.${hatch.hatch}`}
                        disabled={busy || hatch.stays_on !== null} onClick={() => flip(surface, hatch)}
                        className={`inline-flex h-5 w-9 items-center rounded-full transition-colors disabled:opacity-50 ${hatch.on ? 'bg-indigo-600' : 'bg-gray-300'}`}>
                        <span className={`h-4 w-4 rounded-full bg-white transition-transform ${hatch.on ? 'translate-x-4' : 'translate-x-0.5'}`} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
      </div>
    </div>
  )
}

/** What somebody who comes in by it can be given. Porth's own are counted: they are the same everywhere. */
function Permissions({ surface }: { surface: Surface }) {
  const extra = surface.porth_permissions.length
  return (
    <p className="mt-2 text-sm text-gray-600">
      {surface.permissions.map(p => p.display_name).join(', ')}
      {extra > 0 && <span className="text-gray-400" title={surface.porth_permissions.map(p => p.display_name).join(', ')}>
        {surface.permissions.length > 0 && ', '}and Porth's own {extra} for managing tenants, users and roles
      </span>}
    </p>
  )
}

function Tenants({ ids }: { ids: string[] | null }) {
  if (ids === null) return <span className="text-gray-400">Not known</span>
  if (ids.length === 0) return <span className="text-gray-400">None</span>
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1">
      {ids.map(id => (
        <li key={id} className="font-mono text-xs">
          {id === PLATFORM_TENANT_ID ? id : <Link to={tenantPagePath(id, 'hatches')} className="text-indigo-600 hover:underline">{id}</Link>}
        </li>
      ))}
    </ul>
  )
}
