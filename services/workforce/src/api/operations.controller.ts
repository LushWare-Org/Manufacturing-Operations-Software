/**
 * Workstation and task assignments, work-order workforce, attendance (records, events,
 * corrections, devices, integrations, ingestion), dashboard and self-service (plan §5.1, §5.3).
 */
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AttendanceBatch,
  AttendanceEventQuery,
  AttendanceQuery,
  DEVICE_ACTIONS,
  EmployeePlanningLoad,
  EmployeePlanningLoadQuery,
  TaskAssignmentListQuery,
  WorkforceDashboardQuery,
  type AttendanceSyncLog,
} from '@mom/contracts';
import { ValidationFailed, type Clock } from '@mom/kernel';
import {
  ApiResult,
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  Public,
  UuidPipe,
  ZodPipe,
  commandMetadata,
  decodeCursor,
  encodeCursor,
  principalScope,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import {
  AssignWorkOrder,
  CreateTaskAssignment,
  CreateWorkstationAssignment,
  EndWorkstationAssignment,
  ReassignTask,
  TaskAction,
  TASK_SELECT,
  UpdateTaskAssignment,
  WS_SELECT,
  taskView,
  taskViews,
  timeLogView,
  workstationAssignmentViews,
} from '../application/assignments';
import {
  ChangeAttendanceDeviceStatus,
  CorrectAttendance,
  CreateAttendanceDevice,
  CreateAttendanceIntegration,
  IngestAttendanceBatch,
  IntegrationKeyAction,
  ReconcileAttendance,
  RecordAttendanceEvent,
  SelfClock,
  UpdateAttendanceDevice,
  deviceView,
  integrationView,
  linkedEmployee,
} from '../application/attendance';
import { PERMISSIONS as P, getEmployee } from '../application/common';
import { employeePlanningLoad } from '../application/planning-reservations';
import {
  RateLimited,
  RateLimiter,
  authenticateIntegration,
  integrationPrincipal,
} from '../application/ingestion';
import {
  attendanceEvents,
  attendanceRecords,
  dashboard,
  listTasks,
  myWork,
  workOrderWorkforce,
} from '../application/queries';
import { iso, rows, where } from '../infrastructure/sql';
import { Api, checkAction } from './support';

const body = (b: unknown) => (b && typeof b === 'object' ? (b as Record<string, unknown>) : {});
const limiter = new RateLimiter();

@Controller('api/v1/workforce')
@ApiTags('workforce-operations')
export class OperationsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- workstation assignments ---------------------------------------------------------------------
  @Get('workstations/:id/employees')
  workstationEmployees(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(z.object({ include_ended: z.enum(['true', 'false']).optional() })))
    q: { include_ended?: string },
  ) {
    return this.api.read(principal, P.EMPLOYEE_READ, async (tx) =>
      workstationAssignmentViews(
        tx,
        await rows(
          tx,
          sql`${WS_SELECT} WHERE a.workstation_id = ${id} ${q.include_ended === 'true' ? sql`` : sql`AND a.status = 'active'`}
              ORDER BY a.start_at DESC`,
        ),
        this.api.now(),
      ),
    );
  }

  @Get('employees/:id/workstation-assignments')
  employeeWorkstations(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.api.read(principal, P.EMPLOYEE_READ, async (tx) => {
      await getEmployee(tx, id);
      return workstationAssignmentViews(
        tx,
        await rows(tx, sql`${WS_SELECT} WHERE a.employee_id = ${id} ORDER BY a.start_at DESC`),
        this.api.now(),
      );
    });
  }

  /** Planning's crew bookings of the employee from the published schedules (I §12.2). */
  @Get('employees/:id/planning-load')
  @ApiResult(EmployeePlanningLoad)
  employeePlanningLoad(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(EmployeePlanningLoadQuery))
    q: z.output<typeof EmployeePlanningLoadQuery>,
  ) {
    const from = q.from ? new Date(q.from) : this.api.now();
    const to = q.to ? new Date(q.to) : new Date(from.getTime() + 14 * 86_400_000);
    if (to <= from) {
      throw new ValidationFailed('"to" must be after "from"', { code: 'INVALID_RANGE' });
    }
    return this.api.read(principal, P.EMPLOYEE_READ, async (tx) => {
      await getEmployee(tx, id);
      return employeePlanningLoad(tx, id, from, to);
    });
  }

  @Post('employees/:id/workstation-assignments')
  assignWorkstation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      CreateWorkstationAssignment,
      { ...body(b), employee_id: id },
      principal,
      request,
      reply,
    );
  }

  @Post('workstation-assignments/:id/:action')
  endWorkstation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, ['end', 'cancel'] as const);
    return this.api.run(
      EndWorkstationAssignment,
      { ...body(b), id, action },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // -- work orders and tasks -----------------------------------------------------------------------
  @Get('work-orders/:id/assignments')
  workOrderAssignments(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.api.read(principal, P.TASK_READ, (tx) =>
      listTasks(tx, sql`t.work_order_id = ${id}`),
    );
  }

  @Post('work-orders/:id/assignments')
  assignWorkOrder(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      AssignWorkOrder,
      { ...body(b), work_order_id: id },
      principal,
      request,
      reply,
    );
  }

  @Get('work-orders/:id/workforce')
  workOrderWorkforce(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.api.read(principal, P.TASK_READ, (tx) => workOrderWorkforce(tx, id));
  }

  @Get('employees/:id/task-assignments')
  employeeTasks(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.TASK_READ, async (tx) => {
      await getEmployee(tx, id);
      return listTasks(tx, sql`t.employee_id = ${id}`);
    });
  }

  @Get('task-assignments')
  tasks(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(TaskAssignmentListQuery)) q: z.output<typeof TaskAssignmentListQuery>,
  ) {
    const after = decodeCursor(q.cursor);
    const statuses = q.status
      ? q.status
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    return this.api.read(principal, P.TASK_READ, async (tx) => {
      const list = await rows<Record<string, unknown>>(
        tx,
        sql`${TASK_SELECT} WHERE ${where([
          q.site_id ? sql`t.site_id = ${q.site_id}` : null,
          q.employee_id ? sql`t.employee_id = ${q.employee_id}` : null,
          q.work_order_id ? sql`t.work_order_id = ${q.work_order_id}` : null,
          statuses.length
            ? sql`t.status IN (${sql.join(
                statuses.map((s) => sql`${s}`),
                sql`, `,
              )})`
            : null,
          q.from ? sql`(t.planned_end_at IS NULL OR t.planned_end_at > ${new Date(q.from)})` : null,
          q.to ? sql`t.planned_start_at < ${new Date(q.to)}` : null,
          after ? sql`t.id < ${after}` : null,
        ])} ORDER BY t.id DESC LIMIT ${q.limit + 1}`,
      );
      const items = await taskViews(tx, list.slice(0, q.limit));
      const last = list.length > q.limit ? list[q.limit - 1] : undefined;
      return { items, next_cursor: last ? encodeCursor(last.id as string) : null };
    });
  }

  @Post('task-assignments')
  createTask(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateTaskAssignment, b, principal, request, reply);
  }

  @Get('task-assignments/:id')
  task(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.TASK_READ, (tx) => taskView(tx, id));
  }

  @Patch('task-assignments/:id')
  updateTask(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateTaskAssignment, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Get('task-assignments/:id/time-logs')
  timeLogs(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.TASK_READ, async (tx) => {
      await taskView(tx, id);
      const list = await rows<Record<string, unknown>>(
        tx,
        sql`SELECT * FROM workforce.task_time_log WHERE task_assignment_id = ${id} ORDER BY started_at`,
      );
      return list.map(timeLogView);
    });
  }

  @Post('task-assignments/:id/reassign')
  reassign(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(ReassignTask, { ...body(b), id }, principal, request, reply, {
      versioned: true,
    });
  }

  /** Start/pause/complete (also self-service by the assigned employee) and cancel. */
  @Post('task-assignments/:id/:action')
  taskAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, ['start', 'pause', 'complete', 'cancel'] as const);
    return this.api.run(TaskAction, { ...body(b), id, action }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- attendance ----------------------------------------------------------------------------------
  @Get('attendance')
  attendance(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(AttendanceQuery)) q: z.output<typeof AttendanceQuery>,
  ) {
    return this.api.read(principal, P.ATTENDANCE_READ, (tx) => attendanceRecords(tx, q));
  }

  @Get('attendance/exceptions')
  exceptions(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(AttendanceQuery)) q: z.output<typeof AttendanceQuery>,
  ) {
    return this.api.read(principal, P.ATTENDANCE_READ, (tx) =>
      attendanceRecords(tx, { ...q, exceptions_only: true }),
    );
  }

  @Get('employees/:id/attendance')
  employeeAttendance(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(AttendanceQuery)) q: z.output<typeof AttendanceQuery>,
  ) {
    return this.api.read(principal, P.ATTENDANCE_READ, async (tx) => {
      await getEmployee(tx, id);
      return attendanceRecords(tx, { ...q, employee_id: id });
    });
  }

  @Get('attendance/events')
  events(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(AttendanceEventQuery)) q: z.output<typeof AttendanceEventQuery>,
  ) {
    return this.api.read(principal, P.ATTENDANCE_READ, (tx) => attendanceEvents(tx, q));
  }

  @Post('attendance/events')
  recordEvent(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RecordAttendanceEvent, b, principal, request, reply);
  }

  @Post('attendance/clock')
  clock(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SelfClock, b, principal, request, reply);
  }

  @Post('attendance/reconcile')
  reconcile(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(ReconcileAttendance, b, principal, request, reply);
  }

  @Post('attendance/corrections')
  correct(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CorrectAttendance, b, principal, request, reply);
  }

  // -- devices and integrations --------------------------------------------------------------------
  @Get('attendance/devices')
  devices(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(z.object({ site_id: z.uuid().optional() }))) q: { site_id?: string },
  ) {
    return this.api.read(principal, P.ATTENDANCE_READ, async (tx) =>
      (
        await rows<Record<string, unknown>>(
          tx,
          sql`SELECT * FROM workforce.attendance_device ${q.site_id ? sql`WHERE site_id = ${q.site_id}` : sql``} ORDER BY site_id, device_code`,
        )
      ).map(deviceView),
    );
  }

  @Post('attendance/devices')
  createDevice(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateAttendanceDevice, b, principal, request, reply);
  }

  @Patch('attendance/devices/:id')
  updateDevice(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateAttendanceDevice, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('attendance/devices/:id/:action')
  deviceAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, DEVICE_ACTIONS);
    return this.api.run(
      ChangeAttendanceDeviceStatus,
      { id, action, reason: body(b).reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Get('attendance/integrations')
  integrations(@CurrentPrincipal() principal: Principal) {
    return this.api.read(principal, P.ATTENDANCE_INTEGRATION, async (tx) =>
      (
        await rows<Record<string, unknown>>(
          tx,
          sql`SELECT * FROM workforce.attendance_integration ORDER BY site_id, code`,
        )
      ).map(integrationView),
    );
  }

  @Post('attendance/integrations')
  createIntegration(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateAttendanceIntegration, b, principal, request, reply);
  }

  @Post('attendance/integrations/:id/:action')
  integrationAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, ['rotate-key', 'revoke'] as const);
    return this.api.run(IntegrationKeyAction, { id, action }, principal, request, reply, {
      versioned: true,
    });
  }

  @Get('attendance/sync-logs')
  syncLogs(
    @CurrentPrincipal() principal: Principal,
    @Query(
      new ZodPipe(z.object({ integration_id: z.uuid().optional(), site_id: z.uuid().optional() })),
    )
    q: { integration_id?: string; site_id?: string },
  ): Promise<AttendanceSyncLog[]> {
    return this.api.read(principal, P.ATTENDANCE_INTEGRATION, async (tx) =>
      (
        await rows<Record<string, unknown>>(
          tx,
          sql`SELECT * FROM workforce.attendance_sync_log WHERE ${where([
            q.integration_id ? sql`integration_id = ${q.integration_id}` : null,
            q.site_id ? sql`site_id = ${q.site_id}` : null,
          ])} ORDER BY started_at DESC LIMIT 200`,
        )
      ).map((l) => ({
        id: l.id as string,
        site_id: l.site_id as string,
        integration_id: l.integration_id as string,
        started_at: iso(l.started_at),
        finished_at: iso(l.finished_at),
        received: l.received as number,
        accepted: l.accepted as number,
        duplicates: l.duplicates as number,
        invalid: l.invalid as number,
        unmatched: l.unmatched as number,
        status: l.status as AttendanceSyncLog['status'],
        error: (l.error as string) ?? null,
      })),
    );
  }

  /**
   * Attendance ingestion for time clocks and HR systems (plan §5.3): `X-Api-Key` and
   * `X-Organization-Id`; not a user session. `Idempotency-Key` is optional here: events
   * carry `external_event_id` for replay-safe delivery.
   */
  @Public()
  @Post('integrations/attendance')
  @HttpCode(200)
  async ingest(
    @Headers('x-api-key') apiKey: string | undefined,
    @Headers('x-organization-id') tenantId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
  ) {
    const now = this.api.now();
    // Authenticate before validating, so an unauthenticated caller learns nothing about the payload.
    const integration = await authenticateIntegration(this.api.db, tenantId, apiKey, now);
    if (!limiter.take(integration.id, now.getTime())) {
      throw new RateLimited('Too many attendance requests; slow down', { code: 'RATE_LIMITED' });
    }
    const batch = new ZodPipe(AttendanceBatch).transform(b);
    const result = await this.api.bus.execute(
      IngestAttendanceBatch,
      { ...batch, integration_id: integration.id, site_id: integration.siteId },
      integrationPrincipal(integration),
      commandMetadata({
        idempotencyKey: idempotencyKey ? idempotencyKey.slice(0, 200) : null,
        client: { ip: request.ip, user_agent: request.headers['user-agent'] ?? null },
      }),
    );
    return result.data;
  }

  // -- dashboard and self-service ------------------------------------------------------------------
  @Get('dashboard')
  dashboard(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(WorkforceDashboardQuery)) q: z.output<typeof WorkforceDashboardQuery>,
  ) {
    return this.api.read(principal, P.EMPLOYEE_READ, (tx) => dashboard(tx, q, this.api.now()));
  }

  /** The caller's own employee record, roster, tasks, attendance and hours. */
  @Get('me')
  me(@CurrentPrincipal() principal: Principal) {
    return this.api.db.tenantTx(principalScope(principal, null), async (tx) =>
      myWork(tx, await linkedEmployee(tx, principal.id), this.api.now()),
    );
  }
}
