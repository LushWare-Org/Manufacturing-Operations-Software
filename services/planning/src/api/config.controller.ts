/** Planning configuration: policy, calendars, capacity profiles, compatibility, labor and changeover rules (plan §7). */
import {
  Body,
  Controller,
  Delete,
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
import type { z } from 'zod';
import { ConfigListQuery, ResourcesQuery } from '@mom/contracts';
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
import { notFound, PERMISSIONS as P } from '../application/common';
import {
  AddCalendarException,
  calendarView,
  CreateCalendar,
  CreateCapacityProfile,
  CreateChangeoverRule,
  CreateCompatibilityRule,
  CreateLaborRequirement,
  getPolicy,
  listCalendars,
  listChangeovers,
  listCompatibility,
  listLabor,
  listProfiles,
  PutPolicy,
  RemoveCalendarException,
  ReplaceCalendarShifts,
  UpdateCalendar,
  UpdateCapacityProfile,
  UpdateChangeoverRule,
  UpdateCompatibilityRule,
  UpdateLaborRequirement,
} from '../application/config';
import { listResources } from '../application/availability';
import { one } from '../infrastructure/sql';
import { sql } from 'drizzle-orm';
import { Api, at, BASE, body, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;
type ConfigQuery = z.output<typeof ConfigListQuery>;

/** Anyone who plans, schedules or reads resources needs the configuration. */
const CONFIG_READERS = [
  P.CONFIG_MANAGE,
  P.PLAN_READ,
  P.SCHEDULE_READ,
  P.RESOURCE_READ,
  P.CAPACITY_READ,
];

@Controller(BASE)
@ApiTags('planning-configuration')
export class ConfigController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- policy ------------------------------------------------------------------------------------
  @Get('policy')
  policy(@CurrentPrincipal() p: Principal) {
    return this.api.readAny(p, CONFIG_READERS, (tx) => getPolicy(tx));
  }

  @Put('policy')
  putPolicy(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(PutPolicy, b, p, rq, rp);
  }

  // -- calendars ---------------------------------------------------------------------------------
  @Get('calendars')
  calendars(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(ConfigListQuery)) q: ConfigQuery) {
    return this.api.readAny(p, CONFIG_READERS, (tx) => listCalendars(tx, q));
  }

  @Post('calendars')
  createCalendar(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateCalendar, b, p, rq, rp, { location: at('calendars') });
  }

  @Get('calendars/:id')
  calendar(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.readAny(p, CONFIG_READERS, async (tx) =>
      withEtag(rp, await calendarView(tx, id)),
    );
  }

  @Patch('calendars/:id')
  updateCalendar(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateCalendar, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Put('calendars/:id/shifts')
  shifts(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ReplaceCalendarShifts, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('calendars/:id/exceptions')
  addException(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AddCalendarException, { ...body(b), id }, p, rq, rp);
  }

  @Delete('calendars/:id/exceptions/:exceptionId')
  removeException(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('exceptionId', new UuidPipe()) exceptionId: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RemoveCalendarException, { id, exception_id: exceptionId }, p, rq, rp);
  }

  // -- capacity profiles -------------------------------------------------------------------------
  @Get('capacity-profiles')
  profiles(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(ConfigListQuery)) q: ConfigQuery) {
    return this.api.readAny(p, CONFIG_READERS, (tx) => listProfiles(tx, q));
  }

  @Post('capacity-profiles')
  createProfile(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateCapacityProfile, b, p, rq, rp, { location: at('capacity-profiles') });
  }

  @Patch('capacity-profiles/:id')
  updateProfile(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateCapacityProfile, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  // -- rules -------------------------------------------------------------------------------------
  @Get('compatibility-rules')
  compat(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(ConfigListQuery)) q: ConfigQuery) {
    return this.api.readAny(p, CONFIG_READERS, (tx) => listCompatibility(tx, q));
  }

  @Post('compatibility-rules')
  createCompat(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateCompatibilityRule, b, p, rq, rp, {
      location: at('compatibility-rules'),
    });
  }

  @Patch('compatibility-rules/:id')
  updateCompat(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateCompatibilityRule, { id, changes: b }, p, rq, rp, {
      versioned: true,
    });
  }

  @Get('labor-requirements')
  labor(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(ConfigListQuery)) q: ConfigQuery) {
    return this.api.readAny(p, CONFIG_READERS, (tx) => listLabor(tx, q));
  }

  @Post('labor-requirements')
  createLabor(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateLaborRequirement, b, p, rq, rp, {
      location: at('labor-requirements'),
    });
  }

  @Patch('labor-requirements/:id')
  updateLabor(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateLaborRequirement, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Get('changeover-rules')
  changeovers(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ConfigListQuery)) q: ConfigQuery,
  ) {
    return this.api.readAny(p, CONFIG_READERS, (tx) => listChangeovers(tx, q));
  }

  @Post('changeover-rules')
  createChangeover(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateChangeoverRule, b, p, rq, rp, { location: at('changeover-rules') });
  }

  @Patch('changeover-rules/:id')
  updateChangeover(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateChangeoverRule, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  // -- reference reads ---------------------------------------------------------------------------
  @Get('resources')
  resources(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ResourcesQuery)) q: z.output<typeof ResourcesQuery>,
  ) {
    return this.api.readAny(p, CONFIG_READERS, (tx) => listResources(tx, q.site_id));
  }

  @Get('routings/:id')
  routing(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.readAny(p, CONFIG_READERS, async (tx) => {
      const r = await one(
        tx,
        sql`SELECT id, item_id, site_id, routing_number, revision, name, status, operations, dependencies
            FROM planning.routing_ref WHERE id = ${id}`,
      );
      if (!r) throw notFound('ROUTING_NOT_FOUND', 'Routing not found');
      return r;
    });
  }
}
