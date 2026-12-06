/**
 * Sections B–D and F: warehouses and locations, stock and the ledger, stock movements, lots and
 * serial numbers (plan §7.1).
 */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { type z } from 'zod';
import {
  AvailabilityCheckBody,
  LedgerQuery,
  LotListQuery,
  MovementListQuery,
  SerialListQuery,
  StockAvailabilityQuery,
  StockQuery,
  WarehouseListQuery,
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
import { canSeeValue, PERMISSIONS as P } from '../application/common';
import {
  ChangeLotStatus,
  CreateLot,
  getLot,
  listLots,
  listSerials,
  serialDetail,
  traceability,
  UpdateLot,
} from '../application/lots';
import {
  CancelMovement,
  CreateMovement,
  ENDPOINTS,
  PostMovement,
  ReverseMovement,
} from '../application/movements';
import {
  availability,
  availabilityCheck,
  listLedger,
  listMovements,
  listStock,
  movementDetail,
} from '../application/queries';
import {
  ChangeLocationStatus,
  ChangeWarehouseStatus,
  CreateLocation,
  CreateWarehouse,
  getLocation,
  getWarehouseRow,
  listLocations,
  listWarehouses,
  UpdateLocation,
  UpdateWarehouse,
  warehouseViews,
} from '../application/warehouses';
import { Api, body, checkAction, withEtag } from './support';

const STATUS_ACTIONS = ['activate', 'deactivate'] as const;
const LOCATION_ACTIONS = ['activate', 'deactivate', 'block'] as const;
const MOVEMENT_ACTIONS = ['post', 'cancel', 'reverse'] as const;

@Controller('api/v1/inventory')
@ApiTags('inventory-stock')
export class StockController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  private visible(principal: Principal) {
    return (siteId: string | null) => canSeeValue(principal, siteId);
  }

  // -- warehouses ----------------------------------------------------------------------------------
  @Get('warehouses')
  warehouses(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(WarehouseListQuery)) q: z.output<typeof WarehouseListQuery>,
  ) {
    return this.api.read(principal, P.WAREHOUSE_READ, (tx) => listWarehouses(tx, q, principal));
  }

  @Post('warehouses')
  createWarehouse(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateWarehouse, b, principal, request, reply, {
      location: (d) => `/api/v1/inventory/warehouses/${String(d.id)}`,
    });
  }

  @Get('warehouses/:id')
  warehouse(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.WAREHOUSE_READ, async (tx) => {
      const [view] = await warehouseViews(tx, [await getWarehouseRow(tx, id)], principal);
      return withEtag(reply, view!);
    });
  }

  @Patch('warehouses/:id')
  updateWarehouse(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateWarehouse, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Get('warehouses/:id/stock')
  warehouseStock(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(StockQuery)) q: z.output<typeof StockQuery>,
  ) {
    return this.api.read(principal, P.STOCK_READ, (tx) =>
      listStock(tx, { ...q, warehouse_id: id }),
    );
  }

  @Get('warehouses/:id/locations')
  locations(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.WAREHOUSE_READ, (tx) => listLocations(tx, id));
  }

  @Post('warehouses/:id/locations')
  createLocation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      CreateLocation,
      { ...body(b), warehouse_id: id },
      principal,
      request,
      reply,
    );
  }

  @Post('warehouses/:id/:action')
  warehouseStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, STATUS_ACTIONS);
    return this.api.run(
      ChangeWarehouseStatus,
      { ...body(b), id, action: a },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }

  @Get('locations/:id')
  location(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.WAREHOUSE_READ, async (tx) =>
      withEtag(reply, await getLocation(tx, id)),
    );
  }

  @Patch('locations/:id')
  updateLocation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateLocation, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('locations/:id/:action')
  locationStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, LOCATION_ACTIONS);
    return this.api.run(
      ChangeLocationStatus,
      { ...body(b), id, action: a },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }

  // -- stock ---------------------------------------------------------------------------------------
  @Get('stock')
  stock(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(StockQuery)) q: z.output<typeof StockQuery>,
  ) {
    return this.api.read(principal, P.STOCK_READ, (tx) => listStock(tx, q));
  }

  @Get('availability')
  availability(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(StockAvailabilityQuery)) q: z.output<typeof StockAvailabilityQuery>,
  ) {
    return this.api.read(principal, P.STOCK_READ, (tx) => availability(tx, q));
  }

  @Post('availability-check')
  availabilityCheck(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(AvailabilityCheckBody)) b: z.output<typeof AvailabilityCheckBody>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    reply.status(200);
    return this.api.read(principal, P.STOCK_READ, (tx) => availabilityCheck(tx, b));
  }

  @Get('ledger')
  ledger(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(LedgerQuery)) q: z.output<typeof LedgerQuery>,
  ) {
    return this.api.read(principal, P.STOCK_READ, (tx) =>
      listLedger(tx, q, this.visible(principal)),
    );
  }

  // -- movements -----------------------------------------------------------------------------------
  @Get('movements')
  movements(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(MovementListQuery)) q: z.output<typeof MovementListQuery>,
  ) {
    return this.api.read(principal, P.MOVEMENT_READ, (tx) => listMovements(tx, q));
  }

  @Post('movements')
  createMovement(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { endpoint: _ignored, ...rest } = body(b);
    return this.api.run(CreateMovement, rest, principal, request, reply, {
      location: (d) => `/api/v1/inventory/movements/${String(d.id)}`,
    });
  }

  @Get('movements/:id')
  movement(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.MOVEMENT_READ, async (tx) =>
      withEtag(reply, await movementDetail(tx, id, this.visible(principal))),
    );
  }

  /** Typed entry points: /movements/receipts, /issues, /transfers, … (plan §5.3). */
  @Post('movements/:endpoint')
  createTyped(
    @CurrentPrincipal() principal: Principal,
    @Param('endpoint') endpoint: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const e = checkAction(endpoint, ENDPOINTS);
    return this.api.run(CreateMovement, { ...body(b), endpoint: e }, principal, request, reply, {
      location: (d) => `/api/v1/inventory/movements/${String(d.id)}`,
    });
  }

  @Post('movements/:id/:action')
  movementAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, MOVEMENT_ACTIONS);
    const command = a === 'post' ? PostMovement : a === 'cancel' ? CancelMovement : ReverseMovement;
    const payload = a === 'post' ? { id } : { ...body(b), id };
    return this.api.run(command, payload, principal, request, reply, { versioned: true });
  }

  // -- lots ----------------------------------------------------------------------------------------
  @Get('lots')
  lots(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(LotListQuery)) q: z.output<typeof LotListQuery>,
  ) {
    return this.api.read(principal, P.STOCK_READ, (tx) => listLots(tx, q, this.api.now()));
  }

  @Post('lots')
  createLot(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateLot, b, principal, request, reply, {
      location: (d) => `/api/v1/inventory/lots/${String(d.id)}`,
    });
  }

  @Get('lots/:id')
  lot(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.STOCK_READ, async (tx) =>
      withEtag(reply, await getLot(tx, id, this.api.now())),
    );
  }

  @Patch('lots/:id')
  updateLot(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateLot, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('lots/:id/status')
  lotStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(ChangeLotStatus, { ...body(b), id }, principal, request, reply, {
      versioned: true,
    });
  }

  @Get('lots/:id/traceability')
  lotTraceability(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.api.read(principal, P.STOCK_READ, (tx) => traceability(tx, id, this.api.now()));
  }

  @Get('lots/:id/movements')
  lotMovements(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(LedgerQuery)) q: z.output<typeof LedgerQuery>,
  ) {
    return this.api.read(principal, P.STOCK_READ, (tx) =>
      listLedger(tx, { ...q, lot_id: id }, this.visible(principal)),
    );
  }

  // -- serials -------------------------------------------------------------------------------------
  @Get('serials')
  serials(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(SerialListQuery)) q: z.output<typeof SerialListQuery>,
  ) {
    return this.api.read(principal, P.STOCK_READ, (tx) => listSerials(tx, q));
  }

  @Get('serials/:id')
  serial(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.STOCK_READ, (tx) => serialDetail(tx, id));
  }
}
