/**
 * Sections E, G and H: material reservations, consumption records and stock adjustments
 * (plan §7.1). Lifecycle actions are versioned (If-Match) and checked per plant in the handlers.
 */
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
import { type z } from 'zod';
import {
  ConsumptionListQuery,
  ReservationListQuery,
  StockAdjustmentListQuery,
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
  AdjustmentAction,
  adjustmentDetail,
  CreateAdjustment,
  listAdjustments,
  UpdateAdjustment,
} from '../application/adjustments';
import { canSeeValue, PERMISSIONS as P } from '../application/common';
import {
  ConsumptionAction,
  consumptionDetail,
  CreateConsumption,
  listConsumption,
  RecordWastage,
  ReturnMaterial,
  SetConsumptionPlan,
} from '../application/consumption';
import {
  CreateReservation,
  IssueReservation,
  listReservations,
  ReservationAction,
  reservationDetail,
} from '../application/reservations';
import { Api, body, checkAction, withEtag } from './support';

const RESERVATION_ACTIONS = [
  'submit',
  'approve',
  'reject',
  'allocate',
  'release',
  'cancel',
] as const;
const CONSUMPTION_ACTIONS = ['close', 'reopen'] as const;
const ADJUSTMENT_ACTIONS = ['submit', 'approve', 'reject', 'post', 'cancel'] as const;

@Controller('api/v1/inventory')
@ApiTags('inventory-operations')
export class OperationsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  private showValue(principal: Principal) {
    return (siteId: string) => canSeeValue(principal, siteId);
  }

  // -- reservations --------------------------------------------------------------------------------
  @Get('reservations')
  reservations(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ReservationListQuery)) q: z.output<typeof ReservationListQuery>,
  ) {
    return this.api.read(principal, P.RESERVATION_READ, (tx) => listReservations(tx, q));
  }

  @Post('reservations')
  createReservation(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateReservation, b, principal, request, reply, {
      location: (d) => `/api/v1/inventory/reservations/${String(d.id)}`,
    });
  }

  @Get('reservations/:id')
  reservation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.RESERVATION_READ, async (tx) =>
      withEtag(reply, await reservationDetail(tx, id)),
    );
  }

  @Post('reservations/:id/issue')
  issueReservation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(IssueReservation, { ...body(b), id }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('reservations/:id/:action')
  reservationAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, RESERVATION_ACTIONS);
    return this.api.run(
      ReservationAction,
      { ...body(b), id, action: a },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }

  // -- consumption ---------------------------------------------------------------------------------
  @Get('consumption')
  consumption(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ConsumptionListQuery)) q: z.output<typeof ConsumptionListQuery>,
  ) {
    return this.api.read(principal, P.CONSUMPTION_READ, (tx) => listConsumption(tx, q));
  }

  @Post('consumption')
  createConsumption(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateConsumption, b, principal, request, reply, {
      location: (d) => `/api/v1/inventory/consumption/${String(d.id)}`,
    });
  }

  @Get('consumption/:id')
  consumptionRecord(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.CONSUMPTION_READ, async (tx) =>
      withEtag(reply, await consumptionDetail(tx, id, this.showValue(principal))),
    );
  }

  @Put('consumption/:id/plan')
  setPlan(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SetConsumptionPlan, { ...body(b), id }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('consumption/:id/wastage')
  wastage(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RecordWastage, { ...body(b), id }, principal, request, reply);
  }

  @Post('consumption/:id/return')
  returnMaterial(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(ReturnMaterial, { ...body(b), id }, principal, request, reply);
  }

  @Post('consumption/:id/:action')
  consumptionAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, CONSUMPTION_ACTIONS);
    return this.api.run(
      ConsumptionAction,
      { ...body(b), id, action: a },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }

  // -- adjustments ---------------------------------------------------------------------------------
  @Get('adjustments')
  adjustments(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(StockAdjustmentListQuery)) q: z.output<typeof StockAdjustmentListQuery>,
  ) {
    return this.api.read(principal, P.ADJUSTMENT_READ, (tx) =>
      listAdjustments(tx, q, this.showValue(principal)),
    );
  }

  @Post('adjustments')
  createAdjustment(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateAdjustment, b, principal, request, reply, {
      location: (d) => `/api/v1/inventory/adjustments/${String(d.id)}`,
    });
  }

  @Get('adjustments/:id')
  adjustment(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.ADJUSTMENT_READ, async (tx) =>
      withEtag(reply, await adjustmentDetail(tx, id, this.showValue(principal))),
    );
  }

  @Patch('adjustments/:id')
  updateAdjustment(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateAdjustment, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('adjustments/:id/:action')
  adjustmentAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, ADJUSTMENT_ACTIONS);
    return this.api.run(
      AdjustmentAction,
      { ...body(b), id, action: a },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }
}
