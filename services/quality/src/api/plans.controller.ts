/** Inspection plans, versions, checkpoints, assignments and plan resolution (plan §7). */
import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { type z } from 'zod';
import { InspectionPlanListQuery, PlanResolutionQuery } from '@mom/contracts';
import type { Clock } from '@mom/kernel';
import {
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  transitionHistory,
  UuidPipe,
  ZodPipe,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import { PERMISSIONS as P } from '../application/common';
import {
  AddPlanAssignment,
  ApprovePlanVersion,
  CreateInspectionPlan,
  currentCheckpoints,
  listPlans,
  NewPlanVersion,
  planDetail,
  PutPlanCheckpoints,
  RejectPlanVersion,
  RemovePlanAssignment,
  resolvePlans,
  RetirePlanVersion,
  SetPlanStatus,
  SubmitPlanVersion,
  UpdateInspectionPlan,
  UpdatePlanVersion,
  versionDetail,
} from '../application/plans';
import { rows } from '../infrastructure/sql';
import { Api, at, body, checkAction, withEtag } from './support';

const PLAN_ACTIONS = ['activate', 'deactivate', 'archive'] as const;
const VERSION_ACTIONS = {
  submit: SubmitPlanVersion,
  approve: ApprovePlanVersion,
  reject: RejectPlanVersion,
  retire: RetirePlanVersion,
} as const;

@Controller('api/v1/quality')
@ApiTags('quality-plans')
export class PlansController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('inspection-plans')
  plans(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(InspectionPlanListQuery)) q: z.output<typeof InspectionPlanListQuery>,
  ) {
    return this.api.read(principal, P.PLAN_READ, async (tx) => ({ items: await listPlans(tx, q) }));
  }

  @Post('inspection-plans')
  create(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateInspectionPlan, b, principal, request, reply, {
      location: at('inspection-plans'),
    });
  }

  @Get('plan-resolution')
  resolution(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(PlanResolutionQuery)) q: z.output<typeof PlanResolutionQuery>,
  ) {
    return this.api.read(principal, P.PLAN_READ, async (tx) => ({
      items: await resolvePlans(tx, {
        inspection_type: q.inspection_type,
        site_id: q.site_id ?? null,
        item_id: q.item_id ?? null,
        operation_code: q.operation_code ?? null,
        machine_id: q.machine_id ?? null,
        supplier_code: q.supplier_code ?? null,
        at: q.at ? new Date(q.at) : this.api.now(),
      }),
    }));
  }

  @Get('inspection-plans/:id')
  plan(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.PLAN_READ, async (tx) =>
      withEtag(reply, await planDetail(tx, id)),
    );
  }

  @Patch('inspection-plans/:id')
  update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateInspectionPlan, { id, changes: b ?? {} }, principal, request, reply);
  }

  @Get('inspection-plans/:id/checkpoints')
  checkpoints(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.PLAN_READ, async (tx) => ({
      items: await currentCheckpoints(tx, id, this.api.now()),
    }));
  }

  @Get('inspection-plans/:id/history')
  history(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.PLAN_READ, async (tx) => {
      const versions = await rows<{ id: string }>(
        tx,
        sql`SELECT id FROM quality.inspection_plan_version WHERE plan_id = ${id}`,
      );
      return {
        items: await transitionHistory(tx, this.api.db.platform, [
          id,
          ...versions.map((v) => v.id),
        ]),
      };
    });
  }

  @Post('inspection-plans/:id/versions')
  newVersion(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(NewPlanVersion, { id, body: body(b) }, principal, request, reply, {
      location: at('plan-versions'),
    });
  }

  @Post('inspection-plans/:id/assignments')
  assign(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddPlanAssignment, { id, body: body(b) }, principal, request, reply);
  }

  @Post('inspection-plans/:id/:action')
  planStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, PLAN_ACTIONS);
    return this.api.run(SetPlanStatus, { id, action: a }, principal, request, reply);
  }

  @Post('plan-assignments/:id/remove')
  unassign(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RemovePlanAssignment, { id }, principal, request, reply);
  }

  @Get('plan-versions/:id')
  version(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.PLAN_READ, async (tx) =>
      withEtag(reply, await versionDetail(tx, id)),
    );
  }

  @Patch('plan-versions/:id')
  updateVersion(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdatePlanVersion, { id, changes: b ?? {} }, principal, request, reply);
  }

  @Put('plan-versions/:id/checkpoints')
  putCheckpoints(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(PutPlanCheckpoints, { id, body: body(b) }, principal, request, reply);
  }

  @Post('plan-versions/:id/:action')
  versionAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, Object.keys(VERSION_ACTIONS) as (keyof typeof VERSION_ACTIONS)[]);
    const payload = a === 'submit' ? { id } : { id, body: body(b) };
    return this.api.run(VERSION_ACTIONS[a], payload, principal, request, reply);
  }
}
