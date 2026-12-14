// Edit a tenant: its name and its identity providers.
import { useEffect, useState } from 'react'
import { idpsApi } from '../api/idps'
import { tenantsApi } from '../api/tenants'
import type { Tenant } from '../api/types'
import { CodesToGive, IdpList, entryOf, newEntry, ready, saveIdps, type IdpEntry } from './TenantIdps'

export default function EditTenant({ tenant, onChange, onClose }: {
  tenant: Tenant
  /** Something about the tenant was saved. */
  onChange: () => void
  onClose: () => void
}) {
  const [displayName, setDisplayName] = useState(tenant.display_name)
  const [idps, setIdps] = useState<IdpEntry[] | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [codes, setCodes] = useState<string[]>([])
  const tenantId = tenant.tenant_id

  useEffect(() => {
    let live = true
    idpsApi.list(tenantId).then(
      all => { if (live) setIdps(all.length > 0 ? all.map(entryOf) : [newEntry()]) },
      (e: unknown) => { if (live) setError(`Its identity providers could not be read: ${e instanceof Error ? e.message : 'failed'}`) },
    )
    return () => { live = false }
  }, [tenantId])

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true); setError(null)
    try {
      await tenantsApi.update(tenantId, { display_name: displayName })
      const toGive = await saveIdps(tenantId, idps ?? [])
      onChange()
      if (toGive.length > 0) setCodes(toGive)
      else onClose()
    } catch (e: unknown) { setError(e instanceof Error ? e.message : 'Failed') } finally { setSaving(false) }
  }

  if (codes.length > 0) return <CodesToGive title={`${displayName} was saved`} codes={codes} onClose={onClose} />

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div role="dialog" aria-labelledby="edit-title" className="bg-white rounded-xl shadow-xl w-full max-w-md p-6 max-h-[90vh] overflow-y-auto">
        <h2 id="edit-title" className="text-lg font-semibold text-gray-900 mb-1">Edit Tenant</h2>
        <p className="text-xs font-mono text-gray-400 mb-4">{tenantId}</p>
        {error && <div role="alert" className="mb-3 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}
        <form onSubmit={save} className="space-y-4">
          <div>
            <label htmlFor="edit-dn" className="block text-sm font-medium text-gray-700 mb-1">Display Name</label>
            <input id="edit-dn" type="text" required value={displayName}
              onChange={e => setDisplayName(e.target.value)}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
          </div>
          {idps && (
            <IdpList prefix="edit" entries={idps} tenantId={tenantId} withRolesClaim onConnectionChange={onChange}
              setEntries={fn => setIdps(all => all && fn(all))} />
          )}
          <div className="flex justify-end gap-3 pt-2">
            <button type="button" onClick={onClose} className="px-4 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50">Cancel</button>
            <button type="submit" disabled={saving || !idps?.every(ready)} className="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50">
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
