/**
 * Server state for Machine & Asset Management (docs/DEV_SECTIONS/C-machine-asset-management.md):
 * catalogs, asset locations, machines, operational status, utilization, availability,
 * meters, sensors, thresholds, integrations and the equipment timeline (resources-service).
 *
 * Every query lives under the `machines` root key; any mutation refreshes all of them,
 * because one status change moves the board, the dashboard, utilization and the timeline.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  AssetLocation,
  AvailabilityPeriod,
  CapabilityDefinition,
  ConnectivityEvent,
  DowntimeReason,
  IntegrationWithKey,
  LocationHistoryEntry,
  Machine,
  MachineAvailability,
  MachineCapability,
  MachineCategory,
  MachineDashboard,
  MachineDetail,
  MachineEvent,
  MachineManufacturer,
  MachineSpecification,
  MachineTelemetry,
  Meter,
  MeterReading,
  OperatingHours,
  Sensor,
  SensorIntegration,
  SensorReadings,
  SensorThreshold,
  SpecificationDefinition,
  StateInterval,
  StateTransition,
  StatusBoardEntry,
  StatusChangeResult,
  SuitabilityResult,
  ThresholdViolation,
  UtilizationReport,
  WorkstationAssignment,
  page,
  type AssignWorkstationBody,
  type CapabilityInput,
  type CatalogAction,
  type CreateAssetLocationBody,
  type CreateAvailabilityPeriodBody,
  type CreateIntegrationBody,
  type CreateMachineBody,
  type CreateMeterBody,
  type CreateSensorBody,
  type CreateThresholdBody,
  type LifecycleStatus,
  type MachineLifecycleAction,
  type OperationalStatus,
  type RecordMachineEventBody,
  type ReviseCapabilityBody,
  type ReviseSpecificationBody,
  type UpdateAvailabilityPeriodBody,
  type UpdateMeterBody,
  type RecordMeterReadingBody,
  type SensorAction,
  type SpecificationInput,
  type StatusTransitionBody,
  type SuitabilityQuery,
  type UpdateAssetLocationBody,
  type UpdateMachineBody,
  type UpdateSensorBody,
  type UtilizationGroupBy,
} from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

const ROOT = 'machines';

export const query = (params: Record<string, string | number | boolean | null | undefined>) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
};

function useMachineQuery<T>(
  key: unknown[],
  fn: () => Promise<T>,
  enabled = true,
  refetchInterval?: number,
) {
  const { organizationId } = useSession();
  return useQuery({
    queryKey: [ROOT, organizationId, ...key],
    queryFn: fn,
    enabled: Boolean(organizationId) && enabled,
    refetchInterval,
  });
}

function useMachineMutation<V, R>(fn: (variables: V) => Promise<R>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => client.invalidateQueries({ queryKey: [ROOT] }),
  });
}

const post = <T>(path: string, body: unknown, schema: z.ZodType<T>, version?: number) =>
  api(path, { method: 'POST', body, schema, command: true, version });
const patch = <T>(path: string, body: unknown, schema: z.ZodType<T>, version?: number) =>
  api(path, { method: 'PATCH', body, schema, command: true, version });

// -- catalogs ------------------------------------------------------------------------------------
export const CATALOGS = {
  'machine-categories': { label: 'Machine categories', schema: MachineCategory },
  'machine-manufacturers': { label: 'Manufacturers', schema: MachineManufacturer },
  'downtime-reasons': { label: 'Downtime reasons', schema: DowntimeReason },
  'capability-definitions': { label: 'Capabilities', schema: CapabilityDefinition },
  'specification-definitions': { label: 'Specifications', schema: SpecificationDefinition },
} as const;
export type CatalogPath = keyof typeof CATALOGS;
export type CatalogEntry =
  | MachineCategory
  | MachineManufacturer
  | DowntimeReason
  | CapabilityDefinition
  | SpecificationDefinition;

export function useCatalog<P extends CatalogPath>(path: P, status?: 'active' | 'inactive') {
  const schema = CATALOGS[path].schema as z.ZodType<CatalogEntry>;
  return useMachineQuery(
    ['catalog', path, status],
    async () => (await api(`/api/v1/${path}${query({ status })}`, { schema: page(schema) })).items,
  );
}

export const useMachineCategories = (status?: 'active') =>
  useCatalog('machine-categories', status) as ReturnType<typeof useQuery<MachineCategory[]>>;
export const useManufacturers = (status?: 'active') =>
  useCatalog('machine-manufacturers', status) as ReturnType<typeof useQuery<MachineManufacturer[]>>;
export const useDowntimeReasons = (status?: 'active') =>
  useCatalog('downtime-reasons', status) as ReturnType<typeof useQuery<DowntimeReason[]>>;
export const useCapabilityDefinitions = (status?: 'active') =>
  useCatalog('capability-definitions', status) as ReturnType<
    typeof useQuery<CapabilityDefinition[]>
  >;
export const useSpecificationDefinitions = (status?: 'active') =>
  useCatalog('specification-definitions', status) as ReturnType<
    typeof useQuery<SpecificationDefinition[]>
  >;

export function useSaveCatalogEntry() {
  return useMachineMutation(
    (input: {
      path: CatalogPath;
      entry?: CatalogEntry;
      body: Record<string, unknown>;
    }): Promise<CatalogEntry> => {
      const schema = CATALOGS[input.path].schema as z.ZodType<CatalogEntry>;
      return input.entry
        ? patch(`/api/v1/${input.path}/${input.entry.id}`, input.body, schema, input.entry.version)
        : post(`/api/v1/${input.path}`, input.body, schema);
    },
  );
}

export function useCatalogAction() {
  return useMachineMutation(
    (input: { path: CatalogPath; entry: CatalogEntry; action: CatalogAction; reason?: string }) =>
      post(
        `/api/v1/${input.path}/${input.entry.id}/${input.action}`,
        { reason: input.reason || null },
        CATALOGS[input.path].schema as z.ZodType<CatalogEntry>,
        input.entry.version,
      ),
  );
}

// -- asset locations -----------------------------------------------------------------------------
export function useAssetLocations(siteId?: string | null) {
  return useMachineQuery(
    ['locations', siteId],
    async () =>
      (
        await api(`/api/v1/asset-locations${query({ site_id: siteId })}`, {
          schema: page(AssetLocation),
        })
      ).items,
  );
}

export function useSaveLocation() {
  return useMachineMutation(
    (input: {
      location?: AssetLocation;
      create?: CreateAssetLocationBody;
      changes?: UpdateAssetLocationBody;
    }) =>
      input.location
        ? patch(
            `/api/v1/asset-locations/${input.location.id}`,
            input.changes ?? {},
            AssetLocation,
            input.location.version,
          )
        : post('/api/v1/asset-locations', input.create, AssetLocation),
  );
}

export function useLocationAction() {
  return useMachineMutation(
    (input: { location: AssetLocation; action: CatalogAction; reason?: string }) =>
      post(
        `/api/v1/asset-locations/${input.location.id}/${input.action}`,
        { reason: input.reason || null },
        AssetLocation,
        input.location.version,
      ),
  );
}

// -- machines --------------------------------------------------------------------------------------
export interface MachineFilters {
  siteId?: string | null;
  categoryId?: string | null;
  lifecycleStatus?: LifecycleStatus | null;
  operationalStatus?: OperationalStatus | null;
  locationId?: string | null;
  workCenterId?: string | null;
  includeRetired?: boolean;
  q?: string;
}

const machineParams = (f: MachineFilters) => ({
  site_id: f.siteId,
  category_id: f.categoryId,
  lifecycle_status: f.lifecycleStatus,
  operational_status: f.operationalStatus,
  location_id: f.locationId,
  work_center_id: f.workCenterId,
  include_retired: f.includeRetired ? 'true' : undefined,
  q: f.q?.trim(),
});

export function useMachines(filters: MachineFilters) {
  return useMachineQuery(
    ['list', filters],
    async () =>
      (
        await api(`/api/v1/machines${query({ ...machineParams(filters), limit: 500 })}`, {
          schema: page(Machine),
        })
      ).items,
  );
}

export function useStatusBoard(filters: MachineFilters) {
  return useMachineQuery(
    ['board', filters],
    () =>
      api(`/api/v1/machines/status-board${query({ ...machineParams(filters), limit: 500 })}`, {
        schema: z.array(StatusBoardEntry),
      }),
    true,
    30_000,
  );
}

export function useMachineDashboard(filters: {
  siteId?: string | null;
  categoryId?: string | null;
  locationId?: string | null;
}) {
  return useMachineQuery(['dashboard', filters], () =>
    api(
      `/api/v1/machines/dashboard${query({
        site_id: filters.siteId,
        category_id: filters.categoryId,
        location_id: filters.locationId,
      })}`,
      { schema: MachineDashboard },
    ),
  );
}

export interface WindowFilter {
  from?: string | null;
  to?: string | null;
}

export function useUtilization(
  filters: WindowFilter & {
    siteId?: string | null;
    categoryId?: string | null;
    groupBy: UtilizationGroupBy;
  },
) {
  return useMachineQuery(['utilization', filters], () =>
    api(
      `/api/v1/machines/utilization${query({
        site_id: filters.siteId,
        category_id: filters.categoryId,
        group_by: filters.groupBy,
        from: filters.from,
        to: filters.to,
      })}`,
      { schema: UtilizationReport },
    ),
  );
}

export function useAvailabilityBoard(
  filters: WindowFilter & { siteId?: string | null; workCenterId?: string | null },
) {
  return useMachineQuery(['availability', filters], () =>
    api(
      `/api/v1/machines/availability${query({
        site_id: filters.siteId,
        work_center_id: filters.workCenterId,
        from: filters.from,
        to: filters.to,
      })}`,
      { schema: z.array(MachineAvailability) },
    ),
  );
}

export function useSuitability() {
  return useMutation({
    mutationFn: (body: SuitabilityQuery) =>
      api('/api/v1/machines/suitability', {
        method: 'POST',
        body,
        schema: z.array(SuitabilityResult),
      }),
  });
}

export function useMachine(id: string) {
  return useMachineQuery(['detail', id], () =>
    api(`/api/v1/machines/${id}`, { schema: MachineDetail }),
  );
}

export function useRegisterMachine() {
  return useMachineMutation((body: CreateMachineBody) => post('/api/v1/machines', body, Machine));
}

export function useUpdateMachine() {
  return useMachineMutation((input: { machine: Machine; changes: UpdateMachineBody }) =>
    patch(`/api/v1/machines/${input.machine.id}`, input.changes, Machine, input.machine.version),
  );
}

export function useMachineLifecycle() {
  return useMachineMutation(
    (input: { machine: Machine; action: MachineLifecycleAction; reason?: string }) =>
      post(
        `/api/v1/machines/${input.machine.id}/${input.action}`,
        { reason: input.reason || null },
        Machine,
        input.machine.version,
      ),
  );
}

export function useRelocateMachine() {
  return useMachineMutation(
    (input: { machine: Machine; locationId: string; reason?: string | null }) =>
      post(
        `/api/v1/machines/${input.machine.id}/relocate`,
        { location_id: input.locationId, reason: input.reason || null },
        Machine,
        input.machine.version,
      ),
  );
}

export function useLifecycleHistory(id: string) {
  return useMachineQuery(['lifecycle-history', id], () =>
    api(`/api/v1/machines/${id}/lifecycle-history`, { schema: z.array(StateTransition) }),
  );
}

export function useLocationHistory(id: string) {
  return useMachineQuery(['location-history', id], () =>
    api(`/api/v1/machines/${id}/location-history`, { schema: z.array(LocationHistoryEntry) }),
  );
}

// assignments, specifications, capabilities
export function useAssignments(id: string, history = false) {
  return useMachineQuery(['assignments', id, history], () =>
    api(`/api/v1/machines/${id}/workstation-assignments${query({ history: history || null })}`, {
      schema: z.array(WorkstationAssignment),
    }),
  );
}

export function useAssignWorkstation() {
  return useMachineMutation((input: { machineId: string; body: AssignWorkstationBody }) =>
    post(
      `/api/v1/machines/${input.machineId}/workstation-assignments`,
      input.body,
      WorkstationAssignment,
    ),
  );
}

export function useEndAssignment() {
  return useMachineMutation((input: { machineId: string; assignmentId: string }) =>
    post(
      `/api/v1/machines/${input.machineId}/workstation-assignments/${input.assignmentId}/end`,
      { reason: null },
      WorkstationAssignment,
    ),
  );
}

export function useSpecifications(id: string, history = false) {
  return useMachineQuery(['specs', id, history], () =>
    api(`/api/v1/machines/${id}/specifications${query({ history: history || null })}`, {
      schema: z.array(MachineSpecification),
    }),
  );
}

export function useAddSpecification() {
  return useMachineMutation((input: { machineId: string; body: SpecificationInput }) =>
    post(`/api/v1/machines/${input.machineId}/specifications`, input.body, MachineSpecification),
  );
}

export function useEndSpecification() {
  return useMachineMutation((input: { machineId: string; specId: string; reason?: string }) =>
    post(
      `/api/v1/machines/${input.machineId}/specifications/${input.specId}/end`,
      { reason: input.reason || null },
      MachineSpecification,
    ),
  );
}

export function useCapabilities(id: string, history = false) {
  return useMachineQuery(['capabilities', id, history], () =>
    api(`/api/v1/machines/${id}/capabilities${query({ history: history || null })}`, {
      schema: z.array(MachineCapability),
    }),
  );
}

export function useAddCapability() {
  return useMachineMutation((input: { machineId: string; body: CapabilityInput }) =>
    post(`/api/v1/machines/${input.machineId}/capabilities`, input.body, MachineCapability),
  );
}

export function useEndCapability() {
  return useMachineMutation((input: { machineId: string; capabilityId: string }) =>
    post(
      `/api/v1/machines/${input.machineId}/capabilities/${input.capabilityId}/end`,
      { reason: null },
      MachineCapability,
    ),
  );
}

// operational status
export function useStatusHistory(id: string, window: WindowFilter = {}) {
  return useMachineQuery(['status-history', id, window], () =>
    api(`/api/v1/machines/${id}/status-history${query({ from: window.from, to: window.to })}`, {
      schema: z.array(StateInterval),
    }),
  );
}

export function useChangeStatus() {
  return useMachineMutation((input: { machineId: string; body: StatusTransitionBody }) =>
    post(`/api/v1/machines/${input.machineId}/status-transitions`, input.body, StatusChangeResult),
  );
}

export function useAssignIntervalReason() {
  return useMachineMutation(
    (input: {
      machineId: string;
      intervalId: string;
      reasonCodeId: string | null;
      reason?: string | null;
    }) =>
      patch(
        `/api/v1/machines/${input.machineId}/status-history/${input.intervalId}`,
        { reason_code_id: input.reasonCodeId, reason: input.reason || null },
        StateInterval,
      ),
  );
}

export function useReclassifyInterval() {
  return useMachineMutation(
    (input: { machineId: string; intervalId: string; status: OperationalStatus; reason: string }) =>
      post(
        `/api/v1/machines/${input.machineId}/status-history/${input.intervalId}/reclassify`,
        { status: input.status, reason: input.reason },
        StateInterval,
      ),
  );
}

export function useMachineUtilization(id: string, window: WindowFilter = {}) {
  return useMachineQuery(['machine-utilization', id, window], () =>
    api(`/api/v1/machines/${id}/utilization${query({ from: window.from, to: window.to })}`, {
      schema: UtilizationReport,
    }),
  );
}

// availability
export function useMachineAvailability(id: string) {
  return useMachineQuery(['machine-availability', id], () =>
    api(`/api/v1/machines/${id}/availability`, { schema: MachineAvailability }),
  );
}

export function useCreateAvailabilityPeriod() {
  return useMachineMutation((input: { machineId: string; body: CreateAvailabilityPeriodBody }) =>
    post(
      `/api/v1/machines/${input.machineId}/availability-periods`,
      input.body,
      AvailabilityPeriod,
    ),
  );
}

export function useCancelAvailabilityPeriod() {
  return useMachineMutation((input: { period: AvailabilityPeriod; reason?: string }) =>
    post(
      `/api/v1/machines/${input.period.machine_id}/availability-periods/${input.period.id}/cancel`,
      { reason: input.reason || null },
      AvailabilityPeriod,
      input.period.version,
    ),
  );
}

// meters
export function useMeters(id: string) {
  return useMachineQuery(['meters', id], () =>
    api(`/api/v1/machines/${id}/meters`, { schema: z.array(Meter) }),
  );
}

export function useCreateMeter() {
  return useMachineMutation((input: { machineId: string; body: CreateMeterBody }) =>
    post(`/api/v1/machines/${input.machineId}/meters`, input.body, Meter),
  );
}

export function useMeterReadings(id: string, meterId?: string | null) {
  return useMachineQuery(['meter-readings', id, meterId], () =>
    api(`/api/v1/machines/${id}/meter-readings${query({ meter_id: meterId, limit: 200 })}`, {
      schema: z.array(MeterReading),
    }),
  );
}

export function useRecordMeterReading() {
  return useMachineMutation((input: { machineId: string; body: RecordMeterReadingBody }) =>
    post(`/api/v1/machines/${input.machineId}/meter-readings`, input.body, MeterReading),
  );
}

export function useOperatingHours(id: string, window: WindowFilter = {}) {
  return useMachineQuery(['operating-hours', id, window], () =>
    api(`/api/v1/machines/${id}/operating-hours${query({ from: window.from, to: window.to })}`, {
      schema: OperatingHours,
    }),
  );
}

// history
/** Equipment timeline, newest first, 100 events per page. */
export function useMachineHistory(id: string, category?: string | null) {
  const { organizationId } = useSession();
  return useInfiniteQuery({
    queryKey: [ROOT, organizationId, 'history', id, category],
    enabled: Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(`/api/v1/machines/${id}/history${query({ category, limit: 100, cursor: pageParam })}`, {
        schema: page(MachineEvent),
      }),
    getNextPageParam: (last) => last.next_cursor,
  });
}

export function useRecordMachineEvent() {
  return useMachineMutation((input: { machineId: string; body: RecordMachineEventBody }) =>
    post(`/api/v1/machines/${input.machineId}/events`, input.body, MachineEvent),
  );
}

// telemetry of one machine
export function useMachineTelemetry(id: string, enabled = true) {
  return useMachineQuery(
    ['telemetry', id],
    () => api(`/api/v1/machines/${id}/telemetry`, { schema: MachineTelemetry }),
    enabled,
  );
}

// -- sensors ---------------------------------------------------------------------------------------
export interface SensorFilters {
  siteId?: string | null;
  machineId?: string | null;
  stale?: boolean | null;
  q?: string;
}

export function useSensors(filters: SensorFilters) {
  return useMachineQuery(
    ['sensors', filters],
    async () =>
      (
        await api(
          `/api/v1/sensors${query({
            site_id: filters.siteId,
            machine_id: filters.machineId,
            stale: filters.stale === null || filters.stale === undefined ? null : filters.stale,
            q: filters.q?.trim(),
            limit: 500,
          })}`,
          { schema: page(Sensor) },
        )
      ).items,
  );
}

export function useSensor(id: string) {
  return useMachineQuery(['sensor', id], () => api(`/api/v1/sensors/${id}`, { schema: Sensor }));
}

export function useSaveSensor() {
  return useMachineMutation(
    (input: { sensor?: Sensor; create?: CreateSensorBody; changes?: UpdateSensorBody }) =>
      input.sensor
        ? patch(
            `/api/v1/sensors/${input.sensor.id}`,
            input.changes ?? {},
            Sensor,
            input.sensor.version,
          )
        : post('/api/v1/sensors', input.create, Sensor),
  );
}

export function useSensorAction() {
  return useMachineMutation(
    (input: { sensor: Sensor; action: SensorAction | 'uninstall'; reason?: string }) =>
      post(
        `/api/v1/sensors/${input.sensor.id}/${input.action}`,
        { reason: input.reason || null },
        Sensor,
        input.sensor.version,
      ),
  );
}

export function useInstallSensor() {
  return useMachineMutation((input: { sensor: Sensor; machineId: string }) =>
    post(
      `/api/v1/sensors/${input.sensor.id}/install`,
      { machine_id: input.machineId },
      Sensor,
      input.sensor.version,
    ),
  );
}

export function useSensorReadings(id: string, window: WindowFilter & { resolution?: string }) {
  return useMachineQuery(['sensor-readings', id, window], () =>
    api(
      `/api/v1/sensors/${id}/readings${query({
        from: window.from,
        to: window.to,
        resolution: window.resolution,
      })}`,
      { schema: SensorReadings },
    ),
  );
}

export function useSensorConnectivity(id: string) {
  return useMachineQuery(['sensor-connectivity', id], () =>
    api(`/api/v1/sensors/${id}/connectivity`, { schema: z.array(ConnectivityEvent) }),
  );
}

export function useThresholds(id: string) {
  return useMachineQuery(['thresholds', id], () =>
    api(`/api/v1/sensors/${id}/thresholds`, { schema: z.array(SensorThreshold) }),
  );
}

export function useCreateThreshold() {
  return useMachineMutation((input: { sensorId: string; body: CreateThresholdBody }) =>
    post(`/api/v1/sensors/${input.sensorId}/thresholds`, input.body, SensorThreshold),
  );
}

export function useThresholdAction() {
  return useMachineMutation((input: { threshold: SensorThreshold; action: CatalogAction }) =>
    post(
      `/api/v1/sensors/${input.threshold.sensor_id}/thresholds/${input.threshold.id}/${input.action}`,
      { reason: null },
      SensorThreshold,
      input.threshold.version,
    ),
  );
}

export function useSensorViolations(id: string) {
  return useMachineQuery(['sensor-violations', id], () =>
    api(`/api/v1/sensors/${id}/threshold-violations`, { schema: z.array(ThresholdViolation) }),
  );
}

export function useSensorHistory(id: string) {
  return useMachineQuery(['sensor-history', id], () =>
    api(`/api/v1/sensors/${id}/history`, { schema: z.array(StateTransition) }),
  );
}

// integrations
export function useIntegrations(siteId?: string | null) {
  return useMachineQuery(['integrations', siteId], () =>
    api(`/api/v1/sensor-integrations${query({ site_id: siteId })}`, {
      schema: z.array(SensorIntegration),
    }),
  );
}

export function useCreateIntegration() {
  return useMachineMutation((body: CreateIntegrationBody) =>
    post('/api/v1/sensor-integrations', body, IntegrationWithKey),
  );
}

export function useRotateIntegrationKey() {
  return useMachineMutation((integration: SensorIntegration) =>
    post(
      `/api/v1/sensor-integrations/${integration.id}/rotate-key`,
      {},
      IntegrationWithKey,
      integration.version,
    ),
  );
}

export function useRevokeIntegration() {
  return useMachineMutation((input: { integration: SensorIntegration; reason?: string }) =>
    post(
      `/api/v1/sensor-integrations/${input.integration.id}/revoke`,
      { reason: input.reason || null },
      SensorIntegration,
      input.integration.version,
    ),
  );
}

// -- paged lists (registry, sensors) -----------------------------------------------------------------
const PAGE_SIZE = 100;

export function useMachinePages(filters: MachineFilters) {
  const { organizationId } = useSession();
  return useInfiniteQuery({
    queryKey: [ROOT, organizationId, 'pages', filters],
    enabled: Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(
        `/api/v1/machines${query({ ...machineParams(filters), limit: PAGE_SIZE, cursor: pageParam })}`,
        { schema: page(Machine) },
      ),
    getNextPageParam: (last) => last.next_cursor,
  });
}

export function useSensorPages(filters: SensorFilters) {
  const { organizationId } = useSession();
  return useInfiniteQuery({
    queryKey: [ROOT, organizationId, 'sensor-pages', filters],
    enabled: Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(
        `/api/v1/sensors${query({
          site_id: filters.siteId,
          machine_id: filters.machineId,
          stale: filters.stale === null || filters.stale === undefined ? null : filters.stale,
          q: filters.q?.trim(),
          limit: PAGE_SIZE,
          cursor: pageParam,
        })}`,
        { schema: page(Sensor) },
      ),
    getNextPageParam: (last) => last.next_cursor,
  });
}

// -- edits ---------------------------------------------------------------------------------------------
export function useWorkstationMachines(workstationId: string | null) {
  return useMachineQuery(
    ['workstation-machines', workstationId],
    () =>
      api(`/api/v1/workstations/${workstationId}/machines`, {
        schema: z.array(WorkstationAssignment),
      }),
    Boolean(workstationId),
  );
}

export function useReviseSpecification() {
  return useMachineMutation(
    (input: { machineId: string; specId: string; body: ReviseSpecificationBody }) =>
      patch(
        `/api/v1/machines/${input.machineId}/specifications/${input.specId}`,
        input.body,
        MachineSpecification,
      ),
  );
}

export function useReviseCapability() {
  return useMachineMutation(
    (input: { machineId: string; capabilityId: string; body: ReviseCapabilityBody }) =>
      patch(
        `/api/v1/machines/${input.machineId}/capabilities/${input.capabilityId}`,
        input.body,
        MachineCapability,
      ),
  );
}

export function useUpdateMeter() {
  return useMachineMutation((input: { meter: Meter; changes: UpdateMeterBody }) =>
    patch(
      `/api/v1/machines/${input.meter.machine_id}/meters/${input.meter.id}`,
      input.changes,
      Meter,
      input.meter.version,
    ),
  );
}

export function useUpdateAvailabilityPeriod() {
  return useMachineMutation(
    (input: { period: AvailabilityPeriod; changes: UpdateAvailabilityPeriodBody }) =>
      patch(
        `/api/v1/machines/${input.period.machine_id}/availability-periods/${input.period.id}`,
        input.changes,
        AvailabilityPeriod,
        input.period.version,
      ),
  );
}

export function useUpdateThreshold() {
  return useMachineMutation((input: { threshold: SensorThreshold; value: string }) =>
    patch(
      `/api/v1/sensors/${input.threshold.sensor_id}/thresholds/${input.threshold.id}`,
      { value: input.value },
      SensorThreshold,
      input.threshold.version,
    ),
  );
}
