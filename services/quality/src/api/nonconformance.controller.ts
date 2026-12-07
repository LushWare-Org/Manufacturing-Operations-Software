/** Defects, non-conformance reports, CAPA and root cause analyses (plan §7). */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { type z } from 'zod';
import { CapaListQuery, NcrListQuery, QualityDefectListQuery } from '@mom/contracts';
import type { Clock } from '@mom/kernel';
import {
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  transitionHistory,
  UuidPipe,
  ZodPipe,
  type CommandBus,
  type CommandDefinition,
  type Database,
  type Principal,
} from '@mom/service-kit';
import {
  AddCapaAction,
  CancelCapa,
  CancelCapaAction,
  capaDetail,
  CompleteCapaAction,
  CreateCapa,
  LinkCapaNcrs,
  listCapa,
  PlanCapaActions,
  ReopenCapa,
  StartCapaInvestigation,
  SubmitCapa,
  UpdateCapa,
  UpdateCapaAction,
  VerifyCapaEffectiveness,
} from '../application/capa';
import { authorizeEither, PERMISSIONS as P } from '../application/common';
import {
  CancelDefect,
  CreateDefect,
  defectDetail,
  DispositionDefect,
  LinkDefectMaintenance,
  listDefects,
  UpdateDefect,
} from '../application/defects';
import {
  AddNcrAction,
  AddNcrLots,
  CancelNcrAction,
  CloseNcr,
  CompleteNcrAction,
  CreateNcr,
  DecideNcrDisposition,
  InvestigateNcr,
  LinkNcrDefects,
  LinkNcrMaintenance,
  listNcrs,
  NcrReadyForVerification,
  ncrDetail,
  RecordNcrRootCause,
  RejectNcr,
  ReopenNcr,
  RequireContainment,
  ReviewNcr,
  SubmitNcr,
  UpdateNcr,
  UpdateNcrAction,
  VerifyNcr,
} from '../application/ncrs';
import { CompleteRca, CreateRca, rcaDetail, UpdateRca } from '../application/rca';
import { one } from '../infrastructure/sql';
import { Api, at, body, checkAction, withEtag } from './support';

const DEFECT_ACTIONS: Record<string, CommandDefinition> = {
  disposition: DispositionDefect,
  cancel: CancelDefect,
  'link-maintenance': LinkDefectMaintenance,
};
const NCR_ACTIONS: Record<string, CommandDefinition> = {
  submit: SubmitNcr,
  review: ReviewNcr,
  reject: RejectNcr,
  'require-containment': RequireContainment,
  investigate: InvestigateNcr,
  'root-cause': RecordNcrRootCause,
  disposition: DecideNcrDisposition,
  'ready-for-verification': NcrReadyForVerification,
  verify: VerifyNcr,
  close: CloseNcr,
  reopen: ReopenNcr,
  containment: AddNcrAction,
  actions: AddNcrAction,
  lots: AddNcrLots,
  defects: LinkNcrDefects,
  'link-maintenance': LinkNcrMaintenance,
};
const NCR_ACTION_ITEM: Record<string, CommandDefinition> = {
  complete: CompleteNcrAction,
  cancel: CancelNcrAction,
};
const CAPA_ACTIONS: Record<string, CommandDefinition> = {
  submit: SubmitCapa,
  'start-investigation': StartCapaInvestigation,
  'plan-actions': PlanCapaActions,
  cancel: CancelCapa,
  reopen: ReopenCapa,
  actions: AddCapaAction,
  'verify-effectiveness': VerifyCapaEffectiveness,
  close: VerifyCapaEffectiveness,
  links: LinkCapaNcrs,
};
const CAPA_ACTION_ITEM: Record<string, CommandDefinition> = {
  complete: CompleteCapaAction,
  cancel: CancelCapaAction,
};

@Controller('api/v1/quality')
@ApiTags('quality-nonconformance')
export class NonConformanceController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- defects -------------------------------------------------------------------------------------
  @Get('defects')
  defects(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(QualityDefectListQuery)) q: z.output<typeof QualityDefectListQuery>,
  ) {
    return this.api.read(principal, P.DEFECT_READ, (tx) => listDefects(tx, q));
  }

  @Post('defects')
  createDefect(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateDefect, b, principal, request, reply, { location: at('defects') });
  }

  @Get('defects/:id')
  defect(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.DEFECT_READ, async (tx) =>
      withEtag(reply, await defectDetail(tx, id)),
    );
  }

  @Patch('defects/:id')
  updateDefect(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateDefect, { id, changes: b ?? {} }, principal, request, reply);
  }

  @Post('defects/:id/:action')
  defectAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, Object.keys(DEFECT_ACTIONS));
    return this.api.run(DEFECT_ACTIONS[a]!, { id, body: body(b) }, principal, request, reply);
  }

  // -- NCR -----------------------------------------------------------------------------------------
  @Get('non-conformances')
  ncrs(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(NcrListQuery)) q: z.output<typeof NcrListQuery>,
  ) {
    return this.api.read(principal, P.NCR_READ, (tx) => listNcrs(tx, q, this.api.now()));
  }

  @Post('non-conformances')
  createNcr(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateNcr, b, principal, request, reply, {
      location: at('non-conformances'),
    });
  }

  @Get('non-conformances/:id')
  ncr(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.NCR_READ, async (tx) =>
      withEtag(reply, await ncrDetail(tx, id, { now: this.api.now() })),
    );
  }

  @Get('non-conformances/:id/history')
  ncrHistory(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.NCR_READ, async (tx) => {
      const visible = await one(tx, sql`SELECT 1 FROM quality.non_conformance WHERE id = ${id}`);
      return { items: visible ? await transitionHistory(tx, this.api.db.platform, [id]) : [] };
    });
  }

  @Patch('non-conformances/:id')
  updateNcr(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateNcr, { id, changes: b ?? {} }, principal, request, reply);
  }

  @Post('non-conformances/:id/:action')
  ncrAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, Object.keys(NCR_ACTIONS));
    const payload =
      a === 'containment'
        ? { id, body: { ...body(b), action_type: 'containment' } }
        : { id, body: body(b) };
    return this.api.run(NCR_ACTIONS[a]!, payload, principal, request, reply);
  }

  @Patch('ncr-actions/:id')
  updateNcrAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateNcrAction, { id, changes: b ?? {} }, principal, request, reply);
  }

  @Post('ncr-actions/:id/:action')
  ncrActionItem(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, Object.keys(NCR_ACTION_ITEM));
    return this.api.run(NCR_ACTION_ITEM[a]!, { id, body: body(b) }, principal, request, reply);
  }

  // -- CAPA ----------------------------------------------------------------------------------------
  @Get('capa')
  capas(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(CapaListQuery)) q: z.output<typeof CapaListQuery>,
  ) {
    return this.api.read(principal, P.CAPA_READ, (tx) => listCapa(tx, q, this.api.now()));
  }

  @Post('capa')
  createCapa(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateCapa, b, principal, request, reply, { location: at('capa') });
  }

  @Get('capa/:id')
  capa(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.CAPA_READ, async (tx) =>
      withEtag(reply, await capaDetail(tx, id, this.api.now())),
    );
  }

  @Get('capa/:id/history')
  capaHistory(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.CAPA_READ, async (tx) => {
      const visible = await one(tx, sql`SELECT 1 FROM quality.capa WHERE id = ${id}`);
      return { items: visible ? await transitionHistory(tx, this.api.db.platform, [id]) : [] };
    });
  }

  @Patch('capa/:id')
  updateCapa(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateCapa, { id, changes: b ?? {} }, principal, request, reply);
  }

  @Post('capa/:id/:action')
  capaAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, Object.keys(CAPA_ACTIONS));
    const payload =
      a === 'close' ? { id, body: { ...body(b), result: 'effective' } } : { id, body: body(b) };
    return this.api.run(CAPA_ACTIONS[a]!, payload, principal, request, reply);
  }

  @Patch('capa-actions/:id')
  updateCapaAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateCapaAction, { id, changes: b ?? {} }, principal, request, reply);
  }

  @Post('capa-actions/:id/:action')
  capaActionItem(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, Object.keys(CAPA_ACTION_ITEM));
    return this.api.run(CAPA_ACTION_ITEM[a]!, { id, body: body(b) }, principal, request, reply);
  }

  // -- RCA -----------------------------------------------------------------------------------------
  @Post('rca')
  createRca(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateRca, b, principal, request, reply, { location: at('rca') });
  }

  @Get('rca/:id')
  rca(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    authorizeEither(principal, [P.NCR_READ, P.CAPA_READ], null);
    return this.api.read(
      principal,
      principal.hasAnyPermission(P.NCR_READ) ? P.NCR_READ : P.CAPA_READ,
      async (tx) => withEtag(reply, await rcaDetail(tx, id)),
    );
  }

  @Patch('rca/:id')
  updateRca(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateRca, { id, changes: b ?? {} }, principal, request, reply);
  }

  @Post('rca/:id/complete')
  completeRca(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CompleteRca, { id }, principal, request, reply);
  }
}
