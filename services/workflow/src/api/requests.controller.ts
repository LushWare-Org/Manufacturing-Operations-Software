/** Approval requests, tasks, the timeline, notifications, the directory and reports (plan §7). */
import {
  Body,
  Controller,
  Get,
  HttpCode,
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
import {
  WF_REQUEST_ACTIONS,
  WfActivityQuery,
  WfAuthorizationCheckBody,
  WfDashboardQuery,
  WfRequestListQuery,
  WfTaskListQuery,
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
import { directory } from '../application/directory';
import { myNotifications } from '../application/notifications';
import { dashboard, kpis } from '../application/reports';
import {
  AddRequestComment,
  CreateRequest,
  RecordExecution,
  RequestActionCommand,
  RetryWorkflow,
  UpdateRequest,
} from '../application/requests';
import {
  authorizationCheck,
  BulkApprove,
  DecideTask,
  DelegateTask,
  ReassignTask,
  RecommendDecision,
  RequestInformation,
} from '../application/tasks';
import {
  listActivity,
  listRequests,
  listTasks,
  requestDetail,
  taskDetail,
} from '../application/views';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;
const DECISIONS = ['approve', 'reject', 'return', 'abstain'] as const;
const DirectoryQuery = z.object({
  q: z.string().max(100).optional(),
  role_code: z.string().max(50).optional(),
  site_id: z.uuid().optional(),
});
/** Anyone taking part in approvals may read requests and the people directory. */
const PARTICIPANT = [P.REQUEST_READ, P.TASK_DECIDE, P.REQUEST_CREATE] as const;

@Controller(BASE)
@ApiTags('workflow-requests-tasks')
export class RequestsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- overview ----------------------------------------------------------------------------------
  @Get('dashboard')
  dashboard(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(WfDashboardQuery)) q: z.output<typeof WfDashboardQuery>,
  ) {
    return this.api.readAny(p, [P.REPORT_READ, ...PARTICIPANT], (tx) =>
      dashboard(tx, q, p, this.api.now()),
    );
  }

  @Get('reports/kpis')
  kpis(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(WfDashboardQuery)) q: z.output<typeof WfDashboardQuery>,
  ) {
    return this.api.read(p, P.REPORT_READ, (tx) => kpis(tx, q, this.api.now()));
  }

  @Get('activity')
  activity(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(WfActivityQuery)) q: z.output<typeof WfActivityQuery>,
  ) {
    return this.api.read(p, P.AUDIT_READ, (tx) => listActivity(tx, q));
  }

  @Get('notifications')
  notifications(@CurrentPrincipal() p: Principal) {
    return this.api.readMine(p, async (tx) => ({ items: await myNotifications(tx, p.id) }));
  }

  @Get('directory')
  directory(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(DirectoryQuery)) q: z.output<typeof DirectoryQuery>,
  ) {
    return this.api.readAny(p, [...PARTICIPANT, P.RULE_READ, P.DEFINITION_READ], async (tx) => ({
      items: await directory(tx, q),
    }));
  }

  // -- requests ----------------------------------------------------------------------------------
  @Get('requests')
  requests(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(WfRequestListQuery)) q: z.output<typeof WfRequestListQuery>,
  ) {
    if (q.mine) return this.api.readMine(p, (tx) => listRequests(tx, q, p));
    return this.api.read(p, P.REQUEST_READ, (tx) => listRequests(tx, q, p));
  }

  @Post('requests')
  create(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateRequest, b, p, rq, rp, { location: at('requests') });
  }

  @Get('requests/:id')
  request(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.readAny(p, PARTICIPANT, async (tx) =>
      withEtag(rp, await requestDetail(tx, id, p, this.api.now())),
    );
  }

  @Patch('requests/:id')
  update(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateRequest, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Get('requests/:id/history')
  history(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.readAny(p, PARTICIPANT, (tx) =>
      listActivity(tx, { request_id: id, limit: 500 }),
    );
  }

  @Post('requests/:id/comments')
  comment(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AddRequestComment, { ...body(b), id }, p, rq, rp);
  }

  @Post('requests/:id/execution')
  execution(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RecordExecution, { ...body(b), id }, p, rq, rp);
  }

  @Post('requests/:id/retry')
  retry(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RetryWorkflow, { id }, p, rq, rp);
  }

  @Post('requests/:id/:action')
  @HttpCode(200)
  requestAction(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, WF_REQUEST_ACTIONS);
    return this.api.run(RequestActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  // -- tasks -------------------------------------------------------------------------------------
  @Get('tasks')
  tasks(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(WfTaskListQuery)) q: z.output<typeof WfTaskListQuery>,
  ) {
    if (q.scope === 'mine')
      return this.api.readMine(p, (tx) => listTasks(tx, q, p, this.api.now()));
    return this.api.read(p, P.REQUEST_READ, (tx) => listTasks(tx, q, p, this.api.now()));
  }

  @Post('tasks/bulk-approve')
  @HttpCode(200)
  bulk(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(BulkApprove, b, p, rq, rp);
  }

  @Get('tasks/:id')
  task(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.readMine(p, async (tx) =>
      withEtag(rp, await taskDetail(tx, id, p, this.api.now())),
    );
  }

  @Post('tasks/:id/authorization-check')
  @HttpCode(200)
  check(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(WfAuthorizationCheckBody)) b: z.output<typeof WfAuthorizationCheckBody>,
  ) {
    return this.api.readMine(p, (tx) => authorizationCheck(tx, p, id, b.decision, this.api.now()));
  }

  @Post('tasks/:id/request-information')
  information(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RequestInformation, { ...body(b), id }, p, rq, rp);
  }

  @Post('tasks/:id/recommend')
  recommend(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RecommendDecision, { ...body(b), id }, p, rq, rp);
  }

  @Post('tasks/:id/delegate')
  @HttpCode(200)
  delegate(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(DelegateTask, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('tasks/:id/reassign')
  @HttpCode(200)
  reassign(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ReassignTask, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('tasks/:id/:decision')
  @HttpCode(200)
  decide(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('decision') decision: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const d = checkAction(decision, DECISIONS);
    return this.api.run(DecideTask, { ...body(b), id, decision: d }, p, rq, rp, {
      versioned: true,
    });
  }
}
