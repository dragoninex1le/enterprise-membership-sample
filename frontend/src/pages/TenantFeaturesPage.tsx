// One tenant's features, as a platform admin turns them on and off (Porth's
// /tenants/{id}/features). A feature's permissions count for the tenant's roles only while it is
// on. Porth caches a tenant's directory record for up to five minutes, so a change reaches users
// at their first sign-in after that.
import { useCallback, useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { featuresApi, type TenantFeature } from '../api/settings'

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export default function TenantFeaturesPage() {
  const { tenantId = '' } = useParams()
  const [features, setFeatures] = useState<TenantFeature[]>([])
  const [loading, setLoading] = useState(true)
  const [working, setWorking] = useState<string | null>(null)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(
    () =>
      featuresApi
        .list(tenantId)
        .then(setFeatures)
        .catch(e => setMessage({ ok: false, text: messageOf(e) }))
        .finally(() => setLoading(false)),
    [tenantId],
  )

  useEffect(() => {
    setLoading(true)
    setMessage(null)
    void load()
  }, [load])

  const toggle = async (f: TenantFeature) => {
    setWorking(f.id)
    setMessage(null)
    try {
      if (f.enabled) await featuresApi.disable(tenantId, f.id)
      else await featuresApi.enable(tenantId, f.id)
      await load()
      setMessage({
        ok: true,
        text: `${f.display_name} is ${f.enabled ? 'off' : 'on'} for ${tenantId}. Its users see the change when they next sign in, up to five minutes from now.`,
      })
    } catch (e) {
      setMessage({ ok: false, text: messageOf(e) })
    } finally {
      setWorking(null)
    }
  }

  return (
    <div>
      {message && (
        <div
          role="status"
          className={`mb-4 rounded-md border px-4 py-3 text-sm ${message.ok ? 'border-green-200 bg-green-50 text-green-800' : 'border-red-200 bg-red-50 text-red-700'}`}
        >
          {message.text}
        </div>
      )}
      {loading ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : features.length === 0 ? (
        <p className="text-sm text-gray-500">This environment declares no features.</p>
      ) : (
        <ul className="space-y-3" aria-label="Features">
          {features.map(f => (
            <li key={f.id} className="flex items-start justify-between rounded-lg border border-gray-200 bg-white p-4">
              <div>
                <p className="font-medium text-gray-900">
                  {f.display_name}
                  <span className={`ml-2 rounded px-1.5 py-0.5 text-xs ${f.enabled ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-600'}`}>
                    {f.enabled ? 'on' : 'off'}
                  </span>
                </p>
                <p className="text-xs font-mono text-gray-400">{f.id}</p>
                {f.description && <p className="mt-1 text-sm text-gray-600">{f.description}</p>}
                {f.permissions.length > 0 && (
                  <p className="mt-1 text-xs text-gray-500">
                    Permissions: <span className="font-mono">{f.permissions.join(', ')}</span>
                  </p>
                )}
              </div>
              <button
                className={`ml-4 shrink-0 rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-50 ${f.enabled ? 'border border-gray-300 text-gray-700' : 'bg-indigo-600 text-white'}`}
                disabled={working !== null}
                onClick={() => toggle(f)}
              >
                {working === f.id ? '…' : f.enabled ? 'Turn off' : 'Turn on'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
