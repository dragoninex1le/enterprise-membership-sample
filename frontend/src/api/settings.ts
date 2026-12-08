import { apiClient } from './client'
import { sampleApiClient } from './sampleApp'

/**
 * Tenant settings, as one caller may see them. Every setting is declared in Porth's tenant
 * settings catalogue (deploy/sample-app/permissions.json `tenant_settings`), with the permission
 * that reads it, the one that changes it and, for a sensitive one, the one that reveals it, at
 * tenant level and at platform level. The list holds only what the caller may read, unset settings
 * included; `can_write` and `can_reveal` say what else it may do. A sensitive value comes back
 * masked from the list and from a write; reading that one key opens it, with the reveal
 * permission. Whether a value is sensitive belongs to the setting, so a write never says.
 */
export interface SettingView {
  key: string
  description: string
  sensitive: boolean
  set: boolean
  value: unknown
  version: number
  updated_at: string
  updated_by: string
  can_write: boolean
  can_reveal: boolean
}

/** One stored value, as a read or a write returns it. */
export interface TenantSetting {
  key: string
  value: unknown
  sensitive: boolean
  version: number
  updated_at: string
  updated_by: string
}

/** The same four calls at either level. */
export interface SettingsSource {
  list: () => Promise<SettingView[]>
  get: (key: string) => Promise<TenantSetting>
  set: (key: string, value: unknown) => Promise<TenantSetting>
  remove: (key: string) => Promise<unknown>
}

const keyPath = (key: string) => key.split('/').map(encodeURIComponent).join('/')

/** This tenant's own settings, at tenant level (lambdas/sample_app/routers/settings.py). */
export const settingsApi: SettingsSource = {
  list: () => sampleApiClient.get<{ settings: SettingView[] }>('/sample/settings').then(r => r.data.settings),
  get: key => sampleApiClient.get<TenantSetting>(`/sample/settings/${keyPath(key)}`).then(r => r.data),
  set: (key, value) => sampleApiClient.put<TenantSetting>(`/sample/settings/${keyPath(key)}`, { value }).then(r => r.data),
  remove: key => sampleApiClient.delete(`/sample/settings/${keyPath(key)}`),
}

/** A named tenant's settings, at platform level (Porth's /tenants/{id}/settings). */
export const platformSettingsApi = (tenantId: string): SettingsSource => {
  const base = `/tenants/${encodeURIComponent(tenantId)}/settings`
  return {
    list: () => apiClient.get<{ settings: SettingView[] }>(base).then(r => r.data.settings),
    get: key => apiClient.get<TenantSetting>(`${base}/${keyPath(key)}`).then(r => r.data),
    set: (key, value) => apiClient.put<TenantSetting>(`${base}/${keyPath(key)}`, { value }).then(r => r.data),
    remove: key => apiClient.delete(`${base}/${keyPath(key)}`),
  }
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
