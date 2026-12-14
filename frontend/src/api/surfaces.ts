// The surfaces of EMS, and turning off a way in to one (Porth >= 0.4.45). Platform admins only.
import { apiClient } from './client'
import type { Surface } from './types'

export const surfacesApi = {
  /** Every surface, the admin area first, with the hatches it accepts and who uses them. */
  list: () => apiClient.get<{ surfaces: Surface[] }>('/permissions/surfaces').then(r => r.data.surfaces),
  /** Turn a hatch on or off for every tenant in this environment. */
  switchHatch: (surface: string, hatch: string, on: boolean) =>
    apiClient.put(`/permissions/surfaces/${surface}/hatches/${hatch}`, { on }),
}
