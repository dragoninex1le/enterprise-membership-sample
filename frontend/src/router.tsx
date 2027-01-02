import { createBrowserRouter, Navigate, useSearchParams } from 'react-router-dom'
import Layout from './components/Layout'
import ProtectedRoute from './components/ProtectedRoute'
import { useHasRole } from './hooks/useRoles'
import { DASHBOARD_ROLES, PLATFORM_ADMIN, SAMPLE_ROLES } from './constants'

const { TENANT_ADMIN, VIEWER, AR_CLERK, AP_CLERK, CONTROLLER } = SAMPLE_ROLES

/** Everyone in a tenant lands in EMS itself, its admin too: their tools are in the menu. */
function RootRedirect() {
  const isPlatformAdmin = useHasRole(PLATFORM_ADMIN)
  return <Navigate to={isPlatformAdmin ? '/admin/platform/tenants' : '/dashboard'} replace />
}

import DashboardPage from './pages/DashboardPage'
import ARPage from './pages/ARPage'
import APPage from './pages/APPage'
import ApprovalsPage from './pages/ApprovalsPage'
import TemplatesPage from './pages/TemplatesPage'
import GlossaryPage from './pages/GlossaryPage'
import ExpensesPage from './pages/ExpensesPage'
import ApproverGroupsPage from './pages/ApproverGroupsPage'
import UnauthorizedPage from './pages/UnauthorizedPage'
import OrganizationsPage from './pages/OrganizationsPage'
import TenantsPage from './pages/TenantsPage'
import ClaimMappingConfigPage from './pages/ClaimMappingConfigPage'
import TenantPage from './pages/TenantPage'
import TenantHatchesPage from './pages/TenantHatchesPage'
import SharedProvidersPage from './pages/SharedProvidersPage'
import SurfacesPage from './pages/SurfacesPage'
import { tenantPagePath } from './hooks/useManagedTenant'
import PermissionsPage from './pages/PermissionsPage'
import UsersPage from './pages/UsersPage'
import RolesPage from './pages/RolesPage'
import SupplierNetworkPage from './pages/SupplierNetworkPage'
import GroupsPage from './pages/GroupsPage'

/**
 * /admin/tenant/{roles,claim-config} are a tenant admin's own screens. A platform admin manages a
 * tenant from that tenant's page, so on these paths they are sent there - or to Tenants to choose
 * one - rather than shown a screen about no tenant in particular.
 */
function TenantScreen({ section, children }: { section: 'roles' | 'claim-mapping'; children: JSX.Element }) {
  const isPlatformAdmin = useHasRole(PLATFORM_ADMIN)
  const [searchParams] = useSearchParams()
  if (!isPlatformAdmin) return children
  const tenantId = searchParams.get('tenantId')
  return <Navigate to={tenantId ? tenantPagePath(tenantId, section) : '/admin/platform/tenants'} replace />
}

/** The token tester now sits under the claim mapping editor. */
function ClaimMappingsMoved() {
  const [searchParams] = useSearchParams()
  const query = searchParams.toString()
  return <Navigate to={`/admin/tenant/claim-config${query ? `?${query}` : ''}`} replace />
}

export const router = createBrowserRouter([
  {
    path: '/',
    element: <Layout />,
    children: [
      { index: true, element: <RootRedirect /> },

      // ── Functional areas ──────────────────────────────────────────────────
      {
        element: <ProtectedRoute roles={DASHBOARD_ROLES} />,
        children: [
          { path: 'dashboard', element: <DashboardPage /> },
        ],
      },
      {
        element: <ProtectedRoute roles={[AR_CLERK, CONTROLLER, TENANT_ADMIN, PLATFORM_ADMIN]} />,
        children: [
          { path: 'ar', element: <ARPage /> },
        ],
      },
      {
        element: <ProtectedRoute roles={[AP_CLERK, CONTROLLER, TENANT_ADMIN, PLATFORM_ADMIN]} />,
        children: [
          { path: 'ap', element: <APPage /> },
        ],
      },
      {
        element: <ProtectedRoute roles={[CONTROLLER, TENANT_ADMIN, PLATFORM_ADMIN]} />,
        children: [
          { path: 'approvals', element: <ApprovalsPage /> },
        ],
      },
      // Porth repositories: invoice templates, the glossary and expenses.
      {
        // Every role: anyone can be in an approver group. The tenant's own templates need
        // templates.read, which the page checks (PORTH-790).
        element: <ProtectedRoute roles={[VIEWER, AR_CLERK, AP_CLERK, CONTROLLER, TENANT_ADMIN]} />,
        children: [
          { path: 'templates', element: <TemplatesPage /> },
        ],
      },
      {
        element: <ProtectedRoute roles={[VIEWER, AR_CLERK, AP_CLERK, CONTROLLER, TENANT_ADMIN]} />,
        children: [
          { path: 'glossary', element: <GlossaryPage /> },
        ],
      },
      {
        // Every role: anyone can have expenses shared with a group they are in.
        element: <ProtectedRoute roles={[VIEWER, AR_CLERK, AP_CLERK, CONTROLLER, TENANT_ADMIN]} />,
        children: [
          { path: 'expenses', element: <ExpensesPage /> },
        ],
      },

      // ── Platform admin ─────────────────────────────────────────────────────────
      {
        path: 'admin/platform',
        element: <ProtectedRoute roles={[PLATFORM_ADMIN]} />,
        children: [
          { index: true, element: <Navigate to="tenants" replace /> },
          { path: 'tenants', element: <TenantsPage /> },
          {
            path: 'tenants/:tenantId',
            element: <TenantPage />,
            children: [
              { index: true, element: <Navigate to="roles" replace /> },
              { path: 'roles', element: <RolesPage /> },
              { path: 'claim-mapping', element: <ClaimMappingConfigPage /> },
              { path: 'hatches', element: <TenantHatchesPage /> },
            ],
          },
          { path: 'surfaces', element: <SurfacesPage /> },
          { path: 'shared-providers', element: <SharedProvidersPage /> },
          // The old per-person approvers page; approver groups replaced it (PORTH-766).
          { path: 'glossary-approvers', element: <Navigate to="/admin/tenant/approver-groups" replace /> },
          // legacy redirect
          { path: 'organizations', element: <OrganizationsPage /> },
          { path: 'organizations/:orgId/tenants', element: <Navigate to="/admin/platform/tenants" replace /> },
        ],
      },

      // ── Tenant admin ──────────────────────────────────────────────────────────
      {
        path: 'admin/tenant',
        element: <ProtectedRoute roles={[PLATFORM_ADMIN, SAMPLE_ROLES.TENANT_ADMIN]} />,
        children: [
          { index: true, element: <Navigate to="roles" replace /> },
          { path: 'roles', element: <TenantScreen section="roles"><RolesPage /></TenantScreen> },
          { path: 'claim-config', element: <TenantScreen section="claim-mapping"><ClaimMappingConfigPage /></TenantScreen> },
          { path: 'claim-mappings', element: <ClaimMappingsMoved /> },
          { path: 'permissions', element: <PermissionsPage /> },
          { path: 'users', element: <UsersPage /> },
          // PORTH-763: always the signed-in admin's own tenant (the platform tenant for a
          // platform admin) - Porth manages a tenant's groups only from inside it.
          { path: 'groups', element: <GroupsPage /> },
          // PORTH-766: the steps this admin may set - a tenant admin their tenant's,
          // a platform admin the organisation and everyone steps.
          { path: 'approver-groups', element: <ApproverGroupsPage /> },
          { path: 'suppliers', element: <SupplierNetworkPage /> },
        ],
      },
      // /admin on its own, and any address this app does not have, lands where / does
      // instead of on React Router's "Unexpected Application Error! 404".
      { path: 'admin', element: <RootRedirect /> },
      { path: '*', element: <RootRedirect /> },
    ],
  },
  { path: '/unauthorized', element: <UnauthorizedPage /> },
])
