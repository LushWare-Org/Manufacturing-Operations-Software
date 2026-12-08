/** Supplier deliveries, discrepancies and goods receipts (plan §7.7, §7.8). */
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
import {
  DeliveryListQuery,
  DiscrepancyListQuery,
  GoodsReceiptListQuery,
  OpenReceivingLinesQuery,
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
import { PERMISSIONS as P } from '../application/common';
import {
  CancelDelivery,
  CreateDelivery,
  deliveryDetail,
  listDeliveries,
  listDiscrepancies,
  RecordDeliveryDiscrepancy,
  RecordMilestone,
  ResolveDiscrepancy,
  UpdateDeliveryTracking,
} from '../application/deliveries';
import {
  CreateGoodsReceipt,
  GoodsReceiptAction,
  listReceipts,
  receiptDetail,
  receivingLines,
  ReplaceGoodsReceiptLines,
  ReverseGoodsReceipt,
  ValidateGoodsReceipt,
} from '../application/receipts';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

const RECEIPT_ACTIONS = ['reopen', 'post', 'resend', 'cancel'] as const;
const DISCREPANCY_ACTIONS = ['resolve', 'cancel'] as const;
const DELIVERY_READERS = [P.PO_READ, P.RECEIPT_READ] as const;
type Rq = FastifyRequest;
type Rp = FastifyReply;

@Controller(BASE)
@ApiTags('procurement-receiving')
export class ReceivingController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- deliveries --------------------------------------------------------------------------------
  @Get('deliveries')
  deliveries(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(DeliveryListQuery)) q: z.output<typeof DeliveryListQuery>,
  ) {
    return this.api.readAny(principal, DELIVERY_READERS, (tx) =>
      listDeliveries(tx, principal, q, this.api.now()),
    );
  }

  @Post('purchase-orders/:id/deliveries')
  createDelivery(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateDelivery, { ...body(b), purchase_order_id: id }, p, rq, rp, {
      location: at('deliveries'),
    });
  }

  @Get('deliveries/:id')
  delivery(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.readAny(principal, DELIVERY_READERS, async (tx) =>
      withEtag(rp, await deliveryDetail(tx, id, this.api.now())),
    );
  }

  @Patch('deliveries/:id')
  updateDelivery(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateDeliveryTracking, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Post('deliveries/:id/milestones')
  milestone(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RecordMilestone, { ...body(b), id }, p, rq, rp);
  }

  @Post('deliveries/:id/discrepancies')
  deliveryDiscrepancy(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RecordDeliveryDiscrepancy, { ...body(b), id }, p, rq, rp);
  }

  @Post('deliveries/:id/cancel')
  cancelDelivery(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CancelDelivery, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  // -- discrepancies -----------------------------------------------------------------------------
  @Get('discrepancies')
  discrepancies(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(DiscrepancyListQuery)) q: z.output<typeof DiscrepancyListQuery>,
  ) {
    return this.api.readAny(principal, DELIVERY_READERS, (tx) =>
      listDiscrepancies(tx, principal, q),
    );
  }

  @Post('discrepancies/:id/:action')
  discrepancyAction(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, DISCREPANCY_ACTIONS);
    return this.api.run(ResolveDiscrepancy, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  // -- goods receipts ----------------------------------------------------------------------------
  @Get('receiving-lines')
  receivingLines(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(OpenReceivingLinesQuery)) q: z.output<typeof OpenReceivingLinesQuery>,
  ) {
    return this.api.read(principal, P.RECEIPT_READ, (tx) => receivingLines(tx, q, this.api.now()));
  }

  @Get('goods-receipts')
  receipts(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(GoodsReceiptListQuery)) q: z.output<typeof GoodsReceiptListQuery>,
  ) {
    return this.api.read(principal, P.RECEIPT_READ, (tx) => listReceipts(tx, principal, q));
  }

  @Post('goods-receipts')
  createReceipt(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateGoodsReceipt, b, p, rq, rp, { location: at('goods-receipts') });
  }

  @Get('goods-receipts/:id')
  receipt(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(principal, P.RECEIPT_READ, async (tx) =>
      withEtag(rp, await receiptDetail(tx, id)),
    );
  }

  @Put('goods-receipts/:id/lines')
  receiptLines(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ReplaceGoodsReceiptLines, { ...body(b), id }, p, rq, rp, {
      versioned: true,
    });
  }

  @Post('goods-receipts/:id/validate')
  validate(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ValidateGoodsReceipt, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('goods-receipts/:id/reverse')
  reverse(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ReverseGoodsReceipt, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('goods-receipts/:id/:action')
  receiptAction(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, RECEIPT_ACTIONS);
    return this.api.run(GoodsReceiptAction, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }
}
