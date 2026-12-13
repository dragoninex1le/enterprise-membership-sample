// The code that connects a Shopify store to its tenant, and how far that has got
// (Porth >= 0.4.44). Until the store is connected, its identity provider signs nobody in.
import { useCallback, useEffect, useRef, useState } from 'react'
import { idpsApi } from '../api/idps'
import type { ConnectionCode, IdpConnection } from '../api/types'

const BUTTON = 'px-3 py-1.5 text-sm border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50 disabled:opacity-50'

/** A code, and what to do with it. */
export function GiveCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium text-gray-700">Connection code</p>
      <div className="flex items-center gap-3">
        <output data-prawfid="connection.code" className="rounded-lg bg-gray-100 px-3 py-1.5 font-mono text-lg tracking-widest text-gray-900">{code}</output>
        <button type="button" className={BUTTON}
          onClick={() => navigator.clipboard.writeText(code).then(() => setCopied(true), () => undefined)}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <p className="text-xs text-gray-500">
        Give this to the store's owner. They type it under Connect in the EMS app in their Shopify admin, then
        sign in. Until they do, nobody can sign in with Shopify.
      </p>
    </div>
  )
}

function day(seconds: number | null): string {
  return seconds === null ? '' : new Date(seconds * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })
}

/** How far a saved one has got, with its code, a new code, or disconnecting it. These take
 * effect at once, whatever the form around them does. */
export function ConnectionState({ tenantId, idpId, onStage, onChange }: {
  tenantId: string
  idpId: string
  onStage: (stage: IdpConnection['stage']) => void
  onChange?: () => void
}) {
  const [held, setHeld] = useState<ConnectionCode | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const tell = useRef(onStage)
  tell.current = onStage

  const run = useCallback(async (call: () => Promise<ConnectionCode>) => {
    setBusy(true); setProblem(null)
    try {
      const now = await call()
      setHeld(now)
      tell.current(now.stage)
    } catch (e: unknown) { setProblem(e instanceof Error ? e.message : 'Failed') } finally { setBusy(false) }
  }, [])
  const load = useCallback(() => idpsApi.connection(tenantId, idpId), [tenantId, idpId])
  useEffect(() => { run(load) }, [run, load])

  async function disconnect() {
    if (!window.confirm('Disconnect Shopify? Nobody will be able to sign in with it until it is connected again.')) return
    await run(async () => { await idpsApi.disconnect(tenantId, idpId); return load() })
    onChange?.()
  }

  return (
    <div className="space-y-3">
      {problem && <p role="alert" className="text-sm text-red-700">{problem}</p>}
      {held?.stage === 'connected' && <p className="text-sm text-gray-600">Connected{held.connected_at ? ` on ${day(held.connected_at)}` : ''}.</p>}
      {held?.stage === 'expired' && <p className="text-sm text-gray-600">Its code ran out on {day(held.code_expires_at)}. Make a new one.</p>}
      {held?.stage === 'no_code' && <p className="text-sm text-gray-600">Not connected. Make a code to give to the store's owner.</p>}
      {held?.stage === 'waiting' && held.code && (
        <>
          <GiveCode code={held.code} />
          <p className="text-xs text-gray-500">It works until {day(held.code_expires_at)}.</p>
        </>
      )}
      {held && (held.stage === 'connected'
        ? <button type="button" onClick={disconnect} disabled={busy} className={BUTTON}>Disconnect</button>
        : <button type="button" disabled={busy} className={BUTTON}
            onClick={() => run(() => idpsApi.replaceCode(tenantId, idpId)).then(onChange)}>New code</button>)}
    </div>
  )
}
