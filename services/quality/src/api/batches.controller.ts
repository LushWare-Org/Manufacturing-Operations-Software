/** Batch quality, approvals, dashboard and reports (plan §7). */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ApprovalListQuery,
  BatchListQuery,
  QualityReportQuery,
  QualitySummaryBody,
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
  type CommandDefinition,
  type Database,
  type Principal,
} from '@mom/service-kit';
import {
  approvalDetail,
  ApproveRequest,
  AssignRequest,
  CancelRequest,
  listApprovals,
  pendingForMe,
  RejectRequest,
  RequestChanges,
} from '../application/approvals';
import {
  BatchAction,
  batchHistory,
  batchStatus,
  listBatches,
  qualitySummary,
  ResendInstruction,
} from '../application/batches';
import { PERMISSIONS as P } from '../application/common';
import { defectsById, listDefects } from '../application/defects';
import { inspectionsById, listInspections } from '../application/inspections';
import { listNcrs, ncrsById } from '../application/ncrs';
import { dashboard, report, REPORTS } from '../application/reports';
import { Api, body, checkAction, withEtag } from './support';

const BATCH_ACTIONS = [
  'hold',
  'quarantine',
  'release',
  'reject',
  'rework',
  'conditional-accept',
  'awaiting-inspection',
  'resend',
] as const;
const APPROVAL_ACTIONS: Record<string, CommandDefinition> = {
  approve: ApproveRequest,
  reject: RejectRequest,
  'request-changes': RequestChanges,
  cancel: CancelRequest,
  assign: AssignRequest,
};
const SiteQuery = z.object({ site_id: z.uuid().optional() });
const MineQuery = ApprovalListQuery.extend({
  mine: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => v === true || v === 'true')
    .optional(),
});

@Controller('api/v1/quality')
@ApiTags('quality-batches')
export class BatchesController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- batches -------------------------------------------------------------------------------------
  @Get('batches')
  batches(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(BatchListQuery)) q: z.output<typeof BatchListQuery>,
  ) {
    return this.api.read(principal, P.BATCH_READ, (tx) => listBatches(tx, q));
  }

  @Post('batches/quality-summary')
  @HttpCode(200)
  summary(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(QualitySummaryBody)) b: z.output<typeof QualitySummaryBody>,
  ) {
    return this.api.read(principal, P.BATCH_READ, async (tx) => ({
      items: await qualitySummary(tx, b.lot_ids),
    }));
  }

  @Get('batches/:lotId/status')
  status(
    @CurrentPrincipal() principal: Principal,
    @Param('lotId', new UuidPipe()) lotId: string,
    @Query(new ZodPipe(SiteQuery)) q: z.output<typeof SiteQuery>,
  ) {
    return this.api.read(principal, P.BATCH_READ, (tx) =>
      batchStatus(tx, q.site_id ?? null, lotId),
    );
  }

  @Get('batches/:lotId/history')
  history(@CurrentPrincipal() principal: Principal, @Param('lotId', new UuidPipe()) lotId: string) {
    const now = this.api.now();
    return this.api.read(principal, P.BATCH_READ, (tx) =>
      batchHistory(tx, lotId, {
        inspections: (ids) => inspectionsById(tx, ids),
        defects: (ids) => defectsById(tx, ids),
        ncrs: (ids) => ncrsById(tx, ids, now),
      }),
    );
  }

  @Get('batches/:lotId/inspections')
  inspections(
    @CurrentPrincipal() principal: Principal,
    @Param('lotId', new UuidPipe()) lotId: string,
  ) {
    return this.api.read(principal, P.INSPECTION_READ, (tx) =>
      listInspections(tx, { lot_id: lotId, limit: 200 }),
    );
  }

  @Get('batches/:lotId/defects')
  defects(@CurrentPrincipal() principal: Principal, @Param('lotId', new UuidPipe()) lotId: string) {
    return this.api.read(principal, P.DEFECT_READ, (tx) =>
      listDefects(tx, { lot_id: lotId, limit: 200 }),
    );
  }

  @Get('batches/:lotId/non-conformances')
  ncrs(@CurrentPrincipal() principal: Principal, @Param('lotId', new UuidPipe()) lotId: string) {
    return this.api.read(principal, P.NCR_READ, (tx) =>
      listNcrs(tx, { lot_id: lotId, limit: 200 }, this.api.now()),
    );
  }

  @Post('batches/:lotId/:action')
  batchAction(
    @CurrentPrincipal() principal: Principal,
    @Param('lotId', new UuidPipe()) lotId: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, BATCH_ACTIONS);
    if (a === 'resend') {
      return this.api.run(
        ResendInstruction,
        { lot_id: lotId, site_id: body(b).site_id },
        principal,
        request,
        reply,
      );
    }
    return this.api.run(
      BatchAction,
      { lot_id: lotId, action: a, body: body(b) },
      principal,
      request,
      reply,
    );
  }

  // -- approvals -----------------------------------------------------------------------------------
  @Get('approvals')
  approvals(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(MineQuery)) q: z.output<typeof MineQuery>,
  ) {
    return this.api.read(principal, P.APPROVAL_DECIDE, (tx) =>
      listApprovals(tx, q, q.mine ? { mine: principal.id } : {}),
    );
  }

  @Get('approvals/pending')
  pending(@CurrentPrincipal() principal: Principal) {
    return this.api.read(principal, P.APPROVAL_DECIDE, async (tx) => ({
      items: await pendingForMe(tx, principal, this.api.now()),
    }));
  }

  @Get('approvals/:id')
  approval(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.APPROVAL_DECIDE, async (tx) =>
      withEtag(reply, await approvalDetail(tx, id, principal, this.api.now())),
    );
  }

  @Post('approvals/:id/:action')
  decide(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, Object.keys(APPROVAL_ACTIONS));
    return this.api.run(APPROVAL_ACTIONS[a]!, { id, body: body(b) }, principal, request, reply);
  }

  // -- dashboard and reports -----------------------------------------------------------------------
  @Get('dashboard')
  dashboard(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(QualityReportQuery)) q: z.output<typeof QualityReportQuery>,
  ) {
    return this.api.read(principal, P.REPORT_READ, (tx) => dashboard(tx, q, this.api.now()));
  }

  @Get('reports/:name')
  report(
    @CurrentPrincipal() principal: Principal,
    @Param('name') name: string,
    @Query(new ZodPipe(QualityReportQuery)) q: z.output<typeof QualityReportQuery>,
  ) {
    const r = checkAction(name, REPORTS);
    return this.api.read(principal, P.REPORT_READ, (tx) => report(tx, r, q, this.api.now()));
  }
}
