/** Capacity plans, resource availability and material readiness (plan §7). */
import {
  Body,
  Controller,
  Get,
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
  ConfigListQuery,
  MaterialCheckBody,
  MaterialQuery,
  ReservationQuery,
  ResourceAvailabilityCheckBody,
  ResourceAvailabilityQuery,
} from '@mom/contracts';
import { NotFound, type Clock } from '@mom/kernel';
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
  checkAvailability,
  listProcurementRequests,
  listReservations,
  materialsFor,
  RequestProcurement,
  resourceAvailability,
  skillCoverage,
  workforceAvailability,
} from '../application/availability';
import {
  CalculateCapacityPlan,
  capacityPlanDetail,
  CreateCapacityPlan,
  listCapacityPlans,
  UpdateCapacityPlan,
} from '../application/capacity';
import { PERMISSIONS as P } from '../application/common';
import { listCalendars } from '../application/config';
import { rows } from '../infrastructure/sql';
import { Api, at, BASE, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;
const CapacityListQuery = z.object({
  site_id: z.uuid().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const ProcurementRequestQuery = z.object({
  site_id: z.uuid().optional(),
  plan_id: z.uuid().optional(),
});
const ConflictQuery = z.object({ site_id: z.uuid(), resource_id: z.uuid().optional() });
const CAPACITY_PARTS = ['utilization', 'shortages', 'bottlenecks'] as const;

@Controller(BASE)
@ApiTags('planning-capacity-availability-materials')
export class CapacityController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- capacity plans ----------------------------------------------------------------------------
  @Get('capacity-plans')
  list(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(CapacityListQuery)) q: z.output<typeof CapacityListQuery>,
  ) {
    return this.api.read(p, P.CAPACITY_READ, (tx) => listCapacityPlans(tx, q));
  }

  @Post('capacity-plans')
  create(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateCapacityPlan, b, p, rq, rp, { location: at('capacity-plans') });
  }

  @Get('capacity-plans/:id')
  detail(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(p, P.CAPACITY_READ, async (tx) =>
      withEtag(rp, await capacityPlanDetail(tx, id)),
    );
  }

  @Patch('capacity-plans/:id')
  update(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateCapacityPlan, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Post('capacity-plans/:id/calculate')
  calculate(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CalculateCapacityPlan, { id }, p, rq, rp);
  }

  @Get('capacity-plans/:id/:part')
  part(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('part') part: string,
  ) {
    if (!(CAPACITY_PARTS as readonly string[]).includes(part)) {
      throw new NotFound(`Unknown capacity view '${part}'`, { code: 'NOT_FOUND' });
    }
    return this.api.read(p, P.CAPACITY_READ, async (tx) => {
      const d = await capacityPlanDetail(tx, id);
      if (part === 'utilization') return { resources: d.resources, buckets: d.buckets };
      if (part === 'shortages') return d.buckets.filter((b) => b.overloaded);
      return d.resources.filter((r) => r.is_bottleneck);
    });
  }

  // -- resource availability ---------------------------------------------------------------------
  @Get('resource-availability/machines')
  machines(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ResourceAvailabilityQuery)) q: z.output<typeof ResourceAvailabilityQuery>,
  ) {
    return this.api.read(p, P.RESOURCE_READ, (tx) => resourceAvailability(tx, q, this.api.now()));
  }

  @Get('resource-availability/workforce')
  workforce(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ResourceAvailabilityQuery)) q: z.output<typeof ResourceAvailabilityQuery>,
  ) {
    return this.api.read(p, P.RESOURCE_READ, (tx) => workforceAvailability(tx, q));
  }

  @Get('resource-availability/skills')
  skills(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ResourceAvailabilityQuery)) q: z.output<typeof ResourceAvailabilityQuery>,
  ) {
    return this.api.read(p, P.RESOURCE_READ, (tx) => skillCoverage(tx, q, this.api.now()));
  }

  @Get('resource-availability/calendars')
  calendars(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ConfigListQuery)) q: z.output<typeof ConfigListQuery>,
  ) {
    return this.api.read(p, P.RESOURCE_READ, (tx) => listCalendars(tx, q));
  }

  @Post('resource-availability/check')
  @HttpCode(200)
  check(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodPipe(ResourceAvailabilityCheckBody))
    b: z.output<typeof ResourceAvailabilityCheckBody>,
  ) {
    return this.api.read(p, P.RESOURCE_READ, (tx) => checkAvailability(tx, b, this.api.now()));
  }

  @Get('resource-availability/reservations')
  reservations(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ReservationQuery)) q: z.output<typeof ReservationQuery>,
  ) {
    return this.api.read(p, P.RESOURCE_READ, (tx) => listReservations(tx, q));
  }

  /** Hard and soft conflicts recorded on the published and in-flight versions of a plant. */
  @Get('resource-availability/conflicts')
  conflicts(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ConflictQuery)) q: z.output<typeof ConflictQuery>,
  ) {
    return this.api.read(p, P.RESOURCE_READ, (tx) =>
      rows(
        tx,
        sql`SELECT c.id, c.version_id, v.schedule_id, v.status AS version_status, c.scheduled_operation_id, c.conflict_type,
                   c.severity, c.resource_type, c.resource_id, c.message, c.details
            FROM planning.schedule_conflict c JOIN planning.schedule_version v ON v.id = c.version_id
            WHERE c.site_id = ${q.site_id} AND v.status IN ('draft', 'pending_approval', 'approved', 'published')
              ${q.resource_id ? sql`AND c.resource_id = ${q.resource_id}` : sql``}
            ORDER BY c.severity, c.created_at DESC LIMIT 500`,
      ),
    );
  }

  // -- materials ---------------------------------------------------------------------------------
  @Post('material-planning/check')
  @HttpCode(200)
  materialCheck(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodPipe(MaterialCheckBody)) b: z.output<typeof MaterialCheckBody>,
  ) {
    return this.api.read(p, P.MATERIAL_READ, (tx) => materialsFor(tx, b, this.api.now()));
  }

  @Get('material-planning/requirements')
  requirements(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(MaterialQuery)) q: z.output<typeof MaterialQuery>,
  ) {
    return this.api.read(
      p,
      P.MATERIAL_READ,
      async (tx) => (await materialsFor(tx, q, this.api.now())).materials,
    );
  }

  @Get('material-planning/shortages')
  shortages(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(MaterialQuery)) q: z.output<typeof MaterialQuery>,
  ) {
    return this.api.read(p, P.MATERIAL_READ, async (tx) =>
      (await materialsFor(tx, q, this.api.now())).materials.filter(
        (m) => m.status === 'short' || m.status === 'partial',
      ),
    );
  }

  @Get('material-planning/readiness')
  readiness(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(MaterialQuery)) q: z.output<typeof MaterialQuery>,
  ) {
    return this.api.read(p, P.MATERIAL_READ, async (tx) => {
      const m = await materialsFor(tx, q, this.api.now());
      return { as_of: m.as_of, readiness_pct: m.readiness_pct, orders: m.readiness };
    });
  }

  @Get('material-planning/procurement-requests')
  requests(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ProcurementRequestQuery)) q: z.output<typeof ProcurementRequestQuery>,
  ) {
    return this.api.read(p, P.MATERIAL_READ, (tx) => listProcurementRequests(tx, q));
  }

  @Post('material-planning/procurement-requests')
  request(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RequestProcurement, b, p, rq, rp);
  }
}
