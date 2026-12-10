import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  ActionIcon,
  AppShell,
  Box,
  Burger,
  Collapse,
  Group,
  Indicator,
  Kbd,
  Menu,
  ScrollArea,
  Select,
  Text,
  TextInput,
  Tooltip,
  UnstyledButton,
  useComputedColorScheme,
  useMantineColorScheme,
} from '@mantine/core';
import { useDisclosure, useHotkeys } from '@mantine/hooks';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useAccess } from '../api/access';
import { useSites } from '../api/hooks';
import {
  useMyOrganizations,
  useNotifications,
  useProfile,
  useUpdateProfile,
} from '../api/platform';
import { setSession, signOut, useSession } from '../api/session';
import { colorSchemeOf, getDisplayLocale, setDisplayLocale } from '../lib/preferences';
import { useChooseOrganization } from '../pages/OrganizationsPage';
import {
  IconBell,
  IconBox,
  IconBuilding,
  IconCalendar,
  IconCart,
  IconChart,
  IconChevronDown,
  IconChevronRight,
  IconCpu,
  IconFactory,
  IconFlow,
  IconLayers,
  IconLogo,
  IconLogout,
  IconMoon,
  IconRefresh,
  IconSearch,
  IconShield,
  IconSun,
  IconSwitch,
  IconUser,
  IconUsers,
  IconWrench,
  type IconProps,
} from './Icons';

/** Navigation; an entry shows when the user holds its permission (or one of them) somewhere. */
const NAV = [
  {
    to: '/production',
    label: 'Production',
    hint: 'Dashboard',
    permission: 'production.order.read',
  },
  {
    to: '/production-orders',
    label: 'Production orders',
    hint: 'Plan, release, track',
    permission: 'production.order.read',
  },
  {
    to: '/work-queue',
    label: 'Work queue',
    hint: 'Shop floor',
    permission: 'production.work_order.read',
  },
  { to: '/wip', label: 'Work in progress', hint: 'WIP', permission: 'production.order.read' },
  { to: '/items', label: 'Items', hint: 'Item master', permission: 'product_definition.item.read' },
  {
    to: '/boms',
    label: 'BOMs',
    hint: 'Bills of materials',
    permission: 'product_definition.bom.read',
  },
  {
    to: '/routings',
    label: 'Routings',
    hint: 'Operations',
    permission: 'product_definition.routing.read',
  },
  {
    to: '/resources',
    label: 'Work centers',
    hint: 'Workstations',
    permission: 'resources.work_center.read',
  },
  {
    to: '/machines',
    label: 'Machines',
    hint: 'Fleet overview',
    permission: 'resources.machine.read',
  },
  {
    to: '/machine-status',
    label: 'Machine status',
    hint: 'Live board',
    permission: 'resources.machine.read',
  },
  {
    to: '/machine-utilization',
    label: 'Utilization',
    hint: 'Running vs planned',
    permission: 'resources.machine.read',
  },
  {
    to: '/machine-availability',
    label: 'Machine availability',
    hint: 'Reservations, free time',
    permission: 'resources.machine.read',
  },
  {
    to: '/machine-suitability',
    label: 'Find a machine',
    hint: 'By capability',
    permission: 'resources.machine.read',
  },
  {
    to: '/sensors',
    label: 'Sensors',
    hint: 'Telemetry',
    permission: 'resources.sensor.read',
  },
  {
    to: '/asset-locations',
    label: 'Asset locations',
    hint: 'Buildings, areas, cells',
    permission: 'resources.asset_location.read',
  },
  {
    to: '/machine-settings',
    label: 'Machine settings',
    hint: 'Catalogs, integrations',
    permission: 'resources.machine.read',
  },
  {
    to: '/workforce',
    label: 'Workforce',
    hint: 'Dashboard',
    permission: 'workforce.employee.read',
  },
  {
    to: '/workforce/employees',
    label: 'Employees',
    hint: 'Registry',
    permission: 'workforce.employee.read',
  },
  {
    to: '/workforce/qualifications',
    label: 'Qualifications',
    hint: 'Skills, certificates',
    permission: 'workforce.skill.read',
  },
  {
    to: '/workforce/shifts',
    label: 'Shifts & roster',
    hint: 'Schedule',
    permission: 'workforce.shift.read',
  },
  {
    to: '/workforce/attendance',
    label: 'Attendance',
    hint: 'Clock events',
    permission: 'workforce.attendance.read',
  },
  {
    to: '/workforce/working-hours',
    label: 'Working hours',
    hint: 'Overtime, approvals',
    permission: 'workforce.working_time.read',
  },
  {
    to: '/workforce/availability',
    label: 'Workforce availability',
    hint: 'Who is free',
    permission: 'workforce.availability.read',
  },
  {
    to: '/workforce/assignments',
    label: 'Assignments',
    hint: 'Work orders, stations',
    permission: 'workforce.task_assignment.read',
  },
  {
    to: '/workforce/tasks',
    label: 'Tasks',
    hint: 'Who works on what',
    permission: 'workforce.task_assignment.read',
  },
  {
    to: '/workforce/settings',
    label: 'Workforce settings',
    hint: 'Catalogs, policies',
    permission: 'workforce.catalog.manage',
  },
  {
    to: '/workforce/me',
    label: 'My work',
    hint: 'Tasks, clock in',
    permission: 'workforce.task_assignment.read',
  },
  {
    to: '/inventory',
    label: 'Inventory',
    hint: 'Overview',
    permission: 'inventory.stock.read',
  },
  {
    to: '/inventory/items',
    label: 'Inventory items',
    hint: 'Stock by item',
    permission: 'inventory.item.read',
  },
  {
    to: '/inventory/stock',
    label: 'Stock',
    hint: 'Balances, ledger',
    permission: 'inventory.stock.read',
  },
  {
    to: '/inventory/warehouses',
    label: 'Warehouses',
    hint: 'Locations',
    permission: 'inventory.warehouse.read',
  },
  {
    to: '/inventory/movements',
    label: 'Stock movements',
    hint: 'Receive, issue, move',
    permission: 'inventory.movement.read',
  },
  {
    to: '/inventory/reservations',
    label: 'Reservations',
    hint: 'Material allocation',
    permission: 'inventory.reservation.read',
  },
  {
    to: '/inventory/lots',
    label: 'Lots & serials',
    hint: 'Traceability',
    permission: 'inventory.stock.read',
  },
  {
    to: '/inventory/consumption',
    label: 'Consumption',
    hint: 'Planned vs actual',
    permission: 'inventory.consumption.read',
  },
  {
    to: '/inventory/adjustments',
    label: 'Adjustments',
    hint: 'Counts, corrections',
    permission: 'inventory.adjustment.read',
  },
  {
    to: '/inventory/reports',
    label: 'Inventory reports',
    hint: 'Valuation, aging',
    permission: 'inventory.report.read',
  },
  {
    to: '/inventory/settings',
    label: 'Inventory settings',
    hint: 'Units, policy',
    permission: 'inventory.item.read',
  },
  {
    to: '/maintenance',
    label: 'Maintenance',
    hint: 'Overview',
    permission: 'maintenance.work_order.read',
  },
  {
    to: '/maintenance/work-orders',
    label: 'Maintenance work orders',
    hint: 'Plan, execute, close',
    permission: 'maintenance.work_order.read',
  },
  {
    to: '/maintenance/preventive',
    label: 'Preventive maintenance',
    hint: 'Plans, schedules',
    permission: 'maintenance.preventive.read',
  },
  {
    to: '/maintenance/procedures',
    label: 'Procedures',
    hint: 'Checklists',
    permission: 'maintenance.preventive.read',
  },
  {
    to: '/maintenance/breakdowns',
    label: 'Breakdowns & defects',
    hint: 'Failures, RCA',
    permission: 'maintenance.breakdown.read',
  },
  {
    to: '/maintenance/assignments',
    label: 'Technician assignments',
    hint: 'My work, board',
    permission: 'maintenance.work_order.read',
  },
  {
    to: '/maintenance/downtime',
    label: 'Maintenance downtime',
    hint: 'Phases, availability',
    permission: 'maintenance.downtime.read',
  },
  {
    to: '/maintenance/history',
    label: 'Repair history',
    hint: 'By machine',
    permission: 'maintenance.work_order.read',
  },
  {
    to: '/maintenance/costs',
    label: 'Maintenance costs',
    hint: 'Estimate vs actual',
    permission: 'maintenance.cost.read',
  },
  {
    to: '/maintenance/reports',
    label: 'Maintenance reports',
    hint: 'MTBF, MTTR, compliance',
    permission: 'maintenance.report.read',
  },
  {
    to: '/maintenance/settings',
    label: 'Maintenance settings',
    hint: 'Types, codes, rates',
    permission: 'maintenance.work_order.read',
  },
  {
    to: '/quality',
    label: 'Quality',
    hint: 'Overview',
    permission: 'quality.report.read',
  },
  {
    to: '/quality/inspections',
    label: 'Inspections',
    hint: 'Execute, review',
    permission: 'quality.inspection.read',
  },
  {
    to: '/quality/plans',
    label: 'Inspection plans',
    hint: 'Versions, checkpoints',
    permission: 'quality.plan.read',
  },
  {
    to: '/quality/checkpoints',
    label: 'Checkpoint library',
    hint: 'Reusable checkpoints',
    permission: 'quality.plan.read',
  },
  {
    to: '/quality/batches',
    label: 'Batch quality',
    hint: 'Hold, release',
    permission: 'quality.batch.read',
  },
  {
    to: '/quality/defects',
    label: 'Quality defects',
    hint: 'Report, disposition',
    permission: 'quality.defect.read',
  },
  {
    to: '/quality/ncrs',
    label: 'Non-conformances',
    hint: 'NCR workflow',
    permission: 'quality.ncr.read',
  },
  {
    to: '/quality/capa',
    label: 'CAPA',
    hint: 'Root cause, actions',
    permission: 'quality.capa.read',
  },
  {
    to: '/quality/approvals',
    label: 'Quality approvals',
    hint: 'Release, deviations',
    permission: 'quality.batch.read',
  },
  {
    to: '/quality/reports',
    label: 'Quality reports',
    hint: 'Pass rate, Pareto',
    permission: 'quality.report.read',
  },
  {
    to: '/quality/settings',
    label: 'Quality settings',
    hint: 'Policy, codes',
    permission: 'quality.plan.read',
  },
  {
    to: '/procurement',
    label: 'Procurement',
    hint: 'Overview',
    permission: 'procurement.report.read',
  },
  {
    to: '/procurement/requisitions',
    label: 'Purchase requisitions',
    hint: 'Request, approve',
    permission: 'procurement.requisition.read',
  },
  {
    to: '/procurement/demand',
    label: 'Demand signals',
    hint: 'Reorder, shortages',
    permission: 'procurement.requisition.read',
  },
  {
    to: '/procurement/suppliers',
    label: 'Suppliers',
    hint: 'Directory, qualification',
    permission: 'procurement.supplier.read',
  },
  {
    to: '/procurement/rfqs',
    label: 'RFQs & quotations',
    hint: 'Compare, award',
    permission: 'procurement.rfq.read',
  },
  {
    to: '/procurement/approvals',
    label: 'Procurement approvals',
    hint: 'Pending decisions',
    permission: [
      'procurement.approval.decide',
      'procurement.requisition.approve',
      'procurement.po.approve',
      'procurement.supplier.approve',
    ],
  },
  {
    to: '/procurement/orders',
    label: 'Purchase orders',
    hint: 'Issue, confirm, amend',
    permission: 'procurement.po.read',
  },
  {
    to: '/procurement/deliveries',
    label: 'Supplier deliveries',
    hint: 'Tracking, delays',
    permission: 'procurement.po.read',
  },
  {
    to: '/procurement/receipts',
    label: 'Goods receipts',
    hint: 'Receive, post',
    permission: 'procurement.receipt.read',
  },
  {
    to: '/procurement/history',
    label: 'Procurement history',
    hint: 'Timeline, prices',
    permission: 'procurement.po.read',
  },
  {
    to: '/procurement/reports',
    label: 'Procurement reports',
    hint: 'Spend, performance',
    permission: 'procurement.report.read',
  },
  {
    to: '/procurement/settings',
    label: 'Procurement settings',
    hint: 'Policy, approvals',
    permission: 'procurement.supplier.read',
  },
  {
    to: '/planning',
    label: 'Planning',
    hint: 'Overview',
    permission: ['planning.report.read', 'planning.plan.read', 'planning.schedule.read'],
  },
  {
    to: '/planning/plans',
    label: 'Production plans',
    hint: 'Plan, approve, release',
    permission: 'planning.plan.read',
  },
  {
    to: '/planning/schedules',
    label: 'Schedules',
    hint: 'Gantt, publish',
    permission: 'planning.schedule.read',
  },
  {
    to: '/planning/runs',
    label: 'Scheduling runs',
    hint: 'Generate, diagnose',
    permission: 'planning.schedule.read',
  },
  {
    to: '/planning/revisions',
    label: 'Schedule revisions',
    hint: 'Reschedule, approve',
    permission: 'planning.schedule.read',
  },
  {
    to: '/planning/exceptions',
    label: 'Planning exceptions',
    hint: 'Breakdowns, delays',
    permission: ['planning.schedule.read', 'planning.exception.manage'],
  },
  {
    to: '/planning/capacity',
    label: 'Capacity planning',
    hint: 'Load, bottlenecks',
    permission: 'planning.capacity.read',
  },
  {
    to: '/planning/resources',
    label: 'Resource availability',
    hint: 'Machines, people',
    permission: 'planning.resource.read',
  },
  {
    to: '/planning/materials',
    label: 'Material planning',
    hint: 'Readiness, shortages',
    permission: 'planning.material.read',
  },
  {
    to: '/planning/priorities',
    label: 'Production priorities',
    hint: 'Rank, override',
    permission: 'planning.plan.read',
  },
  {
    to: '/planning/reports',
    label: 'Planning reports',
    hint: 'Adherence, utilization',
    permission: 'planning.report.read',
  },
  {
    to: '/planning/settings',
    label: 'Planning settings',
    hint: 'Calendars, rules',
    permission: ['planning.config.manage', 'planning.plan.read'],
  },
  {
    to: '/workflow',
    label: 'Workflow',
    hint: 'Approvals overview',
    permission: [
      'workflow.report.read',
      'workflow.request.read',
      'workflow.task.decide',
      'workflow.request.create',
    ],
  },
  {
    to: '/workflow/tasks',
    label: 'My approvals',
    hint: 'Decide, delegate',
    permission: ['workflow.task.decide', 'workflow.request.manage'],
  },
  {
    to: '/workflow/requests',
    label: 'Approval requests',
    hint: 'Submit, track',
    permission: ['workflow.request.read', 'workflow.request.create', 'workflow.request.manage'],
  },
  {
    to: '/workflow/changes',
    label: 'Change requests',
    hint: 'Production changes',
    permission: 'workflow.change.read',
  },
  {
    to: '/workflow/exceptions',
    label: 'Exceptions',
    hint: 'Detect, resolve',
    permission: 'workflow.exception.read',
  },
  {
    to: '/workflow/escalations',
    label: 'Escalations',
    hint: 'Overdue, SLA',
    permission: 'workflow.escalation.read',
  },
  {
    to: '/workflow/definitions',
    label: 'Workflow designer',
    hint: 'Definitions, versions',
    permission: ['workflow.definition.read', 'workflow.definition.manage'],
  },
  {
    to: '/workflow/rules',
    label: 'Approval rules',
    hint: 'Authority, SoD',
    permission: ['workflow.rule.read', 'workflow.rule.manage'],
  },
  {
    to: '/workflow/delegations',
    label: 'Delegations',
    hint: 'Out of office',
    permission: ['workflow.delegation.manage', 'workflow.delegation.admin', 'workflow.task.decide'],
  },
  {
    to: '/workflow/history',
    label: 'Workflow history',
    hint: 'Audit trail',
    permission: ['workflow.audit.read', 'workflow.request.manage'],
  },
  {
    to: '/workflow/reports',
    label: 'Workflow reports',
    hint: 'Turnaround, KPIs',
    permission: 'workflow.report.read',
  },
  {
    to: '/workflow/settings',
    label: 'Workflow settings',
    hint: 'Policies, types',
    permission: ['workflow.config.manage', 'workflow.exception.read'],
  },
  {
    to: '/cost-performance',
    label: 'Cost & performance',
    hint: 'Overview',
    permission: [
      'cost_performance.report.read',
      'cost_performance.cost.read',
      'cost_performance.performance.read',
    ],
  },
  {
    to: '/cost-performance/production-costs',
    label: 'Production costs',
    hint: 'Orders, variances',
    permission: 'cost_performance.cost.read',
  },
  {
    to: '/cost-performance/materials',
    label: 'Material costs',
    hint: 'Usage, prices',
    permission: 'cost_performance.cost_breakdown.read',
  },
  {
    to: '/cost-performance/labor',
    label: 'Labor costs',
    hint: 'Hours, efficiency',
    permission: 'cost_performance.labor_cost.read',
  },
  {
    to: '/cost-performance/machines',
    label: 'Machine performance',
    hint: 'Utilization, cost',
    permission: 'cost_performance.performance.read',
  },
  {
    to: '/cost-performance/oee',
    label: 'OEE',
    hint: 'Trend, losses',
    permission: 'cost_performance.performance.read',
  },
  {
    to: '/cost-performance/downtime',
    label: 'Downtime',
    hint: 'Registry, analysis',
    permission: 'cost_performance.performance.read',
  },
  {
    to: '/cost-performance/maintenance-costs',
    label: 'Maintenance costs',
    hint: 'By machine',
    permission: 'cost_performance.cost.read',
  },
  {
    to: '/cost-performance/quality-costs',
    label: 'Scrap & rework',
    hint: 'Cost of poor quality',
    permission: 'cost_performance.cost.read',
  },
  {
    to: '/cost-performance/allocation',
    label: 'Cost allocation',
    hint: 'Pools, rules',
    permission: ['cost_performance.allocation.manage', 'cost_performance.cost.read'],
  },
  {
    to: '/cost-performance/adjustments',
    label: 'Cost adjustments',
    hint: 'Approvals',
    permission: [
      'cost_performance.adjustment.create',
      'cost_performance.adjustment.approve',
      'cost_performance.cost.read',
    ],
  },
  {
    to: '/cost-performance/insights',
    label: 'Cost insights',
    hint: 'Anomalies, observations',
    permission: ['cost_performance.cost.read', 'cost_performance.performance.read'],
  },
  {
    to: '/cost-performance/runs',
    label: 'Calculations & data',
    hint: 'Runs, data quality',
    permission: [
      'cost_performance.calculation.run',
      'cost_performance.cost.read',
      'cost_performance.performance.read',
    ],
  },
  {
    to: '/cost-performance/settings',
    label: 'Cost settings',
    hint: 'Rates, calendars',
    permission: [
      'cost_performance.config.manage',
      'cost_performance.rate.read',
      'cost_performance.period.manage',
    ],
  },
  {
    to: '/sites',
    label: 'Plants',
    hint: 'Plants and warehouses',
    permission: 'organization.site.read',
  },
  {
    to: '/departments',
    label: 'Departments',
    hint: 'Structure',
    permission: 'organization.department.read',
  },
  {
    to: '/documents',
    label: 'Documents',
    hint: 'Files and versions',
    permission: 'organization.document.read',
  },
  {
    to: '/members',
    label: 'People',
    hint: 'Members and invitations',
    permission: 'organization.member.read',
  },
  { to: '/roles', label: 'Roles', hint: 'Permissions', permission: 'organization.role.read' },
  {
    to: '/audit',
    label: 'Audit log',
    hint: 'Who changed what',
    permission: 'organization.audit.read',
  },
  {
    to: '/organization',
    label: 'Organization',
    hint: 'Company profile',
    permission: 'organization.org.read',
  },
] as const;

type NavEntry = { to: (typeof NAV)[number]['to'] | '/organizations'; label: string; hint: string };

/** Sidebar sections; an entry belongs to the first group whose path prefix it carries. */
const GROUPS: {
  id: string;
  label: string;
  icon: ComponentType<IconProps>;
  prefixes: string[];
}[] = [
  {
    id: 'production',
    label: 'Production',
    icon: IconFactory,
    prefixes: ['/production', '/production-orders', '/work-queue', '/wip'],
  },
  {
    id: 'engineering',
    label: 'Product definition',
    icon: IconLayers,
    prefixes: ['/items', '/boms', '/routings'],
  },
  {
    id: 'assets',
    label: 'Machines & resources',
    icon: IconCpu,
    prefixes: [
      '/resources',
      '/machines',
      '/machine-status',
      '/machine-utilization',
      '/machine-availability',
      '/machine-suitability',
      '/machine-settings',
      '/sensors',
      '/asset-locations',
    ],
  },
  { id: 'workforce', label: 'Workforce', icon: IconUsers, prefixes: ['/workforce'] },
  { id: 'inventory', label: 'Inventory', icon: IconBox, prefixes: ['/inventory'] },
  { id: 'maintenance', label: 'Maintenance', icon: IconWrench, prefixes: ['/maintenance'] },
  { id: 'quality', label: 'Quality', icon: IconShield, prefixes: ['/quality'] },
  { id: 'procurement', label: 'Procurement', icon: IconCart, prefixes: ['/procurement'] },
  { id: 'planning', label: 'Planning', icon: IconCalendar, prefixes: ['/planning'] },
  { id: 'workflow', label: 'Workflow', icon: IconFlow, prefixes: ['/workflow'] },
  {
    id: 'cost',
    label: 'Cost & performance',
    icon: IconChart,
    prefixes: ['/cost-performance'],
  },
  {
    id: 'organization',
    label: 'Organization',
    icon: IconBuilding,
    prefixes: [
      '/sites',
      '/departments',
      '/documents',
      '/members',
      '/roles',
      '/audit',
      '/organization',
      '/organizations',
    ],
  },
];

/** Always shown: every member can switch organizations. */
const ORGANIZATIONS_ENTRY: NavEntry = {
  to: '/organizations',
  label: 'Organizations',
  hint: 'Switch, create, invitations',
};

/** Header titles for pages outside the sidebar. */
const PAGE_TITLES: Record<string, string> = {
  '/profile': 'My profile',
  '/notifications': 'Notifications',
};

const under = (pathname: string, prefix: string) =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

function groupOf(to: NavEntry['to']) {
  return GROUPS.find((g) => g.prefixes.some((p) => under(to, p)));
}

/** The one entry the current path belongs to: the longest matching path wins. */
function activeEntry(entries: NavEntry[], pathname: string): NavEntry | undefined {
  return entries.filter((e) => under(pathname, e.to)).sort((a, b) => b.to.length - a.to.length)[0];
}

const OPEN_GROUPS_KEY = 'mom.nav.open';

function readOpenGroups(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(OPEN_GROUPS_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** Applies the profile's saved colour scheme when it loads or changes. */
function ProfileColorScheme() {
  const profile = useProfile();
  const { setColorScheme } = useMantineColorScheme();
  const scheme = profile.data ? colorSchemeOf(profile.data) : null;
  useEffect(() => {
    if (scheme) setColorScheme(scheme);
  }, [scheme, setColorScheme]);
  return null;
}

function OrganizationSwitcher() {
  const session = useSession();
  const organizations = useMyOrganizations();
  const choose = useChooseOrganization();
  const active = (organizations.data ?? []).filter(
    (o) => o.status === 'active' && o.membership_status === 'active',
  );
  if (active.length === 0) return null;
  return (
    <Select
      aria-label="Organization"
      size="sm"
      w={210}
      visibleFrom="md"
      leftSection={<IconBuilding size={16} />}
      data={active.map((o) => ({ value: o.id, label: o.name }))}
      value={session.organizationId || null}
      placeholder="Choose organization"
      onChange={(v) => v && v !== session.organizationId && choose(v)}
      allowDeselect={false}
    />
  );
}

/** Plant filter for plant-specific screens (documents, and future modules). */
function PlantSelector() {
  const session = useSession();
  const sites = useSites();
  if (!session.organizationId || (sites.data?.length ?? 0) < 2) return null;
  return (
    <Select
      aria-label="Plant"
      size="sm"
      w={160}
      visibleFrom="lg"
      leftSection={<IconFactory size={16} />}
      data={[
        { value: '', label: 'All plants' },
        ...(sites.data ?? []).map((s) => ({ value: s.id, label: s.code })),
      ]}
      value={session.siteId}
      onChange={(v) => setSession({ siteId: v ?? '' })}
      allowDeselect={false}
    />
  );
}

function RefreshButton() {
  const client = useQueryClient();
  const fetching = useIsFetching() > 0;
  return (
    <Tooltip label="Refresh data">
      <ActionIcon
        variant="default"
        className="shell-icon-btn"
        aria-label="Refresh data"
        onClick={() => void client.invalidateQueries()}
      >
        <IconRefresh size={18} className={fetching ? 'spin' : undefined} />
      </ActionIcon>
    </Tooltip>
  );
}

function ColorSchemeButton() {
  const { setColorScheme } = useMantineColorScheme();
  const scheme = useComputedColorScheme('light');
  const profile = useProfile();
  const updateProfile = useUpdateProfile();
  return (
    <Tooltip label={scheme === 'light' ? 'Dark theme' : 'Light theme'}>
      <ActionIcon
        variant="default"
        className="shell-icon-btn"
        aria-label="Toggle colour scheme"
        onClick={() => {
          const next = scheme === 'light' ? 'dark' : 'light';
          setColorScheme(next);
          // Remember it on the profile so it follows the user (best effort).
          if (profile.data) {
            updateProfile.mutate({
              preferences: { ...profile.data.preferences, color_scheme: next },
            });
          }
        }}
      >
        {scheme === 'light' ? <IconMoon size={18} /> : <IconSun size={18} />}
      </ActionIcon>
    </Tooltip>
  );
}

function NotificationBell() {
  const navigate = useNavigate();
  const unread = useNotifications(true).data?.unread_count ?? 0;
  return (
    <Tooltip label="Notifications">
      <Indicator
        disabled={unread === 0}
        label={unread > 9 ? '9+' : unread}
        size={17}
        offset={5}
        color="red"
        withBorder
      >
        <ActionIcon
          variant="default"
          className="shell-icon-btn"
          aria-label="Notifications"
          onClick={() => void navigate({ to: '/notifications' })}
        >
          <IconBell size={18} />
        </ActionIcon>
      </Indicator>
    </Tooltip>
  );
}

function initialsOf(name: string): string {
  const parts = name
    .replace(/@.*/, '')
    .split(/[\s._-]+/)
    .filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : ''))
    .toUpperCase()
    .slice(0, 2);
}

function UserMenu() {
  const session = useSession();
  const profile = useProfile();
  const organizations = useMyOrganizations();
  const navigate = useNavigate();
  const client = useQueryClient();
  const name = profile.data?.full_name || session.user?.name || session.user?.email || '';
  const organization = organizations.data?.find((o) => o.id === session.organizationId)?.name;
  const avatar = profile.data?.avatar_url;
  return (
    <Menu position="bottom-end" width={240} withinPortal>
      <Menu.Target>
        <UnstyledButton aria-label="Account" className="shell-user">
          <span className="shell-avatar">
            {avatar ? <img src={avatar} alt="" /> : initialsOf(name) || <IconUser size={16} />}
          </span>
          <Box visibleFrom="sm" maw={170}>
            <Text size="sm" fw={600} lh={1.25} truncate>
              {name}
            </Text>
            <Text size="xs" c="dimmed" lh={1.25} truncate>
              {organization ?? session.user?.email}
            </Text>
          </Box>
          <Box visibleFrom="sm" c="dimmed" display="flex">
            <IconChevronDown size={14} />
          </Box>
        </UnstyledButton>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>{session.user?.email}</Menu.Label>
        <Menu.Item
          leftSection={<IconUser size={16} />}
          onClick={() => void navigate({ to: '/profile' })}
        >
          My profile
        </Menu.Item>
        <Menu.Item
          leftSection={<IconSwitch size={16} />}
          onClick={() => void navigate({ to: '/organizations' })}
        >
          Organizations
        </Menu.Item>
        <Menu.Divider />
        <Menu.Item
          color="red"
          leftSection={<IconLogout size={16} />}
          onClick={() =>
            void signOut().then(() => {
              client.clear();
              void navigate({ to: '/sign-in' });
            })
          }
        >
          Sign out
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}

function SidebarNav({
  entries,
  pathname,
  onNavigate,
}: {
  entries: NavEntry[];
  pathname: string;
  onNavigate: (to: NavEntry['to']) => void;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string[]>(readOpenGroups);
  const search = useRef<HTMLInputElement>(null);
  useHotkeys([['mod+K', () => search.current?.focus()]]);

  const active = activeEntry(entries, pathname);
  const activeGroup = active ? groupOf(active.to)?.id : undefined;
  const q = query.trim().toLowerCase();

  const sections = GROUPS.map((group) => ({
    group,
    items: entries.filter(
      (e) =>
        groupOf(e.to)?.id === group.id &&
        (!q || e.label.toLowerCase().includes(q) || e.hint.toLowerCase().includes(q)),
    ),
  })).filter((s) => s.items.length > 0);

  const toggle = (id: string) =>
    setOpen((current) => {
      const next = current.includes(id) ? current.filter((g) => g !== id) : [...current, id];
      localStorage.setItem(OPEN_GROUPS_KEY, JSON.stringify(next));
      return next;
    });

  return (
    <>
      <div className="shell-search">
        <TextInput
          ref={search}
          aria-label="Search menu"
          placeholder="Search menu…"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQuery('');
            if (e.key === 'Enter' && q) {
              const first = sections[0]?.items[0];
              if (first) {
                setQuery('');
                onNavigate(first.to);
              }
            }
          }}
          leftSection={<IconSearch size={16} />}
          rightSection={
            query ? undefined : (
              <Kbd size="xs" visibleFrom="sm">
                Ctrl K
              </Kbd>
            )
          }
          rightSectionWidth={56}
        />
      </div>
      <ScrollArea className="shell-nav" type="hover" scrollbarSize={6} style={{ flex: 1 }}>
        <nav aria-label="Main">
          {sections.map(({ group, items }) => {
            const expanded = Boolean(q) || group.id === activeGroup || open.includes(group.id);
            const GroupIcon = group.icon;
            // A one-entry group (or a filtered view) needs no header click to reach it.
            return (
              <div key={group.id}>
                <UnstyledButton
                  className="nav-group-head"
                  data-open={expanded || undefined}
                  data-current={group.id === activeGroup || undefined}
                  aria-expanded={expanded}
                  onClick={() => toggle(group.id)}
                >
                  <span className="nav-group-icon">
                    <GroupIcon size={16} />
                  </span>
                  {group.label}
                  <span className="nav-group-chevron">
                    <IconChevronRight size={14} />
                  </span>
                </UnstyledButton>
                <Collapse expanded={expanded} transitionDuration={160}>
                  <div className="nav-items">
                    {items.map((item) => (
                      <a
                        key={item.to}
                        href={item.to}
                        className="nav-item"
                        data-active={item === active || undefined}
                        aria-current={item === active ? 'page' : undefined}
                        onClick={(e) => {
                          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                          e.preventDefault();
                          onNavigate(item.to);
                        }}
                      >
                        {item.label}
                        <span className="nav-item-hint">{item.hint}</span>
                      </a>
                    ))}
                  </div>
                </Collapse>
              </div>
            );
          })}
          {sections.length === 0 && (
            <Text size="sm" c="dimmed" ta="center" py="md">
              No menu entries match “{query}”.
            </Text>
          )}
        </nav>
      </ScrollArea>
    </>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const [opened, { toggle, close }] = useDisclosure();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const session = useSession();
  const access = useAccess();
  // The profile language drives date/number formats. Set it before the page renders,
  // and remount the page when it changes so already-rendered values update.
  const profile = useProfile();
  const locale = profile.data?.locale;
  setDisplayLocale(locale);
  const entries: NavEntry[] = [
    ...(session.organizationId
      ? NAV.filter((item) => [item.permission].flat().some((p) => access.canAny(p)))
      : []),
    ORGANIZATIONS_ENTRY,
  ];
  const current = activeEntry(entries, pathname);
  const title = PAGE_TITLES[pathname] ?? (current && groupOf(current.to)?.label) ?? 'MOM Platform';
  const today = new Intl.DateTimeFormat(getDisplayLocale(), {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date());

  return (
    <AppShell
      layout="alt"
      header={{ height: 68 }}
      navbar={{ width: 272, breakpoint: 'sm', collapsed: { mobile: !opened } }}
      padding="lg"
      classNames={{ header: 'shell-header', navbar: 'shell-navbar', main: 'shell-main' }}
    >
      <ProfileColorScheme />
      <AppShell.Header>
        <Group h="100%" px="lg" justify="space-between" wrap="nowrap" gap="md">
          <Group gap="sm" wrap="nowrap" miw={0}>
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Menu" />
            <Box miw={0}>
              <div className="shell-title">{title}</div>
              <div className="shell-date">
                <IconCalendar size={13} />
                <span>{today}</span>
                {current && groupOf(current.to)?.label !== current.label && (
                  <Box component="span" visibleFrom="md">
                    · {current.label}
                  </Box>
                )}
              </div>
            </Box>
          </Group>
          <Group gap="sm" wrap="nowrap">
            <OrganizationSwitcher />
            <PlantSelector />
            <span className="shell-divider" />
            <RefreshButton />
            <ColorSchemeButton />
            <NotificationBell />
            <Box visibleFrom="sm" component="span" className="shell-divider" />
            <UserMenu />
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar>
        <div className="shell-brand">
          <span className="shell-logo">
            <IconLogo size={20} />
          </span>
          <div style={{ flex: 1 }}>
            <div className="shell-brand-name">MOM Platform</div>
            <div className="shell-brand-sub">Manufacturing ops</div>
          </div>
          <Burger
            opened={opened}
            onClick={close}
            hiddenFrom="sm"
            size="sm"
            aria-label="Close menu"
          />
        </div>
        <SidebarNav
          entries={entries}
          pathname={pathname}
          onNavigate={(to) => {
            void navigate({ to });
            close();
          }}
        />
      </AppShell.Navbar>
      <AppShell.Main key={locale ?? 'default'}>
        <div className="shell-page">{children}</div>
      </AppShell.Main>
    </AppShell>
  );
}
