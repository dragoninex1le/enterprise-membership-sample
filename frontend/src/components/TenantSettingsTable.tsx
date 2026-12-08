// Tenant settings as one caller may see them, at either level: a tenant's own users on
// /sample/settings, a platform admin on Porth's /tenants/{id}/settings. What shows, and what can
// be changed, is decided by Porth's tenant settings catalogue with the caller's permissions; this
// table only renders the answer. A sensitive value shows masked, and Reveal is offered only to a
// caller holding the setting's reveal permission at that level.
import { useCallback, useEffect, useState } from 'react'
import type { SettingView, SettingsSource } from '../api/settings'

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

interface Props {
  source: SettingsSource
  /** Shown when the caller may read no setting at all. */
  empty: React.ReactNode
}

export default function TenantSettingsTable({ source, empty }: Props) {
  const [settings, setSettings] = useState<SettingView[]>([])
  const [revealed, setRevealed] = useState<Record<string, unknown>>({})
  const [loading, setLoading] = useState(true)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [working, setWorking] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [value, setValue] = useState('')

  const load = useCallback(
    () =>
      source
        .list()
        .then(all => setSettings([...all].sort((a, b) => a.key.localeCompare(b.key))))
        .catch(e => setMessage({ ok: false, text: messageOf(e) }))
        .finally(() => setLoading(false)),
    [source],
  )

  useEffect(() => {
    setLoading(true)
    setMessage(null)
    setRevealed({})
    setEditing(null)
    void load()
  }, [load])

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

  const hide = (k: string) =>
    setRevealed(r => {
      const rest = { ...r }
      delete rest[k]
      return rest
    })

  const reveal = (k: string) =>
    attempt(async () => {
      const opened = await source.get(k)
      setRevealed(r => ({ ...r, [k]: opened.value }))
    }, `Revealed ${k}.`)

  const edit = (s: SettingView) => {
    setEditing(s.key)
    // A secret is never pre-filled from the masked value: replacing it needs no reveal.
    setValue(!s.set ? '' : s.sensitive ? (s.key in revealed ? showValue(revealed[s.key]) : '') : showValue(s.value))
  }

  const save = (k: string) =>
    attempt(async () => {
      await source.set(k, parseValue(value))
      hide(k)
      setEditing(null)
      setValue('')
      await load()
    }, `Saved ${k}.`)

  const clear = (k: string) =>
    attempt(async () => {
      await source.remove(k)
      hide(k)
      await load()
    }, `Cleared ${k}.`)

  if (loading) return <p className="text-sm text-gray-500">Loading…</p>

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

      {settings.length === 0 ? (
        <div className={card}>{empty}</div>
      ) : (
        <section className={card} aria-label="Settings">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider text-gray-400">
                <th className="py-2 pr-3">Setting</th>
                <th className="py-2 pr-3">Value</th>
                <th className="py-2 pr-3">Last changed</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {settings.map(s => (
                <tr key={s.key} className="align-top">
                  <td className="py-2 pr-3">
                    <div className="font-mono">
                      {s.key}
                      {s.sensitive && (
                        <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs font-sans text-amber-800">sensitive</span>
                      )}
                      {!s.can_write && (
                        <span className="ml-2 rounded bg-gray-100 px-1.5 py-0.5 text-xs font-sans text-gray-600">read only</span>
                      )}
                    </div>
                    <div className="text-xs text-gray-500">{s.description}</div>
                  </td>
                  <td className="py-2 pr-3 font-mono break-all">
                    {editing === s.key ? (
                      <div className="flex items-center gap-2">
                        <input
                          className={`${field} flex-1 min-w-[12rem] font-mono`}
                          aria-label={`Value of ${s.key}`}
                          placeholder={s.sensitive ? 'secret value' : 'text, a number, true/false or JSON'}
                          type={s.sensitive ? 'password' : 'text'}
                          value={value}
                          onChange={e => setValue(e.target.value)}
                        />
                        <button className={primary} disabled={working} onClick={() => save(s.key)}>Save</button>
                        <button className="text-gray-600" onClick={() => setEditing(null)}>Cancel</button>
                      </div>
                    ) : s.set ? (
                      showValue(s.key in revealed ? revealed[s.key] : s.value)
                    ) : (
                      <span className="font-sans text-gray-400">not set</span>
                    )}
                  </td>
                  <td className="py-2 pr-3 text-gray-500">
                    {s.updated_at ? new Date(s.updated_at).toLocaleString() : '—'}
                    {s.updated_by && <div className="text-xs">{s.updated_by}</div>}
                    {s.set && <div className="text-xs">version {s.version}</div>}
                  </td>
                  <td className="py-2 whitespace-nowrap text-right">
                    {s.sensitive && s.set && s.can_reveal &&
                      (s.key in revealed ? (
                        <button className="mr-3 text-gray-600" onClick={() => hide(s.key)}>Hide</button>
                      ) : (
                        <button className="mr-3 text-indigo-600" disabled={working} onClick={() => reveal(s.key)}>Reveal</button>
                      ))}
                    {s.can_write && editing !== s.key && (
                      <>
                        <button className="mr-3 text-indigo-600" onClick={() => edit(s)}>{s.set ? 'Edit' : 'Set'}</button>
                        {s.set && (
                          <button className="text-red-600" disabled={working} onClick={() => clear(s.key)}>Clear</button>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  )
}
