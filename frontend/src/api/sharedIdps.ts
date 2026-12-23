// Identity providers defined once, for any tenant to use, and the hatches that link a tenant to
// one (Porth >= 0.5.10). Platform admins only. A tenant's own providers are in idps.ts.
import type { CallbackAddresses, HatchWrite, SharedIdp, SharedIdpUse, SharedIdpWrite } from '@estyn/porth-admin/idps'
import { apiClient } from './client'

export type { CallbackAddresses, SharedIdp, SharedIdpUse, SharedIdpWrite }

const hatch = (tenantId: string, hatchId: string) => `/tenants/${tenantId}/hatches/${hatchId}`

export const sharedIdpsApi = {
  /** Every one in this environment, and the addresses to register at one. */
  list: () => apiClient.get<{ shared_idps: SharedIdp[]; callback_addresses: CallbackAddresses }>('/shared-idps').then(r => r.data),
  /** One, with every tenant's surface linked to it. */
  get: (idpId: string) => apiClient.get<SharedIdp & { used_by: SharedIdpUse[] }>(`/shared-idps/${idpId}`).then(r => r.data),
  put: (idpId: string, body: SharedIdpWrite) => apiClient.put<SharedIdp>(`/shared-idps/${idpId}`, body).then(r => r.data),
  /** Delete it, and every tenant's link to it. Porth refuses one that is a tenant's main provider. */
  remove: (idpId: string) => apiClient.delete(`/shared-idps/${idpId}`, { params: { remove_links: true } }),
  /** Link a tenant's surface to a provider, or change the link. */
  link: (tenantId: string, hatchId: string, body: HatchWrite) => apiClient.put(hatch(tenantId, hatchId), body),
  unlink: (tenantId: string, hatchId: string) => apiClient.delete(hatch(tenantId, hatchId)),
}
