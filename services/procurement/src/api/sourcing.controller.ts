/** Sourcing (plan §7.4): RFQs, invited suppliers, quotations, comparison and sourcing decisions. */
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
import { RfqListQuery } from '@mom/contracts';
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
import {
  CancelDecision,
  compareRfq,
  CreateQuotation,
  CreateRfq,
  decisionDetail,
  DeclineRfq,
  EvaluateQuotation,
  InviteRfqSuppliers,
  listRfqs,
  quotationDetail,
  RemoveRfqSupplier,
  ReplaceRfqLines,
  ReviseQuotation,
  RfqActionCommand,
  rfqDetail,
  SelectSupplier,
  UpdateRfq,
  WithdrawQuotation,
} from '../application/sourcing';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

const RFQ_ACTIONS = ['send', 'close', 'cancel'] as const;
type Rq = FastifyRequest;
type Rp = FastifyReply;

@Controller(BASE)
@ApiTags('procurement-sourcing')
export class SourcingController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('rfqs')
  list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(RfqListQuery)) q: z.output<typeof RfqListQuery>,
  ) {
    return this.api.read(principal, P.RFQ_READ, (tx) => listRfqs(tx, principal, q));
  }

  @Post('rfqs')
  create(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateRfq, b, p, rq, rp, { location: at('rfqs') });
  }

  @Get('rfqs/:id')
  detail(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(principal, P.RFQ_READ, async (tx) =>
      withEtag(rp, await rfqDetail(tx, principal, id, this.api.now())),
    );
  }

  @Patch('rfqs/:id')
  update(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateRfq, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Put('rfqs/:id/lines')
  lines(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ReplaceRfqLines, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('rfqs/:id/suppliers')
  invite(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(InviteRfqSuppliers, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Delete('rfqs/:id/suppliers/:supplierId')
  removeSupplier(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('supplierId', new UuidPipe()) supplierId: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RemoveRfqSupplier, { id, supplier_id: supplierId }, p, rq, rp, {
      versioned: true,
    });
  }

  @Post('rfqs/:id/suppliers/:supplierId/decline')
  decline(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('supplierId', new UuidPipe()) supplierId: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(DeclineRfq, { ...body(b), id, supplier_id: supplierId }, p, rq, rp);
  }

  @Get('rfqs/:id/comparison')
  comparison(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.RFQ_READ, (tx) => compareRfq(tx, id, this.api.now()));
  }

  @Post('rfqs/:id/quotations')
  quote(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateQuotation, { ...body(b), rfq_id: id }, p, rq, rp, {
      location: at('quotations'),
    });
  }

  @Post('rfqs/:id/select')
  select(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(SelectSupplier, { ...body(b), rfq_id: id }, p, rq, rp, {
      location: at('sourcing-decisions'),
    });
  }

  @Post('rfqs/:id/:action')
  action(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, RFQ_ACTIONS);
    return this.api.run(RfqActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  // -- quotations --------------------------------------------------------------------------------
  @Get('quotations/:id')
  quotation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(principal, P.RFQ_READ, async (tx) =>
      withEtag(rp, await quotationDetail(tx, id, this.api.now())),
    );
  }

  @Post('quotations/:id/revise')
  revise(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ReviseQuotation, { ...body(b), id }, p, rq, rp, {
      versioned: true,
      location: at('quotations'),
    });
  }

  @Post('quotations/:id/withdraw')
  withdraw(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(WithdrawQuotation, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('quotations/:id/evaluate')
  evaluate(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(EvaluateQuotation, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  // -- sourcing decisions ------------------------------------------------------------------------
  @Get('sourcing-decisions/:id')
  decision(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(principal, P.RFQ_READ, async (tx) =>
      withEtag(rp, await decisionDetail(tx, principal, id, this.api.now())),
    );
  }

  @Post('sourcing-decisions/:id/cancel')
  cancelDecision(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CancelDecision, { ...body(b), id }, p, rq, rp, { versioned: true });
  }
}
