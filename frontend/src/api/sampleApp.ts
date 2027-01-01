import axios, { type InternalAxiosRequestConfig } from 'axios'
import { applyCookieAuth } from './client'
import { inTurn } from './inTurn'
import { onAuthError } from '../lib/sessionExpiry'
import { sampleApiBaseUrl } from '../lib/apiHost'

// Sample-app API client. Same cookie/BFF contract as the Porth client
// (PORTH-531): the browser holds no token, the http-only session cookie
// authenticates, and mutating requests carry the session CSRF secret.
export const sampleApiClient = axios.create({
  // PORTH-656: the API host's root on a tenant-API-host slot (lib/apiHost.ts).
  baseURL: sampleApiBaseUrl(),
  adapter: inTurn,
  withCredentials: true,
  headers: { 'Content-Type': 'application/json' },
})

sampleApiClient.interceptors.request.use((config: InternalAxiosRequestConfig) =>
  applyCookieAuth(config),
)

sampleApiClient.interceptors.response.use(
  (res) => res,
  (err) => {
    // Same dead-session recovery as the Porth client — the two must not drift.
    void onAuthError(err).catch(() => undefined)
    const detail = err.response?.data?.detail ?? err.response?.data?.message ?? err.message
    // A refused repository move answers {reason, detail}.
    const text = detail && typeof detail === 'object' && !Array.isArray(detail) && detail.reason
      ? `${detail.reason}${detail.detail ? `: ${detail.detail}` : ''}` : detail
    return Promise.reject(new Error(Array.isArray(text) ? text[0]?.msg : text))
  },
)
