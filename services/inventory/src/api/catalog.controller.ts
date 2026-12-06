/**
 * Section A (items and materials) and settings: units, conversions, the inventory policy, item
 * settings, identifiers, suppliers, spare-part compatibility and per-plant stock policies
 * (plan §7.1). Item master data itself stays in product-definition.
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
import { z } from 'zod';
import {
  ConvertQuery,
  InventoryItemListQuery,
  LotListQuery,
  MovementListQuery,
  ReservationListQuery,
  StockQuery,
  UomConversionQuery,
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
  AddCompatibility,
  AddIdentifier,
  ChangeConversionStatus,
  ChangeSupplierStatus,
  ChangeUomStatus,
  compatibleParts,
  convert,
  CreateConversion,
  CreateSupplier,
  CreateUom,
  getPolicy,
  itemDetail,
  listCompatibility,
  listConversions,
  listItems,
  listStockPolicies,
  listSuppliers,
  listUoms,
  lookup,
  PutItemSettings,
  PutPolicy,
  PutStockPolicy,
  RemoveCompatibility,
  RemoveIdentifier,
  SeedUoms,
  UpdateConversion,
  UpdateSupplier,
  UpdateUom,
} from '../application/catalog';
import { PERMISSIONS as P } from '../application/common';
import { listLots } from '../application/lots';
import { listMovements, listStock } from '../application/queries';
import { listReservations } from '../application/reservations';
import { Api, body, checkAction } from './support';

const STATUS_ACTIONS = ['activate', 'deactivate'] as const;
const UomListQuery = z.object({
  status: z.enum(['active', 'inactive']).optional(),
  q: z.string().max(100).optional(),
});
const LookupQuery = z.object({ code: z.string().trim().min(1).max(200) });
const MachineQuery = z.object({ machine_id: z.uuid() });

@Controller('api/v1/inventory')
@ApiTags('inventory-catalog')
export class CatalogController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- units ---------------------------------------------------------------------------------------
  @Get('uoms')
  uoms(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(UomListQuery)) q: z.output<typeof UomListQuery>,
  ) {
    return this.api.read(principal, P.ITEM_READ, (tx) => listUoms(tx, q));
  }

  @Post('uoms')
  createUom(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateUom, b, principal, request, reply);
  }

  @Post('uoms/seed-defaults')
  seedUoms(
    @CurrentPrincipal() principal: Principal,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SeedUoms, {}, principal, request, reply);
  }

  @Patch('uoms/:id')
  updateUom(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateUom, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('uoms/:id/:action')
  uomStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, STATUS_ACTIONS);
    return this.api.run(ChangeUomStatus, { id, action: a }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- conversions ---------------------------------------------------------------------------------
  @Get('uom-conversions')
  conversions(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(UomConversionQuery)) q: z.output<typeof UomConversionQuery>,
  ) {
    return this.api.read(principal, P.ITEM_READ, (tx) => listConversions(tx, q));
  }

  @Post('uom-conversions')
  createConversion(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateConversion, b, principal, request, reply);
  }

  @Patch('uom-conversions/:id')
  updateConversion(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateConversion, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('uom-conversions/:id/:action')
  conversionStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, STATUS_ACTIONS);
    return this.api.run(ChangeConversionStatus, { id, action: a }, principal, request, reply, {
      versioned: true,
    });
  }

  @Get('convert')
  convert(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ConvertQuery)) q: z.output<typeof ConvertQuery>,
  ) {
    return this.api.read(principal, P.ITEM_READ, (tx) => convert(tx, q));
  }

  // -- policy --------------------------------------------------------------------------------------
  @Get('policy')
  policy(@CurrentPrincipal() principal: Principal) {
    return this.api.read(principal, P.ITEM_READ, (tx) => getPolicy(tx));
  }

  @Put('policy')
  putPolicy(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(PutPolicy, b, principal, request, reply, { versioned: true });
  }

  // -- items ---------------------------------------------------------------------------------------
  @Get('items')
  items(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(InventoryItemListQuery)) q: z.output<typeof InventoryItemListQuery>,
  ) {
    return this.api.read(principal, P.ITEM_READ, (tx) => listItems(tx, q, principal));
  }

  @Get('lookup')
  lookup(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(LookupQuery)) q: z.output<typeof LookupQuery>,
  ) {
    return this.api.read(principal, P.ITEM_READ, (tx) => lookup(tx, q.code));
  }

  @Get('compatible-parts')
  compatibleParts(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(MachineQuery)) q: z.output<typeof MachineQuery>,
  ) {
    return this.api.read(principal, P.ITEM_READ, (tx) => compatibleParts(tx, q.machine_id));
  }

  @Get('items/:id')
  item(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.ITEM_READ, (tx) => itemDetail(tx, id, principal));
  }

  @Put('items/:id/settings')
  putSettings(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(PutItemSettings, { ...body(b), item_id: id }, principal, request, reply, {
      versioned: true,
    });
  }

  @Get('items/:id/stock')
  itemStock(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(StockQuery)) q: z.output<typeof StockQuery>,
  ) {
    return this.api.read(principal, P.STOCK_READ, (tx) => listStock(tx, { ...q, item_id: id }));
  }

  @Get('items/:id/movements')
  itemMovements(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(MovementListQuery)) q: z.output<typeof MovementListQuery>,
  ) {
    return this.api.read(principal, P.MOVEMENT_READ, (tx) =>
      listMovements(tx, { ...q, item_id: id }),
    );
  }

  @Get('items/:id/lots')
  itemLots(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(LotListQuery)) q: z.output<typeof LotListQuery>,
  ) {
    return this.api.read(principal, P.STOCK_READ, (tx) =>
      listLots(tx, { ...q, item_id: id }, this.api.now()),
    );
  }

  @Get('items/:id/reservations')
  itemReservations(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(ReservationListQuery)) q: z.output<typeof ReservationListQuery>,
  ) {
    return this.api.read(principal, P.RESERVATION_READ, (tx) =>
      listReservations(tx, { ...q, item_id: id }),
    );
  }

  // -- identifiers ---------------------------------------------------------------------------------
  @Post('items/:id/identifiers')
  addIdentifier(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddIdentifier, { ...body(b), item_id: id }, principal, request, reply);
  }

  @Post('item-identifiers/:iid/remove')
  removeIdentifier(
    @CurrentPrincipal() principal: Principal,
    @Param('iid', new UuidPipe()) iid: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RemoveIdentifier, { id: iid }, principal, request, reply);
  }

  // -- suppliers -----------------------------------------------------------------------------------
  @Get('items/:id/suppliers')
  suppliers(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.ITEM_READ, (tx) => listSuppliers(tx, id, principal));
  }

  @Post('items/:id/suppliers')
  createSupplier(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateSupplier, { ...body(b), item_id: id }, principal, request, reply);
  }

  @Patch('item-suppliers/:sid')
  updateSupplier(
    @CurrentPrincipal() principal: Principal,
    @Param('sid', new UuidPipe()) sid: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateSupplier, { id: sid, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('item-suppliers/:sid/:action')
  supplierStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('sid', new UuidPipe()) sid: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, STATUS_ACTIONS);
    return this.api.run(ChangeSupplierStatus, { id: sid, action: a }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- compatibility -------------------------------------------------------------------------------
  @Get('items/:id/compatibility')
  compatibility(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.ITEM_READ, (tx) => listCompatibility(tx, id));
  }

  @Post('items/:id/compatibility')
  addCompatibility(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddCompatibility, { ...body(b), item_id: id }, principal, request, reply);
  }

  @Post('item-compatibility/:cid/remove')
  removeCompatibility(
    @CurrentPrincipal() principal: Principal,
    @Param('cid', new UuidPipe()) cid: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RemoveCompatibility, { id: cid }, principal, request, reply);
  }

  // -- stock policies ------------------------------------------------------------------------------
  @Get('items/:id/stock-policies')
  stockPolicies(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.ITEM_READ, (tx) => listStockPolicies(tx, id));
  }

  @Put('items/:id/stock-policies/:siteId')
  putStockPolicy(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('siteId', new UuidPipe()) siteId: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      PutStockPolicy,
      { ...body(b), item_id: id, site_id: siteId },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }
}
