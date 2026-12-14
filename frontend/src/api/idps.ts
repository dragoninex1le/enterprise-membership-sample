// A tenant's identity providers, and connecting one from its own side (Porth >= 0.4.44).
import { apiClient } from './client'
import type { ConnectionCode, Hatch, TenantIdp, TenantIdpWrite } from './types'

const of = (tenantId: string, idpId?: string) => `/tenants/${tenantId}/idps${idpId ? `/${idpId}` : ''}`

export const idpsApi = {
  /** Every kind of identity provider this environment's surfaces accept, and what each needs. */
  hatches: () => apiClient.get<{ hatches: Hatch[] }>('/tenants/idps/hatches').then(r => r.data.hatches),
  /** A code to show while a tenant is being set up. It works once an IdP is saved with it. */
  newCode: () => apiClient.post<{ code: string; works_for_seconds: number }>('/tenants/idps/connection-code').then(r => r.data),
  list: (tenantId: string) => apiClient.get<{ idps: TenantIdp[] }>(of(tenantId)).then(r => r.data.idps),
  put: (tenantId: string, idpId: string, body: TenantIdpWrite) =>
    apiClient.put<TenantIdp>(of(tenantId, idpId), body).then(r => r.data),
  /** Make it the tenant's main one. Porth refuses one that is off or still to be connected. */
  setPrimary: (tenantId: string, idpId: string) => apiClient.put(`${of(tenantId, idpId)}/primary`),
  /** Remove it, and its client secret or code. Porth refuses the main one. */
  remove: (tenantId: string, idpId: string) => apiClient.delete(of(tenantId, idpId)),
  /** Where connecting it has got to, with the code while one works. */
  connection: (tenantId: string, idpId: string) =>
    apiClient.get<ConnectionCode>(`${of(tenantId, idpId)}/connection`).then(r => r.data),
  replaceCode: (tenantId: string, idpId: string) =>
    apiClient.post<ConnectionCode>(`${of(tenantId, idpId)}/connection/code`).then(r => r.data),
  disconnect: (tenantId: string, idpId: string) => apiClient.delete(`${of(tenantId, idpId)}/connection`),
}
