/** Purchase requisitions and demand signals (plan §7.3). */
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
import type { z } from 'zod';
import { DemandSignalQuery, OpenRequisitionLinesQuery, RequisitionListQuery } from '@mom/contracts';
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
import { PERMISSIONS as P } from '../application/common';
import { ConvertSignals, DismissSignal, listSignals } from '../application/demand';
import {
  CreateRequisition,
  listRequisitions,
  openRequisitionLines,
  ReplaceRequisitionLines,
  RequisitionActionCommand,
  requisitionDetail,
  UpdateRequisition,
} from '../application/requisitions';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

const ACTIONS = ['submit', 'withdraw', 'cancel', 'close'] as const;
type Rq = FastifyRequest;
type Rp = FastifyReply;

@Controller(BASE)
@ApiTags('procurement-requisitions')
export class RequisitionsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('requisitions')
  list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(RequisitionListQuery)) q: z.output<typeof RequisitionListQuery>,
  ) {
    return this.api.read(principal, P.REQUISITION_READ, (tx) => listRequisitions(tx, principal, q));
  }

  /** Approved, not yet fully ordered lines: the buyer's work list (PO / RFQ creation). */
  @Get('requisition-lines/open')
  openLines(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(OpenRequisitionLinesQuery)) q: z.output<typeof OpenRequisitionLinesQuery>,
  ) {
    return this.api.readAny(principal, [P.PO_CREATE, P.RFQ_MANAGE, P.REQUISITION_READ], (tx) =>
      openRequisitionLines(tx, q),
    );
  }

  @Post('requisitions')
  create(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateRequisition, b, p, rq, rp, { location: at('requisitions') });
  }

  @Get('requisitions/:id')
  detail(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(principal, P.REQUISITION_READ, async (tx) =>
      withEtag(rp, await requisitionDetail(tx, principal, id, this.api.now())),
    );
  }

  @Patch('requisitions/:id')
  update(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateRequisition, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Put('requisitions/:id/lines')
  lines(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ReplaceRequisitionLines, { ...body(b), id }, p, rq, rp, {
      versioned: true,
    });
  }

  @Post('requisitions/:id/:action')
  action(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, ACTIONS);
    return this.api.run(RequisitionActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  // -- demand signals ----------------------------------------------------------------------------
  @Get('demand-signals')
  signals(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(DemandSignalQuery)) q: z.output<typeof DemandSignalQuery>,
  ) {
    return this.api.read(principal, P.REQUISITION_READ, (tx) => listSignals(tx, principal, q));
  }

  @Post('demand-signals/convert')
  convert(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ConvertSignals, b, p, rq, rp);
  }

  @Post('demand-signals/:id/dismiss')
  dismiss(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(DismissSignal, { ...body(b), id }, p, rq, rp, { versioned: true });
  }
}
