/**
 * Procurement configuration (plan §7.1): policy, purchase categories, payment / delivery terms,
 * tax codes, exchange rates, approval rules, approval authorities and delegations. Reference
 * lists are readable by every procurement role; changes need procurement.config.manage (checked
 * in the commands).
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
import { ApprovalRuleResolveQuery } from '@mom/contracts';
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
  CreateApprovalAuthority,
  CreateApprovalRule,
  CreateCategory,
  CreateDelegation,
  CreateExchangeRate,
  CreateTaxCode,
  CreateTerm,
  getPolicy,
  listApprovalRules,
  listAuthorities,
  listCategories,
  listDelegations,
  listExchangeRates,
  listTaxCodes,
  listTerms,
  previewApprovalRule,
  PutPolicy,
  RevokeDelegation,
  SeedConfiguration,
  UpdateApprovalAuthority,
  UpdateApprovalRule,
  UpdateCategory,
  UpdateTaxCode,
  UpdateTerm,
} from '../application/catalog';
import { PERMISSIONS as P } from '../application/common';
import { Api, at, BASE } from './support';

/** Every procurement role reads the reference lists. */
export const ANY_PROCUREMENT = [
  P.REQUISITION_READ,
  P.SUPPLIER_READ,
  P.RFQ_READ,
  P.PO_READ,
  P.RECEIPT_READ,
  P.REPORT_READ,
  P.CONFIG_MANAGE,
] as const;

const StatusQuery = z.object({ status: z.string().max(20).optional() });
const TermQuery = StatusQuery.extend({ type: z.enum(['payment', 'delivery']).optional() });
const RateQuery = z.object({ currency: z.string().length(3).optional() });
const RuleQuery = StatusQuery.extend({ subject_type: z.string().max(30).optional() });
const AuthorityQuery = z.object({ user_id: z.uuid().optional() });

@Controller(BASE)
@ApiTags('procurement-config')
export class ConfigController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('policy')
  policy(@CurrentPrincipal() principal: Principal) {
    return this.api.readAny(principal, ANY_PROCUREMENT, (tx) => getPolicy(tx));
  }

  @Put('policy')
  putPolicy(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(PutPolicy, b, p, rq, rp);
  }

  @Post('config/seed')
  seed(
    @CurrentPrincipal() p: Principal,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(SeedConfiguration, {}, p, rq, rp);
  }

  // -- categories --------------------------------------------------------------------------------
  @Get('categories')
  categories(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(StatusQuery)) q: z.output<typeof StatusQuery>,
  ) {
    return this.api.readAny(principal, ANY_PROCUREMENT, (tx) => listCategories(tx, q.status));
  }

  @Post('categories')
  createCategory(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(CreateCategory, b, p, rq, rp, { location: at('categories') });
  }

  @Patch('categories/:id')
  updateCategory(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(UpdateCategory, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  // -- terms -------------------------------------------------------------------------------------
  @Get('terms')
  terms(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(TermQuery)) q: z.output<typeof TermQuery>,
  ) {
    return this.api.readAny(principal, ANY_PROCUREMENT, (tx) => listTerms(tx, q.type, q.status));
  }

  @Post('terms')
  createTerm(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(CreateTerm, b, p, rq, rp, { location: at('terms') });
  }

  @Patch('terms/:id')
  updateTerm(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(UpdateTerm, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  // -- tax codes ---------------------------------------------------------------------------------
  @Get('tax-codes')
  taxCodes(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(StatusQuery)) q: z.output<typeof StatusQuery>,
  ) {
    return this.api.readAny(principal, ANY_PROCUREMENT, (tx) => listTaxCodes(tx, q.status));
  }

  @Post('tax-codes')
  createTaxCode(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(CreateTaxCode, b, p, rq, rp, { location: at('tax-codes') });
  }

  @Patch('tax-codes/:id')
  updateTaxCode(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(UpdateTaxCode, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  // -- exchange rates ----------------------------------------------------------------------------
  @Get('exchange-rates')
  rates(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(RateQuery)) q: z.output<typeof RateQuery>,
  ) {
    return this.api.readAny(principal, ANY_PROCUREMENT, (tx) => listExchangeRates(tx, q.currency));
  }

  @Post('exchange-rates')
  createRate(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(CreateExchangeRate, b, p, rq, rp);
  }

  // -- approval rules, authorities and delegations ----------------------------------------------
  @Get('approval-rules')
  rules(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(RuleQuery)) q: z.output<typeof RuleQuery>,
  ) {
    return this.api.readAny(principal, ANY_PROCUREMENT, (tx) =>
      listApprovalRules(tx, q.subject_type, q.status),
    );
  }

  @Get('approval-rules/resolve')
  resolveRule(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ApprovalRuleResolveQuery)) q: z.output<typeof ApprovalRuleResolveQuery>,
  ) {
    return this.api.readAny(principal, ANY_PROCUREMENT, (tx) => previewApprovalRule(tx, q));
  }

  @Post('approval-rules')
  createRule(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(CreateApprovalRule, b, p, rq, rp, { location: at('approval-rules') });
  }

  @Patch('approval-rules/:id')
  updateRule(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(UpdateApprovalRule, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Get('approval-authorities')
  authorities(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(AuthorityQuery)) q: z.output<typeof AuthorityQuery>,
  ) {
    return this.api.readAny(principal, [P.CONFIG_MANAGE, P.APPROVAL_DECIDE, P.AUDIT_READ], (tx) =>
      listAuthorities(tx, q.user_id),
    );
  }

  @Post('approval-authorities')
  createAuthority(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(CreateApprovalAuthority, b, p, rq, rp, {
      location: at('approval-authorities'),
    });
  }

  @Patch('approval-authorities/:id')
  updateAuthority(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(UpdateApprovalAuthority, { id, changes: b }, p, rq, rp, {
      versioned: true,
    });
  }

  @Get('delegations')
  delegations(@CurrentPrincipal() principal: Principal) {
    return this.api.readAny(principal, ANY_PROCUREMENT, (tx) => listDelegations(tx, principal));
  }

  @Post('delegations')
  createDelegation(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(CreateDelegation, b, p, rq, rp, { location: at('delegations') });
  }

  @Post('delegations/:id/revoke')
  revokeDelegation(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() rq: FastifyRequest,
    @Res({ passthrough: true }) rp: FastifyReply,
  ) {
    return this.api.run(RevokeDelegation, { id }, p, rq, rp, { versioned: true });
  }
}
