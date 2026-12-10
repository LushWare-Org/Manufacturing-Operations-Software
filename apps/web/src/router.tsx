import { Button, Stack, Text, Title } from '@mantine/core';
import {
  Outlet,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  redirect,
  useNavigate,
} from '@tanstack/react-router';
import { getSession } from './api/session';
import { Shell } from './components/Shell';
import { AuditPage, NotificationsPage, ProfilePage } from './pages/AccountPages';
import { ResetPasswordPage, SignInPage } from './pages/AuthPages';
import { DepartmentsPage } from './pages/DepartmentsPage';
import { DocumentsPage } from './pages/DocumentsPage';
import { ItemDetailPage } from './pages/ItemDetailPage';
import { ItemsPage } from './pages/ItemsPage';
import { MembersPage } from './pages/MembersPage';
import { OrganizationPage } from './pages/OrganizationPage';
import { OrganizationsPage } from './pages/OrganizationsPage';
import { RolesPage } from './pages/RolesPage';
import { SitesPage } from './pages/SitesPage';

function NotFound() {
  const navigate = useNavigate();
  return (
    <Stack align="flex-start">
      <Title order={2}>Page not found</Title>
      <Text c="dimmed">The page you opened does not exist.</Text>
      <Button onClick={() => void navigate({ to: '/organizations' })}>Go to organizations</Button>
    </Stack>
  );
}

const root = createRootRoute({ component: Outlet, notFoundComponent: NotFound });

// -- public: sign in, password reset ------------------------------------------------------------
const signIn = createRoute({
  getParentRoute: () => root,
  path: '/sign-in',
  beforeLoad: () => {
    if (getSession().user) throw redirect({ to: '/organizations' });
  },
  component: SignInPage,
});
const resetPassword = createRoute({
  getParentRoute: () => root,
  path: '/reset-password',
  component: ResetPasswordPage,
});

// -- signed in ----------------------------------------------------------------------------------
const app = createRoute({
  getParentRoute: () => root,
  id: 'app',
  beforeLoad: ({ location }) => {
    const session = getSession();
    if (!session.user) throw redirect({ to: '/sign-in' });
    if (session.mustSetPassword) throw redirect({ to: '/reset-password' });
    // Organization screens need an active organization.
    const userLevel = ['/organizations', '/profile', '/notifications', '/invitations'];
    if (!session.organizationId && !userLevel.includes(location.pathname)) {
      throw redirect({ to: '/organizations' });
    }
  },
  component: () => (
    <Shell>
      <Outlet />
    </Shell>
  ),
});

const organizationsRoute = createRoute({
  getParentRoute: () => app,
  path: '/organizations',
  component: OrganizationsPage,
});
const organizationRoute = createRoute({
  getParentRoute: () => app,
  path: '/organization',
  component: OrganizationPage,
});
const itemsRoute = createRoute({ getParentRoute: () => app, path: '/items', component: ItemsPage });
const sitesRoute = createRoute({ getParentRoute: () => app, path: '/sites', component: SitesPage });
const departmentsRoute = createRoute({
  getParentRoute: () => app,
  path: '/departments',
  component: DepartmentsPage,
});
const membersRoute = createRoute({
  getParentRoute: () => app,
  path: '/members',
  component: MembersPage,
});
const rolesRoute = createRoute({ getParentRoute: () => app, path: '/roles', component: RolesPage });
const documentsRoute = createRoute({
  getParentRoute: () => app,
  path: '/documents',
  component: DocumentsPage,
});
const auditRoute = createRoute({ getParentRoute: () => app, path: '/audit', component: AuditPage });
const notificationsRoute = createRoute({
  getParentRoute: () => app,
  path: '/notifications',
  component: NotificationsPage,
});
const profileRoute = createRoute({
  getParentRoute: () => app,
  path: '/profile',
  component: ProfilePage,
});

// -- Production Management (docs/DEV_SECTIONS/B), loaded on first visit --------------------------------------------------
const productionRoutes = [
  createRoute({
    getParentRoute: () => app,
    path: '/production',
    component: lazyRouteComponent(
      () => import('./pages/ProductionFloorPages'),
      'ProductionDashboardPage',
    ),
  }),
  createRoute({
    getParentRoute: () => app,
    path: '/production-orders',
    component: lazyRouteComponent(
      () => import('./pages/ProductionOrdersPage'),
      'ProductionOrdersPage',
    ),
  }),
  createRoute({
    getParentRoute: () => app,
    path: '/production-orders/$orderId',
    component: lazyRouteComponent(
      () => import('./pages/ProductionOrderDetailPage'),
      'ProductionOrderDetailPage',
    ),
  }),
  createRoute({
    getParentRoute: () => app,
    path: '/work-queue',
    component: lazyRouteComponent(() => import('./pages/ProductionFloorPages'), 'WorkQueuePage'),
  }),
  createRoute({
    getParentRoute: () => app,
    path: '/wip',
    component: lazyRouteComponent(() => import('./pages/ProductionFloorPages'), 'WipPage'),
  }),
  createRoute({
    getParentRoute: () => app,
    path: '/boms',
    component: lazyRouteComponent(() => import('./pages/DefinitionPages'), 'BomsPage'),
  }),
  createRoute({
    getParentRoute: () => app,
    path: '/boms/$bomId',
    component: lazyRouteComponent(() => import('./pages/DefinitionPages'), 'BomDetailPage'),
  }),
  createRoute({
    getParentRoute: () => app,
    path: '/routings',
    component: lazyRouteComponent(() => import('./pages/DefinitionPages'), 'RoutingsPage'),
  }),
  createRoute({
    getParentRoute: () => app,
    path: '/routings/$routingId',
    component: lazyRouteComponent(() => import('./pages/DefinitionPages'), 'RoutingDetailPage'),
  }),
  createRoute({
    getParentRoute: () => app,
    path: '/resources',
    component: lazyRouteComponent(() => import('./pages/ResourcesPage'), 'ResourcesPage'),
  }),
] as const;

// -- Machine & Asset Management (docs/DEV_SECTIONS/C), loaded on first visit --------------------------
/** Optional filters a list page accepts in its URL. */
export interface ListSearch {
  status?: string;
  tab?: string;
  view?: string;
}

const machinePage = <P extends string>(
  path: P,
  load: () => Promise<Record<string, unknown>>,
  name: string,
) =>
  createRoute({
    getParentRoute: () => app,
    path,
    component: lazyRouteComponent(load as never, name as never),
  });

const machineRoutes = [
  machinePage('/machines', () => import('./pages/MachinePages'), 'MachinesDashboardPage'),
  machinePage('/machines/registry', () => import('./pages/MachinePages'), 'MachineRegistryPage'),
  machinePage(
    '/machines/$machineId',
    () => import('./pages/MachineDetailPage'),
    'MachineDetailPage',
  ),
  createRoute({
    getParentRoute: () => app,
    path: '/machine-status',
    validateSearch: (search: Record<string, unknown>): { status?: string } =>
      typeof search.status === 'string' ? { status: search.status } : {},
    component: lazyRouteComponent(() => import('./pages/MachinePages'), 'MachineStatusPage'),
  }),
  machinePage(
    '/machine-utilization',
    () => import('./pages/MachinePages'),
    'MachineUtilizationPage',
  ),
  machinePage(
    '/machine-availability',
    () => import('./pages/MachinePages'),
    'MachineAvailabilityPage',
  ),
  machinePage(
    '/machine-suitability',
    () => import('./pages/MachinePages'),
    'MachineSuitabilityPage',
  ),
  machinePage(
    '/asset-locations',
    () => import('./pages/MachineSettingsPages'),
    'AssetLocationsPage',
  ),
  machinePage(
    '/machine-settings',
    () => import('./pages/MachineSettingsPages'),
    'MachineSettingsPage',
  ),
  machinePage('/sensors', () => import('./pages/SensorPages'), 'SensorsPage'),
  machinePage('/sensors/$sensorId', () => import('./pages/SensorPages'), 'SensorDetailPage'),
] as const;

// -- Workforce Management (docs/DEV_SECTIONS/D), loaded on first visit -----------------------------
const workforceRoutes = [
  machinePage('/workforce', () => import('./pages/WorkforcePages'), 'WorkforceDashboardPage'),
  machinePage('/workforce/employees', () => import('./pages/WorkforcePages'), 'EmployeesPage'),
  machinePage(
    '/workforce/employees/$employeeId',
    () => import('./pages/EmployeeDetailPage'),
    'EmployeeDetailPage',
  ),
  machinePage(
    '/workforce/qualifications',
    () => import('./pages/WorkforcePages'),
    'QualificationsPage',
  ),
  machinePage('/workforce/shifts', () => import('./pages/WorkforceOpsPages'), 'ShiftsPage'),
  machinePage('/workforce/attendance', () => import('./pages/WorkforceOpsPages'), 'AttendancePage'),
  machinePage(
    '/workforce/working-hours',
    () => import('./pages/WorkforceOpsPages'),
    'WorkingHoursPage',
  ),
  machinePage(
    '/workforce/availability',
    () => import('./pages/WorkforceOpsPages'),
    'AvailabilityPage',
  ),
  machinePage(
    '/workforce/assignments',
    () => import('./pages/WorkforceOpsPages'),
    'AssignmentsPage',
  ),
  machinePage(
    '/workforce/settings',
    () => import('./pages/WorkforcePages'),
    'WorkforceSettingsPage',
  ),
  machinePage('/workforce/tasks', () => import('./pages/WorkforceOpsPages'), 'TasksPage'),
  machinePage('/workforce/me', () => import('./pages/WorkforcePages'), 'MyWorkPage'),
] as const;

// -- Inventory & Materials Management (docs/DEV_SECTIONS/E), loaded on first visit --------------
const inv = () => import('./pages/InventoryPages');
const invOps = () => import('./pages/InventoryOpsPages');
const mnt = () => import('./pages/MaintenancePages');
const mntOps = () => import('./pages/MaintenanceOpsPages');
// -- Maintenance Management (docs/DEV_SECTIONS/F), loaded on first visit -------------------------
const maintenanceRoutes = [
  machinePage('/maintenance', mnt, 'MaintenanceDashboardPage'),
  createRoute({
    getParentRoute: () => app,
    path: '/maintenance/work-orders',
    validateSearch: (search: Record<string, unknown>): { status?: string } =>
      typeof search.status === 'string' ? { status: search.status } : {},
    component: lazyRouteComponent(mnt, 'WorkOrdersPage'),
  }),
  machinePage('/maintenance/work-orders/$workOrderId', mnt, 'WorkOrderDetailPage'),
  machinePage('/maintenance/assignments', mnt, 'AssignmentsPage'),
  machinePage('/maintenance/preventive', mntOps, 'PreventivePage'),
  machinePage('/maintenance/preventive/$planId', mntOps, 'PlanDetailPage'),
  machinePage('/maintenance/procedures', mntOps, 'ProceduresPage'),
  machinePage('/maintenance/procedures/$procedureId', mntOps, 'ProcedureDetailPage'),
  machinePage('/maintenance/breakdowns', mntOps, 'BreakdownsPage'),
  machinePage('/maintenance/breakdowns/$breakdownId', mntOps, 'BreakdownDetailPage'),
  machinePage('/maintenance/downtime', mntOps, 'DowntimePage'),
  machinePage('/maintenance/history', mntOps, 'RepairHistoryPage'),
  machinePage('/maintenance/costs', mntOps, 'MaintenanceCostsPage'),
  machinePage('/maintenance/reports', mntOps, 'MaintenanceReportsPage'),
  machinePage('/maintenance/settings', mntOps, 'MaintenanceSettingsPage'),
];

// -- Quality Management (docs/DEV_SECTIONS/G), loaded on first visit ----------------------------
const qa = () => import('./pages/QualityPages');
const qaOps = () => import('./pages/QualityOpsPages');
const qualityRoutes = [
  machinePage('/quality', qa, 'QualityDashboardPage'),
  machinePage('/quality/inspections', qa, 'InspectionsPage'),
  machinePage('/quality/inspections/$inspectionId', qa, 'InspectionDetailPage'),
  machinePage('/quality/plans', qa, 'PlansPage'),
  machinePage('/quality/plans/$planId', qa, 'PlanDetailPage'),
  machinePage('/quality/batches', qa, 'BatchesPage'),
  machinePage('/quality/batches/$lotId', qa, 'BatchDetailPage'),
  machinePage('/quality/defects', qaOps, 'DefectsPage'),
  machinePage('/quality/defects/$defectId', qaOps, 'DefectDetailPage'),
  machinePage('/quality/ncrs', qaOps, 'NcrsPage'),
  machinePage('/quality/ncrs/$ncrId', qaOps, 'NcrDetailPage'),
  machinePage('/quality/capa', qaOps, 'CapasPage'),
  machinePage('/quality/capa/$capaId', qaOps, 'CapaDetailPage'),
  machinePage('/quality/checkpoints', qaOps, 'CheckpointLibraryPage'),
  machinePage('/quality/approvals', qaOps, 'ApprovalsPage'),
  machinePage('/quality/reports', qaOps, 'QualityReportsPage'),
  machinePage('/quality/settings', qaOps, 'QualitySettingsPage'),
] as const;

// -- Procurement Management (docs/DEV_SECTIONS/H), loaded on first visit ------------------------
const proc = () => import('./pages/ProcurementPages');
const procOps = () => import('./pages/ProcurementOpsPages');
/** A list page that a dashboard tile can open pre-filtered (?status=…&tab=…&view=…). */
const listPage = <P extends string>(
  path: P,
  load: () => Promise<Record<string, unknown>>,
  name: string,
) =>
  createRoute({
    getParentRoute: () => app,
    path,
    validateSearch: (search: Record<string, unknown>): ListSearch =>
      Object.fromEntries(
        (['status', 'tab', 'view'] as const)
          .filter((k) => typeof search[k] === 'string')
          .map((k) => [k, search[k] as string]),
      ),
    component: lazyRouteComponent(load as never, name as never),
  });

const procurementRoutes = [
  machinePage('/procurement', proc, 'ProcurementDashboardPage'),
  machinePage('/procurement/suppliers', proc, 'SuppliersPage'),
  machinePage('/procurement/suppliers/$supplierId', proc, 'SupplierDetailPage'),
  listPage('/procurement/requisitions', proc, 'RequisitionsPage'),
  machinePage('/procurement/requisitions/$requisitionId', proc, 'RequisitionDetailPage'),
  listPage('/procurement/demand', proc, 'DemandSignalsPage'),
  listPage('/procurement/approvals', proc, 'ProcurementApprovalsPage'),
  listPage('/procurement/rfqs', procOps, 'RfqsPage'),
  machinePage('/procurement/rfqs/$rfqId', procOps, 'RfqDetailPage'),
  listPage('/procurement/orders', procOps, 'PurchaseOrdersPage'),
  machinePage('/procurement/orders/$orderId', procOps, 'PurchaseOrderDetailPage'),
  listPage('/procurement/deliveries', procOps, 'DeliveriesPage'),
  machinePage('/procurement/deliveries/$deliveryId', procOps, 'DeliveryDetailPage'),
  listPage('/procurement/receipts', procOps, 'GoodsReceiptsPage'),
  machinePage('/procurement/receipts/$receiptId', procOps, 'GoodsReceiptDetailPage'),
  machinePage('/procurement/history', procOps, 'ProcurementHistoryPage'),
  machinePage('/procurement/reports', procOps, 'ProcurementReportsPage'),
  machinePage('/procurement/settings', procOps, 'ProcurementSettingsPage'),
] as const;

// -- Planning & Scheduling (docs/DEV_SECTIONS/I), loaded on first visit --------------------------
const plan = () => import('./pages/PlanningPages');
const planOps = () => import('./pages/PlanningOpsPages');
const planningRoutes = [
  machinePage('/planning', plan, 'PlanningDashboardPage'),
  listPage('/planning/plans', plan, 'ProductionPlansPage'),
  machinePage('/planning/plans/$planId', plan, 'ProductionPlanDetailPage'),
  listPage('/planning/runs', plan, 'SchedulingRunsPage'),
  machinePage('/planning/runs/$runId', plan, 'SchedulingRunDetailPage'),
  listPage('/planning/schedules', plan, 'SchedulesPage'),
  machinePage('/planning/schedules/$scheduleId', plan, 'ScheduleDetailPage'),
  listPage('/planning/revisions', planOps, 'RevisionsPage'),
  machinePage('/planning/revisions/$revisionId', planOps, 'RevisionDetailPage'),
  listPage('/planning/exceptions', planOps, 'ExceptionsPage'),
  machinePage('/planning/exceptions/$exceptionId', planOps, 'ExceptionDetailPage'),
  machinePage('/planning/capacity', planOps, 'CapacityPlansPage'),
  machinePage('/planning/capacity/$capacityPlanId', planOps, 'CapacityPlanDetailPage'),
  listPage('/planning/resources', planOps, 'ResourceAvailabilityPage'),
  listPage('/planning/materials', planOps, 'MaterialPlanningPage'),
  machinePage('/planning/priorities', planOps, 'PrioritiesPage'),
  machinePage('/planning/reports', planOps, 'PlanningReportsPage'),
  machinePage('/planning/settings', planOps, 'PlanningSettingsPage'),
] as const;

// -- Workflow & Approval Management (docs/DEV_SECTIONS/J), loaded on first visit ----------------
const wf = () => import('./pages/WorkflowPages');
const wfAdmin = () => import('./pages/WorkflowAdminPages');
const workflowRoutes = [
  machinePage('/workflow', wf, 'WorkflowOverviewPage'),
  listPage('/workflow/tasks', wf, 'MyTasksPage'),
  listPage('/workflow/requests', wf, 'RequestsPage'),
  machinePage('/workflow/requests/$requestId', wf, 'RequestDetailPage'),
  listPage('/workflow/changes', wf, 'ChangeRequestsPage'),
  machinePage('/workflow/changes/$changeId', wf, 'ChangeRequestDetailPage'),
  machinePage('/workflow/history', wf, 'WorkflowHistoryPage'),
  machinePage('/workflow/reports', wf, 'WorkflowReportsPage'),
  listPage('/workflow/definitions', wfAdmin, 'DefinitionsPage'),
  machinePage('/workflow/definitions/$definitionId', wfAdmin, 'DefinitionDetailPage'),
  listPage('/workflow/exceptions', wfAdmin, 'ExceptionsPage'),
  machinePage('/workflow/exceptions/$exceptionId', wfAdmin, 'ExceptionDetailPage'),
  machinePage('/workflow/escalations', wfAdmin, 'EscalationsPage'),
  machinePage('/workflow/rules', wfAdmin, 'RulesPage'),
  machinePage('/workflow/delegations', wfAdmin, 'DelegationsPage'),
  machinePage('/workflow/settings', wfAdmin, 'WorkflowSettingsPage'),
] as const;

// -- Cost & Performance Management (docs/DEV_SECTIONS/K), loaded on first visit -----------------
const cp = () => import('./pages/CostPerformancePages');
const cpOps = () => import('./pages/CostPerformanceOpsPages');
const cpInsights = () => import('./pages/CostInsightsPage');
const costPerformanceRoutes = [
  machinePage('/cost-performance', cp, 'CostOverviewPage'),
  machinePage('/cost-performance/production-costs', cp, 'ProductionCostsPage'),
  machinePage('/cost-performance/production-costs/$orderId', cp, 'ProductionCostDetailPage'),
  machinePage('/cost-performance/materials', cp, 'MaterialCostsPage'),
  machinePage('/cost-performance/labor', cp, 'LaborCostsPage'),
  machinePage('/cost-performance/maintenance-costs', cp, 'MaintenanceCostsPage'),
  machinePage('/cost-performance/quality-costs', cp, 'QualityCostsPage'),
  machinePage('/cost-performance/machines', cpOps, 'MachinePerformancePage'),
  machinePage('/cost-performance/machines/$machineId', cpOps, 'MachinePerformanceDetailPage'),
  machinePage('/cost-performance/oee', cpOps, 'OeePage'),
  machinePage('/cost-performance/downtime', cpOps, 'DowntimePage'),
  machinePage('/cost-performance/allocation', cpOps, 'AllocationPage'),
  machinePage('/cost-performance/adjustments', cpOps, 'AdjustmentsPage'),
  machinePage('/cost-performance/runs', cpOps, 'CalculationsPage'),
  machinePage('/cost-performance/insights', cpInsights, 'CostInsightsPage'),
  machinePage('/cost-performance/settings', cpOps, 'CostSettingsPage'),
] as const;

const inventoryRoutes = [
  machinePage('/inventory', inv, 'InventoryDashboardPage'),
  machinePage('/inventory/items', inv, 'InventoryItemsPage'),
  machinePage('/inventory/items/$itemId', inv, 'InventoryItemPage'),
  machinePage('/inventory/stock', inv, 'StockPage'),
  machinePage('/inventory/warehouses', inv, 'WarehousesPage'),
  machinePage('/inventory/warehouses/$warehouseId', inv, 'WarehouseDetailPage'),
  machinePage('/inventory/movements', invOps, 'MovementsPage'),
  machinePage('/inventory/movements/$movementId', invOps, 'MovementDetailPage'),
  machinePage('/inventory/reservations', invOps, 'ReservationsPage'),
  machinePage('/inventory/reservations/$reservationId', invOps, 'ReservationDetailPage'),
  machinePage('/inventory/lots', invOps, 'LotsPage'),
  machinePage('/inventory/lots/$lotId', invOps, 'LotDetailPage'),
  machinePage('/inventory/serials/$serialId', invOps, 'SerialDetailPage'),
  machinePage('/inventory/consumption', invOps, 'ConsumptionPage'),
  machinePage('/inventory/consumption/$recordId', invOps, 'ConsumptionDetailPage'),
  machinePage('/inventory/adjustments', invOps, 'AdjustmentsPage'),
  machinePage('/inventory/adjustments/$adjustmentId', invOps, 'AdjustmentDetailPage'),
  machinePage('/inventory/reports', inv, 'InventoryReportsPage'),
  machinePage('/inventory/settings', inv, 'InventorySettingsPage'),
] as const;

const index = createRoute({
  getParentRoute: () => app,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: getSession().organizationId ? '/sites' : '/organizations' });
  },
});
const item = createRoute({
  getParentRoute: () => app,
  path: '/items/$itemId',
  component: ItemDetailPage,
});
// Supabase invitation emails link here: same screen as /organizations.
const invitations = createRoute({
  getParentRoute: () => app,
  path: '/invitations',
  beforeLoad: () => {
    throw redirect({ to: '/organizations' });
  },
});

export const router = createRouter({
  routeTree: root.addChildren([
    signIn,
    resetPassword,
    app.addChildren([
      index,
      invitations,
      organizationsRoute,
      organizationRoute,
      itemsRoute,
      item,
      sitesRoute,
      departmentsRoute,
      membersRoute,
      rolesRoute,
      documentsRoute,
      auditRoute,
      notificationsRoute,
      profileRoute,
      ...productionRoutes,
      ...machineRoutes,
      ...workforceRoutes,
      ...inventoryRoutes,
      ...maintenanceRoutes,
      ...qualityRoutes,
      ...procurementRoutes,
      ...planningRoutes,
      ...workflowRoutes,
      ...costPerformanceRoutes,
    ]),
  ]),
  defaultPreload: 'intent',
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
