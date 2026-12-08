/** Purchase orders (plan §7.5) and the approval inbox (plan §7.6). */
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
import { ProcurementApprovalListQuery, PurchaseOrderListQuery } from '@mom/contracts';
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
  approvalDetail,
  ApproveRequest,
  listApprovals,
  RejectRequest,
  RequestChanges,
} from '../application/approvals';
import { PERMISSIONS as P } from '../application/common';
import {
  AmendPurchaseOrder,
  ConfirmPurchaseOrder,
  CreatePoFromAward,
  CreatePoFromRequisitions,
  CreatePurchaseOrder,
  listPurchaseOrders,
  poDetail,
  PurchaseOrderAction,
  ReplacePoCharges,
  ReplacePoLines,
  RequestPoCancellation,
  UpdatePurchaseOrder,
} from '../application/orders';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

const PO_ACTIONS = ['submit', 'issue', 'cancel', 'hold', 'release-hold', 'close'] as const;
/** Everyone who can be asked to decide, plus readers of the subjects (the list filters visibility). */
const APPROVAL_READERS = [
  P.APPROVAL_DECIDE,
  P.REQUISITION_APPROVE,
  P.PO_APPROVE,
  P.SUPPLIER_APPROVE,
  P.RFQ_AWARD,
  P.REQUISITION_READ,
  P.PO_READ,
  P.RFQ_READ,
  P.SUPPLIER_READ,
  P.AUDIT_READ,
] as const;
type Rq = FastifyRequest;
type Rp = FastifyReply;

@Controller(BASE)
@ApiTags('procurement-orders')
export class OrdersController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('purchase-orders')
  list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(PurchaseOrderListQuery)) q: z.output<typeof PurchaseOrderListQuery>,
  ) {
    return this.api.read(principal, P.PO_READ, (tx) => listPurchaseOrders(tx, principal, q));
  }

  @Post('purchase-orders')
  create(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreatePurchaseOrder, b, p, rq, rp, { location: at('purchase-orders') });
  }

  @Post('purchase-orders/from-requisitions')
  fromRequisitions(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreatePoFromRequisitions, b, p, rq, rp);
  }

  @Post('purchase-orders/from-award')
  fromAward(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreatePoFromAward, b, p, rq, rp);
  }

  @Get('purchase-orders/:id')
  detail(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(principal, P.PO_READ, async (tx) =>
      withEtag(rp, await poDetail(tx, principal, id, this.api.now())),
    );
  }

  @Patch('purchase-orders/:id')
  update(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdatePurchaseOrder, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Put('purchase-orders/:id/lines')
  lines(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ReplacePoLines, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Put('purchase-orders/:id/charges')
  charges(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ReplacePoCharges, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('purchase-orders/:id/confirmations')
  confirm(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ConfirmPurchaseOrder, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('purchase-orders/:id/amendments')
  amend(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AmendPurchaseOrder, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('purchase-orders/:id/cancellation-requests')
  requestCancellation(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RequestPoCancellation, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('purchase-orders/:id/:action')
  action(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, PO_ACTIONS);
    return this.api.run(PurchaseOrderAction, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  // -- approvals ---------------------------------------------------------------------------------
  @Get('approvals')
  approvals(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ProcurementApprovalListQuery))
    q: z.output<typeof ProcurementApprovalListQuery>,
  ) {
    return this.api.readAny(principal, APPROVAL_READERS, (tx) =>
      listApprovals(tx, principal, q, this.api.now()),
    );
  }

  @Get('approvals/:id')
  approval(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.readAny(principal, APPROVAL_READERS, async (tx) =>
      withEtag(rp, await approvalDetail(tx, principal, id, this.api.now())),
    );
  }

  @Post('approvals/:id/approve')
  approve(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ApproveRequest, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('approvals/:id/reject')
  reject(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RejectRequest, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('approvals/:id/request-changes')
  requestChanges(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RequestChanges, { ...body(b), id }, p, rq, rp, { versioned: true });
  }
}
