// Tenant settings — this tenant's own key/value store, on Porth's tenant settings
// (lambdas/sample_app/routers/settings.py). A value marked sensitive is sealed under the
// tenant's own data key: the list shows it masked, and Reveal reads that one key back open.
//
// Behind the `tenant-settings` feature: until a platform admin turns it on for the tenant,
// nobody here holds settings.read or settings.write, whatever their role says, and this page
// says so instead of showing an error.
import { useCallback, useEffect, useState } from 'react'
import { usePorthContext } from '../context/PorthContext'
import { useHasRole } from '../hooks/useRoles'
import { PERMISSIONS, PLATFORM_ADMIN } from '../constants'
import { settingsApi, type TenantSetting } from '../api/settings'

const card = 'rounded-lg border border-gray-200 bg-white p-5 mb-6'
const field = 'rounded-md border border-gray-300 px-3 py-1.5 text-sm'
const primary = 'rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50'

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** A value as typed: JSON when it parses (numbers, true/false, objects), the text itself otherwise. */
function parseValue(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function showValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

export default function SettingsPage() {
  const { currentUser } = usePorthContext()
  const isPlatformAdmin = useHasRole(PLATFORM_ADMIN)
  const canRead = currentUser?.permissions?.includes(PERMISSIONS.SETTINGS_READ) ?? false
  const canWrite = currentUser?.permissions?.includes(PERMISSIONS.SETTINGS_WRITE) ?? false

  const [settings, setSettings] = useState<TenantSetting[]>([])
  const [revealed, setRevealed] = useState<Record<string, unknown>>({})
  const [loading, setLoading] = useState(true)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [working, setWorking] = useState(false)
  const [key, setKey] = useState('')
  const [value, setValue] = useState('')
  const [sensitive, setSensitive] = useState(false)

  const load = useCallback(
    () =>
      settingsApi
        .list()
        .then(all => setSettings([...all].sort((a, b) => a.key.localeCompare(b.key))))
        .catch(e => setMessage({ ok: false, text: messageOf(e) }))
        .finally(() => setLoading(false)),
    [],
  )

  useEffect(() => {
    if (canRead) void load()
    else setLoading(false)
  }, [canRead, load])

  if (isPlatformAdmin) {
    return (
      <div className={card}>
        <h1 className="text-xl font-semibold">Tenant settings</h1>
        <p className="mt-2 text-sm text-gray-600">
          A tenant's settings are its own: only that tenant's users read or change them. A platform admin turns the
          Tenant settings feature on or off from the tenant's Features tab.
        </p>
      </div>
    )
  }

  if (!canRead) {
    return (
      <div className={card}>
        <h1 className="text-xl font-semibold">Tenant settings</h1>
        <p className="mt-2 text-sm text-gray-600">
          Tenant settings are not turned on for this tenant. A platform admin turns the <em>Tenant settings</em>{' '}
          feature on from the tenant's Features tab; sign in again about five minutes after that to pick it up.
        </p>
      </div>
    )
  }

  const attempt = async (work: () => Promise<void>, done: string) => {
    setWorking(true)
    setMessage(null)
    try {
      await work()
      setMessage({ ok: true, text: done })
    } catch (e) {
      setMessage({ ok: false, text: messageOf(e) })
    } finally {
      setWorking(false)
    }
  }

  const reveal = (k: string) =>
    attempt(async () => {
      const opened = await settingsApi.get(k)
      setRevealed(r => ({ ...r, [k]: opened.value }))
    }, `Revealed ${k}.`)

  const hide = (k: string) =>
    setRevealed(r => {
      const rest = { ...r }
      delete rest[k]
      return rest
    })

  const edit = (s: TenantSetting) => {
    setKey(s.key)
    setSensitive(s.sensitive)
    setValue(s.sensitive ? (s.key in revealed ? showValue(revealed[s.key]) : '') : showValue(s.value))
  }

  const save = () =>
    attempt(async () => {
      const saved = await settingsApi.set(key.trim(), parseValue(value), sensitive)
      hide(saved.key)
      setKey('')
      setValue('')
      setSensitive(false)
      await load()
    }, `Saved ${key.trim()}.`)

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-gray-900">Tenant settings</h1>
        <p className="mt-1 text-sm text-gray-500">
          This tenant's own settings. No other tenant can read them, and neither can a platform admin. A sensitive
          value is encrypted under this tenant's own key and shown masked until you reveal it.
        </p>
      </div>

      {message && (
        <div
          role="status"
          className={`mb-4 rounded-md border px-4 py-3 text-sm ${message.ok ? 'border-green-200 bg-green-50 text-green-800' : 'border-red-200 bg-red-50 text-red-700'}`}
        >
          {message.text}
        </div>
      )}

      <section className={card} aria-label="Settings">
        {loading ? (
          <p className="text-sm text-gray-500">Loading…</p>
        ) : settings.length === 0 ? (
          <p className="text-sm text-gray-500">No settings yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider text-gray-400">
                <th className="py-2 pr-3">Key</th>
                <th className="py-2 pr-3">Value</th>
                <th className="py-2 pr-3">Version</th>
                <th className="py-2 pr-3">Last changed</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {settings.map(s => (
                <tr key={s.key} className="align-top">
                  <td className="py-2 pr-3 font-mono">
                    {s.key}
                    {s.sensitive && (
                      <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs font-sans text-amber-800">sensitive</span>
                    )}
                  </td>
                  <td className="py-2 pr-3 font-mono break-all">
                    {showValue(s.key in revealed ? revealed[s.key] : s.value)}
                  </td>
                  <td className="py-2 pr-3">{s.version}</td>
                  <td className="py-2 pr-3 text-gray-500">
                    {s.updated_at ? new Date(s.updated_at).toLocaleString() : '—'}
                    {s.updated_by && <div className="text-xs">{s.updated_by}</div>}
                  </td>
                  <td className="py-2 whitespace-nowrap text-right">
                    {s.sensitive &&
                      (s.key in revealed ? (
                        <button className="mr-3 text-gray-600" onClick={() => hide(s.key)}>Hide</button>
                      ) : (
                        <button className="mr-3 text-indigo-600" disabled={working} onClick={() => reveal(s.key)}>Reveal</button>
                      ))}
                    {canWrite && (
                      <>
                        <button className="mr-3 text-indigo-600" onClick={() => edit(s)}>Edit</button>
                        <button
                          className="text-red-600"
                          disabled={working}
                          onClick={() =>
                            attempt(async () => {
                              await settingsApi.remove(s.key)
                              hide(s.key)
                              await load()
                            }, `Deleted ${s.key}.`)
                          }
                        >
                          Delete
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {canWrite ? (
        <section className={card} aria-label="Set a value">
          <h2 className="mb-3 text-lg font-semibold">Set a value</h2>
          <div className="flex flex-wrap items-center gap-2">
            <input className={`${field} w-56 font-mono`} aria-label="Key" placeholder="key, e.g. invoice.prefix"
              value={key} onChange={e => setKey(e.target.value)} />
            <input className={`${field} flex-1 min-w-[16rem] font-mono`} aria-label="Value"
              placeholder={sensitive ? 'secret value' : 'value — text, a number, true/false or JSON'}
              type={sensitive ? 'password' : 'text'} value={value} onChange={e => setValue(e.target.value)} />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={sensitive} onChange={e => setSensitive(e.target.checked)} />
              Sensitive
            </label>
            <button className={primary} disabled={working || !key.trim()} onClick={save}>Save</button>
          </div>
          <p className="mt-2 text-xs text-gray-500">
            Saving a key that exists replaces its value and adds one to its version.
          </p>
        </section>
      ) : (
        <p className="text-sm text-gray-500">You can read these settings; changing them needs settings.write.</p>
      )}
    </div>
  )
}
