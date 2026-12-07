import { apiClient } from './client'
import { sampleApiClient } from './sampleApp'

/**
 * A tenant's own settings (lambdas/sample_app/routers/settings.py), on Porth's tenant settings
 * store. A sensitive value comes back masked from the list and from a write; reading that one
 * key opens it.
 */
export interface TenantSetting {
  key: string
  value: unknown
  sensitive: boolean
  version: number
  updated_at: string
  updated_by: string
}

const path = (key: string) => `/sample/settings/${key.split('/').map(encodeURIComponent).join('/')}`

export const settingsApi = {
  list: () => sampleApiClient.get<{ settings: TenantSetting[] }>('/sample/settings').then(r => r.data.settings),
  get: (key: string) => sampleApiClient.get<TenantSetting>(path(key)).then(r => r.data),
  set: (key: string, value: unknown, sensitive: boolean) =>
    sampleApiClient.put<TenantSetting>(path(key), { value, sensitive }).then(r => r.data),
  remove: (key: string) => sampleApiClient.delete(path(key)),
}

/** A feature this environment declares, and whether it is on for one tenant (Porth's GET /tenants/{id}/features). */
export interface TenantFeature {
  id: string
  display_name: string
  description?: string | null
  enabled: boolean
  permissions: string[]
  enable_permission: string
}

/** Porth's feature switches. Only a platform operator may read or change another tenant's. */
export const featuresApi = {
  list: (tenantId: string) =>
    apiClient.get<TenantFeature[]>(`/tenants/${encodeURIComponent(tenantId)}/features`).then(r => r.data),
  enable: (tenantId: string, featureId: string) =>
    apiClient.put(`/tenants/${encodeURIComponent(tenantId)}/features/${encodeURIComponent(featureId)}`),
  disable: (tenantId: string, featureId: string) =>
    apiClient.delete(`/tenants/${encodeURIComponent(tenantId)}/features/${encodeURIComponent(featureId)}`),
}
