/**
 * Shifts, patterns, instances, shift assignments, rosters, working-time policies and records,
 * adjustments and availability (plan §5.1).
 */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AdjustmentListQuery,
  AvailabilityPeriodListQuery,
  RosterQuery,
  ShiftInstanceQuery,
  ShiftListQuery,
  StatusActionBody,
  WORKFORCE_PERIOD_ACTIONS,
  WorkforceAvailabilityQuery,
  WorkingTimeQuery,
  WorkingTimeSummaryQuery,
} from '@mom/contracts';
import type { Clock } from '@mom/kernel';
import {
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  UuidPipe,
  ZodPipe,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import {
  AvailabilityPeriodAction,
  CreateAvailabilityPeriod,
  UpdateAvailabilityPeriod,
  listPeriods,
  periodViews,
} from '../application/availability';
import { PERMISSIONS as P, getEmployee } from '../application/common';
import {
  availabilityBoard,
  roster,
  shiftInstances,
  teamAvailability,
  workingTimeSummary,
} from '../application/queries';
import {
  CancelShiftInstance,
  ChangeShiftPatternStatus,
  ChangeShiftStatus,
  CreateShift,
  CreateShiftAssignment,
  CreateShiftPattern,
  EndShiftAssignment,
  GenerateShiftInstances,
  UpdateShift,
  UpdateShiftPattern,
  getPattern,
  getShift,
  patternViews,
  shiftAssignmentRows,
  shiftAssignmentViews,
  shiftViews,
  type PatternRow,
  type ShiftRow,
} from '../application/shifts';
import {
  ADJUSTMENT_SELECT,
  ApproveWorkingTime,
  ChangeWorkingTimePolicyStatus,
  CreateWorkingTimePolicy,
  DecideAdjustment,
  RequestAdjustment,
  UpdateWorkingTimePolicy,
  WT_SELECT,
  adjustmentViews,
  policyView,
  workingTimeViews,
} from '../application/working-time';
import { rows, where } from '../infrastructure/sql';
import { Api, checkAction, etag } from './support';

const body = (b: unknown) => (b && typeof b === 'object' ? (b as Record<string, unknown>) : {});
const STATUS = ['activate', 'deactivate'] as const;
const Window = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});

@Controller('api/v1/workforce')
@ApiTags('workforce-scheduling')
export class SchedulingController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- shifts --------------------------------------------------------------------------------------
  @Get('shifts')
  shifts(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ShiftListQuery)) q: z.output<typeof ShiftListQuery>,
  ) {
    return this.api.read(principal, P.SHIFT_READ, async (tx) =>
      shiftViews(
        tx,
        await rows<ShiftRow>(
          tx,
          sql`SELECT * FROM workforce.shift WHERE ${where([
            q.site_id ? sql`site_id = ${q.site_id}` : null,
            q.status ? sql`status = ${q.status}` : null,
          ])} ORDER BY site_id, start_time, code`,
        ),
      ),
    );
  }

  @Get('shifts/:id')
  async shift(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const [s] = await this.api.read(principal, P.SHIFT_READ, async (tx) =>
      shiftViews(tx, [await getShift(tx, id)]),
    );
    etag(reply, s!.version);
    return s;
  }

  @Post('shifts')
  createShift(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateShift, b, principal, request, reply, {
      location: (d) => `/api/v1/workforce/shifts/${String(d.id)}`,
    });
  }

  @Patch('shifts/:id')
  updateShift(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateShift, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('shifts/:id/:action')
  shiftStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) b: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, STATUS);
    return this.api.run(
      ChangeShiftStatus,
      { id, action, reason: b.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // -- patterns ------------------------------------------------------------------------------------
  @Get('shift-patterns')
  patterns(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ShiftListQuery)) q: z.output<typeof ShiftListQuery>,
  ) {
    return this.api.read(principal, P.SHIFT_READ, async (tx) =>
      patternViews(
        tx,
        await rows<PatternRow>(
          tx,
          sql`SELECT * FROM workforce.shift_pattern WHERE ${where([
            q.site_id ? sql`site_id = ${q.site_id}` : null,
            q.status ? sql`status = ${q.status}` : null,
          ])} ORDER BY site_id, code`,
        ),
      ),
    );
  }

  @Get('shift-patterns/:id')
  async pattern(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const [p] = await this.api.read(principal, P.SHIFT_READ, async (tx) =>
      patternViews(tx, [await getPattern(tx, id)]),
    );
    etag(reply, p!.version);
    return p;
  }

  @Post('shift-patterns')
  createPattern(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateShiftPattern, b, principal, request, reply);
  }

  @Patch('shift-patterns/:id')
  updatePattern(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateShiftPattern, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('shift-patterns/:id/:action')
  patternStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) b: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, STATUS);
    return this.api.run(
      ChangeShiftPatternStatus,
      { id, action, reason: b.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // -- instances and rosters -----------------------------------------------------------------------
  @Get('shift-instances')
  instances(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ShiftInstanceQuery)) q: z.output<typeof ShiftInstanceQuery>,
  ) {
    return this.api.read(principal, P.SHIFT_READ, (tx) => shiftInstances(tx, q));
  }

  @Post('shift-instances/generate')
  generate(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(GenerateShiftInstances, b, principal, request, reply);
  }

  @Post('shift-instances/:id/cancel')
  cancelInstance(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(StatusActionBody)) b: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CancelShiftInstance, { id, reason: b.reason }, principal, request, reply);
  }

  @Get('roster')
  roster(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(RosterQuery)) q: z.output<typeof RosterQuery>,
  ) {
    return this.api.read(principal, P.SHIFT_READ, (tx) => roster(tx, q));
  }

  @Get('employees/:id/shift-assignments')
  shiftAssignments(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.api.read(principal, P.SHIFT_READ, async (tx) => {
      await getEmployee(tx, id);
      return shiftAssignmentViews(tx, await shiftAssignmentRows(tx, sql`a.employee_id = ${id}`));
    });
  }

  @Post('employees/:id/shift-assignments')
  assignShift(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      CreateShiftAssignment,
      { ...body(b), employee_id: id },
      principal,
      request,
      reply,
    );
  }

  @Post('shift-assignments/:id/:action')
  endShiftAssignment(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, ['end', 'cancel'] as const);
    return this.api.run(EndShiftAssignment, { ...body(b), id, action }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- working-time policies -----------------------------------------------------------------------
  @Get('working-time-policies')
  policies(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ShiftListQuery)) q: z.output<typeof ShiftListQuery>,
  ) {
    return this.api.read(principal, P.SHIFT_READ, async (tx) =>
      (
        await rows<Record<string, unknown>>(
          tx,
          sql`SELECT * FROM workforce.working_time_policy WHERE ${where([
            q.site_id ? sql`(site_id = ${q.site_id} OR site_id IS NULL)` : null,
            q.status ? sql`status = ${q.status}` : null,
          ])} ORDER BY site_id NULLS FIRST, code`,
        )
      ).map(policyView),
    );
  }

  @Post('working-time-policies')
  createPolicy(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateWorkingTimePolicy, b, principal, request, reply);
  }

  @Patch('working-time-policies/:id')
  updatePolicy(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateWorkingTimePolicy, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('working-time-policies/:id/:action')
  policyStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) b: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, STATUS);
    return this.api.run(
      ChangeWorkingTimePolicyStatus,
      { id, action, reason: b.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // -- working hours -------------------------------------------------------------------------------
  @Get('working-hours')
  workingHours(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(WorkingTimeQuery)) q: z.output<typeof WorkingTimeQuery>,
  ) {
    return this.api.read(principal, P.WORKING_TIME_READ, async (tx) =>
      workingTimeViews(
        tx,
        await rows(
          tx,
          sql`${WT_SELECT} WHERE ${where([
            sql`w.work_date BETWEEN ${q.from}::date AND ${q.to}::date`,
            q.site_id ? sql`w.site_id = ${q.site_id}` : null,
            q.employee_id ? sql`w.employee_id = ${q.employee_id}` : null,
            q.status ? sql`w.status = ${q.status}` : null,
          ])} ORDER BY w.work_date DESC, w.employee_id LIMIT 5000`,
        ),
      ),
    );
  }

  @Get('working-hours/summary')
  summary(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(WorkingTimeSummaryQuery)) q: z.output<typeof WorkingTimeSummaryQuery>,
  ) {
    return this.api.read(principal, P.WORKING_TIME_READ, (tx) => workingTimeSummary(tx, q));
  }

  @Post('working-hours/adjustments')
  requestAdjustment(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RequestAdjustment, b, principal, request, reply);
  }

  @Post('working-hours/:id/approve')
  approve(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    // Calculated record, guarded by status under a row lock: no If-Match.
    return this.api.run(ApproveWorkingTime, { id, note: body(b).note }, principal, request, reply);
  }

  @Get('adjustments')
  adjustments(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(AdjustmentListQuery)) q: z.output<typeof AdjustmentListQuery>,
  ) {
    return this.api.read(principal, P.WORKING_TIME_READ, async (tx) =>
      adjustmentViews(
        tx,
        await rows(
          tx,
          sql`${ADJUSTMENT_SELECT} WHERE ${where([
            q.site_id ? sql`j.site_id = ${q.site_id}` : null,
            q.employee_id ? sql`j.employee_id = ${q.employee_id}` : null,
            q.status ? sql`j.status = ${q.status}` : null,
          ])} ORDER BY j.requested_at DESC LIMIT 1000`,
        ),
      ),
    );
  }

  @Post('adjustments/:id/:action')
  decide(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, ['approve', 'reject'] as const);
    // Single transition guarded by status under a row lock: no If-Match.
    return this.api.run(DecideAdjustment, { ...body(b), id, action }, principal, request, reply);
  }

  // -- availability --------------------------------------------------------------------------------
  @Get('availability')
  availability(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(WorkforceAvailabilityQuery)) q: z.output<typeof WorkforceAvailabilityQuery>,
  ) {
    return this.api.read(principal, P.AVAILABILITY_READ, (tx) =>
      availabilityBoard(tx, q, this.api.now()),
    );
  }

  @Get('employees/:id/availability')
  employeeAvailability(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(Window)) q: z.output<typeof Window>,
  ) {
    const now = this.api.now();
    const from = q.from ? new Date(q.from) : now;
    const to = q.to ? new Date(q.to) : new Date(from.getTime() + 7 * 86_400_000);
    return this.api.read(principal, P.AVAILABILITY_READ, async (tx) => {
      const e = await getEmployee(tx, id);
      const a = (await teamAvailability(tx, [e], { from, to }, now)).get(id)!;
      return { employee_id: id, from: from.toISOString(), to: to.toISOString(), ...a };
    });
  }

  @Get('availability-periods')
  periods(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(AvailabilityPeriodListQuery))
    q: z.output<typeof AvailabilityPeriodListQuery>,
  ) {
    return this.api.read(principal, P.AVAILABILITY_READ, async (tx) =>
      periodViews(
        tx,
        await listPeriods(
          tx,
          where([
            q.site_id ? sql`site_id = ${q.site_id}` : null,
            q.employee_id ? sql`employee_id = ${q.employee_id}` : null,
            q.approval_status ? sql`approval_status = ${q.approval_status}` : null,
            q.from ? sql`end_at > ${new Date(q.from)}` : null,
            q.to ? sql`start_at < ${new Date(q.to)}` : null,
          ]),
        ),
      ),
    );
  }

  @Get('employees/:id/availability-periods')
  employeePeriods(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.api.read(principal, P.AVAILABILITY_READ, async (tx) => {
      await getEmployee(tx, id);
      return periodViews(tx, await listPeriods(tx, sql`employee_id = ${id}`));
    });
  }

  @Post('employees/:id/availability-periods')
  createPeriod(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      CreateAvailabilityPeriod,
      { ...body(b), employee_id: id },
      principal,
      request,
      reply,
    );
  }

  @Patch('availability-periods/:id')
  updatePeriod(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateAvailabilityPeriod, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('availability-periods/:id/:action')
  periodAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) b: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, WORKFORCE_PERIOD_ACTIONS);
    return this.api.run(
      AvailabilityPeriodAction,
      { id, action, reason: b.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}
