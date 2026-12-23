import { apiClient } from './client'
import type { ClaimMappingConfig } from './types'

export const claimConfigsApi = {
  /** The one in use: of the tenant's identity provider *idpId*, or its primary's. */
  getLatest: (tenantId: string, idpId?: string) =>
    apiClient.get<ClaimMappingConfig>(`/claim-mapping-configs/${tenantId}/latest`, { params: { idp_id: idpId } }).then(r => r.data),
  listVersions: (tenantId: string) =>
    apiClient.get<ClaimMappingConfig[]>(`/claim-mapping-configs/${tenantId}/versions`).then(r => r.data),
  getVersion: (tenantId: string, v: number) =>
    apiClient.get<ClaimMappingConfig>(`/claim-mapping-configs/${tenantId}/${v}`).then(r => r.data),
  /** Creates a new config version. tenant_id is a query param per API contract, and so is
   * idp_id: which of the tenant's identity providers it is for (its primary when omitted). */
  create: ({ idp_id, ...body }: { tenant_id: string; idp_id?: string; mapping_source: Record<string, unknown>; example_jwt?: Record<string, unknown> }) =>
    apiClient.post<ClaimMappingConfig>(`/claim-mapping-configs/`, body, { params: { tenant_id: body.tenant_id, idp_id } }).then(r => r.data),
  rollback: (tenantId: string, v: number) =>
    apiClient.post<ClaimMappingConfig>(`/claim-mapping-configs/${tenantId}/rollback/${v}`).then(r => r.data),
}
