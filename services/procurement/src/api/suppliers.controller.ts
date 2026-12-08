/**
 * Supplier master (plan §7.2): suppliers and their lifecycle, contacts, addresses, categories,
 * commercial catalog, certifications, qualification, communication log and performance.
 */
import {
  Body,
  Controller,
  Delete,
  Get,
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
import { z } from 'zod';
import { CommunicationQuery, IsoDate, SupplierItemQuery, SupplierListQuery } from '@mom/contracts';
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
  AddSupplierAddress,
  AddSupplierCertification,
  AddSupplierContact,
  AddSupplierItem,
  AssignSupplierCategory,
  CreateSupplier,
  listCommunications,
  listSupplierItems,
  listSuppliers,
  LogSupplierCommunication,
  RecordSupplierQualification,
  RemoveSupplierCategory,
  SupplierActionCommand,
  supplierDetail,
  supplierPerformance,
  UpdateSupplier,
  UpdateSupplierAddress,
  UpdateSupplierCertification,
  UpdateSupplierContact,
  UpdateSupplierItem,
} from '../application/suppliers';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

const SUPPLIER_ACTIONS = [
  'start-evaluation',
  'submit',
  'activate',
  'hold',
  'release-hold',
  'suspend',
  'requalify',
  'deactivate',
  'reactivate',
] as const;
/** Buyers, requesters and receivers pick suppliers; all of them may read the master. */
const SUPPLIER_READERS = [
  P.SUPPLIER_READ,
  P.RFQ_READ,
  P.PO_READ,
  P.REQUISITION_READ,
  P.RECEIPT_READ,
] as const;
const WindowQuery = z.object({ from: IsoDate.optional(), to: IsoDate.optional() });

type Rq = FastifyRequest;
type Rp = FastifyReply;

@Controller(BASE)
@ApiTags('procurement-suppliers')
export class SuppliersController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('suppliers')
  list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(SupplierListQuery)) q: z.output<typeof SupplierListQuery>,
  ) {
    return this.api.readAny(principal, SUPPLIER_READERS, (tx) =>
      listSuppliers(tx, q, this.api.now()),
    );
  }

  @Post('suppliers')
  create(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateSupplier, b, p, rq, rp, { location: at('suppliers') });
  }

  @Get('suppliers/:id')
  detail(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(principal, P.SUPPLIER_READ, async (tx) =>
      withEtag(rp, await supplierDetail(tx, principal, id, this.api.now())),
    );
  }

  @Patch('suppliers/:id')
  update(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateSupplier, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Get('suppliers/:id/performance')
  performance(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(WindowQuery)) q: z.output<typeof WindowQuery>,
  ) {
    return this.api.read(principal, P.SUPPLIER_READ, (tx) =>
      supplierPerformance(tx, id, this.api.now(), q.from, q.to),
    );
  }

  @Post('suppliers/:id/contacts')
  addContact(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AddSupplierContact, { ...body(b), supplier_id: id }, p, rq, rp);
  }

  @Patch('supplier-contacts/:id')
  updateContact(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateSupplierContact, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Post('suppliers/:id/addresses')
  addAddress(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AddSupplierAddress, { ...body(b), supplier_id: id }, p, rq, rp);
  }

  @Patch('supplier-addresses/:id')
  updateAddress(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateSupplierAddress, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Post('suppliers/:id/categories')
  assignCategory(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AssignSupplierCategory, { ...body(b), supplier_id: id }, p, rq, rp);
  }

  @Delete('suppliers/:id/categories/:categoryId')
  removeCategory(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('categoryId', new UuidPipe()) categoryId: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(
      RemoveSupplierCategory,
      { supplier_id: id, category_id: categoryId },
      p,
      rq,
      rp,
    );
  }

  @Get('supplier-items')
  items(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(SupplierItemQuery)) q: z.output<typeof SupplierItemQuery>,
  ) {
    return this.api.readAny(principal, SUPPLIER_READERS, (tx) => listSupplierItems(tx, q));
  }

  @Post('suppliers/:id/items')
  addItem(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AddSupplierItem, { ...body(b), supplier_id: id }, p, rq, rp);
  }

  @Patch('supplier-items/:id')
  updateItem(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateSupplierItem, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Post('suppliers/:id/certifications')
  addCertification(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AddSupplierCertification, { ...body(b), supplier_id: id }, p, rq, rp);
  }

  @Patch('supplier-certifications/:id')
  updateCertification(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateSupplierCertification, { id, changes: b }, p, rq, rp, {
      versioned: true,
    });
  }

  @Post('suppliers/:id/qualifications')
  qualify(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RecordSupplierQualification, { ...body(b), supplier_id: id }, p, rq, rp);
  }

  @Get('supplier-communications')
  communications(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(CommunicationQuery)) q: z.output<typeof CommunicationQuery>,
  ) {
    return this.api.readAny(principal, SUPPLIER_READERS, (tx) => listCommunications(tx, q));
  }

  @Post('suppliers/:id/communications')
  logCommunication(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(LogSupplierCommunication, { ...body(b), supplier_id: id }, p, rq, rp);
  }

  @Post('suppliers/:id/:action')
  action(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, SUPPLIER_ACTIONS);
    return this.api.run(SupplierActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }
}
