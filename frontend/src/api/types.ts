// Organizations
export interface IdpConfig {
  provider: string
  domain: string
  client_id: string
  audience?: string
  custom_claims?: Record<string, string>
}
export interface Organization {
  id: string; name: string; slug: string; status: 'active' | 'suspended'
  idp_config?: IdpConfig; created_at: string; updated_at: string
}
/** POST /organizations/ creates org + first tenant atomically. */
export interface CreateOrganizationRequest {
  name: string
  slug: string
  tenant: { tenant_id: string; org_id?: string; display_name: string; tenant_tier: TenantTier; admin_role_source_key: string }
}
export interface OrganizationCreateResponse { organization: Organization; tenant: Tenant }
export interface UpdateOrganizationRequest { name?: string; idp_config?: IdpConfig }

// Tenants — field names match the Porth API Tenant model (PORTH-413)
//
// `tenant_tier` is what Porth now calls the field this file used to call
// `environment_type` — same four values. The rename keeps it from being read as
// the ADR-Z8 environment, which is a different thing: a tenant's tier is a label
// on the record, its environment is part of every key it has.
export type TenantTier = 'production' | 'staging' | 'development' | 'sandbox'

/** Porth's neutral OIDC IdP config for a tenant (PORTH-488/S5).
 *
 * Replaced `{ provider, domain }`. Porth ignores fields it does not know, so a
 * body in the old shape is not rejected for them — it simply arrives with no
 * issuer and no JWKS URI, and the create fails on those instead. */
export interface TenantIdpConfig {
  /** Both are Porth's to fill in for Shopify: the store fixes them. */
  issuer?: string
  jwks_uri?: string
  client_id: string
  audience?: string
  /** The provider type (PORTH-669). Defaults to "oidc" server-side. An Auth0
   * tenant must say "auth0"; a Keycloak tenant "keycloak". */
  protocol?: 'auth0' | 'keycloak' | 'oidc' | 'shopify'
  authorization_endpoint?: string
  token_endpoint?: string
  end_session_endpoint?: string
  revocation_endpoint?: string
  provider_org_id?: string
  /** The surface this provider signs people in to, `{namespace}:{key}` (PORTH-698).
   * From Porth 0.4.43 a config without one is saved, and signs nobody in. */
  surface?: string
}

/** A kind of identity provider a surface accepts, and what it needs before it works
 * (Porth >= 0.4.44). A form asks for what is in `needs`, so it treats no provider specially. */
export interface Hatch {
  surface: string
  surface_name: string
  protocol: string
  /** client_details: typed in by an admin. organization: provider_org_id, which fixes the rest.
   * connection: to be connected by somebody who controls that organization, with a code. */
  needs: ('client_details' | 'organization' | 'connection')[]
  /** The client ids it can name, where they are the environment's and not typed in. */
  client_ids?: string[]
}

/** One way in to EMS: the permissions somebody who comes in by it can hold, and the hatches it
 * accepts (Porth >= 0.4.45). Both come from deploy/sample-app/permissions.json. */
export interface Surface {
  id: string
  display_name: string
  /** The one Porth's own permissions belong to. */
  admin_area: boolean
  /** The one AI assistants (MCP) sign in to, through the tenant's provider on it (Porth >= 0.4.46). */
  mcp_sign_in: boolean
  max_identity_providers: number | null
  /** The fewest a tenant keeps turned on here; Porth refuses taking one away below it. */
  min_identity_providers: number | null
  permissions: NamedPermission[]
  porth_permissions: NamedPermission[]
  hatches: SurfaceHatch[]
}
interface NamedPermission { key: string; display_name: string }
/** A kind of identity source a surface accepts, and whether this environment has it on. */
export interface SurfaceHatch {
  /** `identity-provider:auth0`: its source and what it names. */
  hatch: string
  source: 'identity-provider' | 'connector' | 'script-credential'
  name: string | null
  requires: string[]
  on: boolean
  /** Why it can't be turned off; null when it can, or is off already. */
  stays_on: string | null
  /** The tenants that use it; null where Porth doesn't know. */
  tenants: string[] | null
}

/** How far an identity provider that has to be connected has got. Times are epoch seconds. */
export interface IdpConnection {
  stage: 'no_code' | 'waiting' | 'expired' | 'connected'
  code_expires_at: number | null
  connected_at: number | null
}
export interface ConnectionCode extends IdpConnection {
  /** The code to give out; null unless one works now. */
  code: string | null
  organization: string
}
/** One of a tenant's identity providers. Every kind is one of these: Auth0, Keycloak, Shopify.
 * One it shares with other tenants is listed too, and is changed under Shared providers. */
export interface TenantIdp {
  idp_id: string
  display_name: string
  description: string
  primary: boolean
  enabled: boolean
  shareable: boolean
  /** Whether it is a shared one, and which: `idp_id` is this tenant's link to it (Porth >= 0.5.10). */
  shared: boolean
  provider_id: string
  /** Whether this tenant has it on, whatever `enabled` says: a shared one can be off for everybody. */
  hatch_enabled: boolean
  config: TenantIdpConfig
  /** null for a provider that never has to be connected. */
  connection: IdpConnection | null
}
/** PUT replaces the whole provider: what is left out goes back to its default. */
export interface TenantIdpWrite {
  display_name: string
  description?: string
  enabled?: boolean
  shareable?: boolean
  config: TenantIdpConfig
  /** For one that has to be connected: the code that connects it. */
  connection_code?: string
}

export interface Tenant {
  tenant_id: string
  org_id: string
  org_name?: string
  display_name: string
  tenant_tier: TenantTier
  status: 'active' | 'suspended' | 'decommissioning' | 'deleted'
  created_at: string
  updated_at: string
}
export interface CreateTenantRequest {
  org_id: string; tenant_id: string; display_name: string; tenant_tier: TenantTier
  admin_role_source_key: string
}
export interface UpdateTenantRequest {
  display_name?: string
}

// Users
export interface User {
  id: string; external_id: string; email: string
  first_name?: string; last_name?: string; display_name?: string; avatar_url?: string
  organization_id: string; tenant_id: string; status: 'active' | 'suspended'
  is_org_admin: boolean; last_login_at?: string; suspended_at?: string
  created_at: string; updated_at: string
}
export interface UpsertUserRequest {
  external_id: string; email: string; organization_id: string; tenant_id: string
  first_name?: string; last_name?: string; display_name?: string; avatar_url?: string
}

/** Full provisioning request — syncs JWT claim-resolved roles to DynamoDB. */
export interface ProvisionRequest {
  external_id: string
  organization_id: string
  tenant_id: string
  email: string
  /** Full decoded JWT claims — used by the claim-resolver to sync Porth roles. */
  jwt_claims: Record<string, unknown>
  app_namespace?: string
  first_name?: string
  last_name?: string
  display_name?: string
  avatar_url?: string
}

/**
 * PORTH-413: Slim request body for POST /users/me.
 *
 * The server derives external_id, tenant_id, and organization_id from the JWT
 * authorizer context — they must NOT be included in the request body.  Only
 * profile fields that the SPA legitimately provides are accepted here.
 */
export interface UserMeRequest {
  email: string
  /** Full decoded JWT claims — used by the claim-resolver to sync Porth roles. */
  jwt_claims: Record<string, unknown>
  app_namespace?: string
  first_name?: string
  last_name?: string
  display_name?: string
  avatar_url?: string
}

export interface ProvisionResponse {
  user: User
  is_new: boolean
  /** Porth role IDs that were synced from JWT claims. */
  roles_synced: string[]
  org_unit_resolved: boolean
}

// Permissions
export interface Permission {
  id: string; key: string; display_name: string; description?: string
  app_namespace: string; tenant_id: string; category?: string
  sort_order?: number; created_at: string
}

// Roles
export interface Role {
  id: string; tenant_id: string; name: string; description?: string
  is_system: boolean; source_key?: string | string[]; created_at: string; updated_at: string
}
export interface CreateRoleRequest { tenant_id: string; name: string; description?: string; is_system?: boolean; source_key?: string | string[] }
export interface UpdateRoleRequest { name?: string; description?: string; source_key?: string | string[] }
export interface SetUserRolesRequest { tenant_id: string; role_ids: string[] }

/**
 * PORTH-413: Single-call endpoint — provisions the user and returns the full
 * user context (user record + resolved roles + effective permissions) in one
 * round-trip.  Replaces the previous provision + getUserRoles two-step.
 */
export interface UserMeResponse {
  user: User
  is_new: boolean
  roles: Role[]
  permissions: string[]
}

// Claim Role Mappings
export interface ClaimRoleMapping {
  id: string; tenant_id: string; app_namespace: string
  claim_key: string; claim_value: string; role_id: string
  priority: number; is_active: boolean; created_at: string; updated_at: string
}
export interface CreateClaimRoleMappingRequest {
  tenant_id: string; app_namespace: string; claim_key: string
  claim_value: string; role_id: string; priority: number; is_active?: boolean
}

// Permissions — batch registration
export interface PermissionRegistrationItem {
  key: string; display_name: string; app_namespace: string
  category?: string; description?: string; sort_order?: number
}
export interface BatchPermissionRequest {
  tenant_id: string; app_namespace: string; permissions: PermissionRegistrationItem[]
}
export interface BatchPermissionResponse { registered: Permission[]; count: number }

// Claim Mapping Configs
export interface ClaimMappingConfig {
  id: string; tenant_id: string; app_namespace: string; version: number
  mapping_source: Record<string, unknown>; compiled_source?: string
  compiled_hash?: string; example_jwt?: Record<string, unknown>
  validation_report?: string; created_at: string
}

// Groups (PORTH-763). A group is the only holder of rights on an object in a shared
// repository; it never carries permissions. Ids are `{tenant}:{id}` for a group an admin
// creates, `{tenant}:approver:{id}` for an approver group, `{tenant}:tenant`, and `graveyard`
// in the platform tenant. A created group owns items; an approver group approves what comes
// into other groups and owns nothing. Go by `kind`: a group that approved before there were
// approver groups is one, with a created group's id (PORTH-789).
// The whole tenant is implied, and each repository that names one has its own
// (`{tenant}:tenant:{application}:{repository}`): that is what owns items and what the tenant
// step leads to there. The one without a repository is what a person's default group and a
// deleted group's successor name, and stands for whichever repository an item is in. An application's group
// (PORTH-789) holds whole tenants: the application makes it and keeps it, and objects are
// shared into it. It owns nothing and approves nothing; EMS's are in lib/tenantGroups.ts.
// A personal group (`{tenant}:person:{user}`; PORTH-722) is one person's own, and what
// belongs to that person is its. Nobody makes one; an admin may add others to it.
export type GroupKind = 'created' | 'approver' | 'tenant' | 'personal' | 'graveyard' | 'application'
export interface Group {
  id: string; tenant_id: string; name: string; kind: GroupKind; built_in: boolean
  created_at?: string | null; updated_at?: string | null
  /** On an application's group: the application that keeps it, what the step that
   * shares into it calls it, and its organisation where the step has a group for each. */
  kept_by?: string | null
  step?: string | null
  organization_id?: string | null
  /** The one repository it is for: whose own whole-tenant group it is, or where a created
   * group owns and an approver group approves. None on a group made before groups had one,
   * until an admin chooses it. EMS calls a repository a feature (lib/tenantGroups.ts). */
  repository_id?: string | null
  /** On a created group: people in other tenants may share into it, as its approver allows. */
  open_to_tenants?: boolean
  /** On a personal group: whose it is. */
  person_id?: string | null
}
/** A group items can be shared into, as somebody sharing one sees it: their own tenant's, or
 * one another tenant opened, whose tenant is then named. */
export interface ShareableGroup {
  id: string; name: string; repository_id: string | null; tenant_id?: string; tenant_name?: string
}
/** Stored members only: the whole tenant is implied. `member_tenants` gives each member's
 * own tenant by user id: a platform group's members can be any tenant's (PORTH-787).
 * `tenants` are the tenants in an application's group, whose people are all in it (PORTH-789). */
export interface GroupMembers {
  group: Group; members: string[]; member_tenants: Record<string, string>; tenants?: string[]
}
/** A user's stored groups in one tenant, and the group a new object of theirs takes: by
 * repository where they have a default of its own there, `default_group_id` everywhere else. */
export interface UserGroups {
  tenant_id: string; user_id: string; groups: string[]; default_group_id: string
  default_groups: Record<string, string>
}
