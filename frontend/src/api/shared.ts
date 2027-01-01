import axios, { type InternalAxiosRequestConfig } from 'axios'
import { applyCookieAuth } from './client'
import { inTurn } from './inTurn'
import { onAuthError } from '../lib/sessionExpiry'
import { apiOrigin } from '../lib/apiHost'

// The sharing API (Porth repositories): the one place this tenant reads another
// tenant's shared templates and the shared glossary. Mapped under /shared on the
// tenant API host, behind Porth's sharing authorizer. Same cookie/CSRF contract as
// the other clients. The shared-host shape has no sharing API.
export const sharingAvailable = (): boolean => apiOrigin() !== null

export const sharingApiClient = axios.create({
  baseURL: apiOrigin() ?? '',
  adapter: inTurn,
  withCredentials: true,
  headers: { 'Content-Type': 'application/json' },
})

sharingApiClient.interceptors.request.use((config: InternalAxiosRequestConfig) =>
  applyCookieAuth(config),
)

sharingApiClient.interceptors.response.use(
  (res) => res,
  (err) => {
    void onAuthError(err).catch(() => undefined)
    const detail = err.response?.data?.detail ?? err.response?.data?.message ?? err.message
    const text = typeof detail === 'object' && detail?.reason ? `${detail.reason}${detail.detail ? `: ${detail.detail}` : ''}` : detail
    return Promise.reject(new Error(Array.isArray(text) ? text[0]?.msg : text))
  },
)

/** A move refused by the owner API reads the same way. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
