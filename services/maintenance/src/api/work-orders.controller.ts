/**
 * Work orders and their execution (plan §7): lifecycle, tasks, findings, comments, component
 * replacements, assignments (workforce projection), labour, spare parts and costs. Lifecycle
 * actions and updates are versioned (If-Match); per-plant permissions are checked in the handlers.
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
import { type z } from 'zod';
import {
  AssignmentListQuery,
  MaintenanceWorkOrderAction,
  MaintenanceWorkOrderListQuery,
  MaterialListQuery,
} from '@mom/contracts';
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
  type Database,
  type Principal,
} from '@mom/service-kit';
import {
  AcceptAssignment,
  ArriveAssignment,
  laborSummary,
  listAssignments,
  RecordLabor,
  VoidLabor,
  workOrderAssignments,
} from '../application/assignments';
import { PERMISSIONS as P } from '../application/common';
import { DecideCost, RecordCost, SetCostEstimates, workOrderCosts } from '../application/costs';
import {
  AddSparePart,
  listMaterials,
  RemoveSparePart,
  sparePartsView,
  UpdateSparePart,
} from '../application/materials';
import {
  AddComment,
  AddComponentReplacement,
  AddFinding,
  AddTasks,
  RecordTask,
  UpdateTask,
} from '../application/tasks';
import { getWorkOrderRow } from '../application/work-order-core';
import {
  CreateWorkOrder,
  listWorkOrders,
  UpdateWorkOrder,
  WorkOrderAction,
  workOrderDetail,
} from '../application/work-orders';
import { Api, at, body, checkAction, withEtag } from './support';

/** URL spelling (kebab-case) of each lifecycle action. */
const ACTION_PATHS = Object.fromEntries(
  MaintenanceWorkOrderAction.options.map((a) => [a.replace(/_/g, '-'), a]),
) as Record<string, MaintenanceWorkOrderAction>;
const ASSIGNMENT_ACTIONS = ['accept', 'arrive'] as const;
const COST_ACTIONS = ['approve', 'reject', 'void'] as const;

@Controller('api/v1/maintenance')
@ApiTags('maintenance-work-orders')
export class WorkOrdersController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- work orders ---------------------------------------------------------------------------------
  @Get('work-orders')
  list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(MaintenanceWorkOrderListQuery))
    q: z.output<typeof MaintenanceWorkOrderListQuery>,
  ) {
    return this.api.read(principal, P.WO_READ, (tx) => listWorkOrders(tx, q, this.api.now()));
  }

  @Post('work-orders')
  create(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateWorkOrder, b, principal, request, reply, {
      location: at('work-orders'),
    });
  }

  @Get('work-orders/:id')
  detail(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.WO_READ, async (tx) =>
      withEtag(reply, await workOrderDetail(tx, id, principal, this.api.now())),
    );
  }

  @Patch('work-orders/:id')
  update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateWorkOrder, { id, changes: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Get('work-orders/:id/history')
  history(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.WO_READ, async (tx) => {
      await getWorkOrderRow(tx, id);
      return transitionHistory(tx, this.api.db.platform, [id]);
    });
  }

  // -- sub-resources (declared before the generic action route) -----------------------------------
  @Post('work-orders/:id/tasks')
  addTasks(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddTasks, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('work-orders/:id/findings')
  addFinding(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddFinding, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('work-orders/:id/comments')
  addComment(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddComment, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('work-orders/:id/component-replacements')
  addComponent(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddComponentReplacement, { id, body: b ?? {} }, principal, request, reply);
  }

  @Get('work-orders/:id/assignments')
  assignments(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.WO_READ, async (tx) => {
      await getWorkOrderRow(tx, id);
      return { items: await workOrderAssignments(tx, id) };
    });
  }

  @Get('work-orders/:id/labor')
  labor(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.WO_READ, async (tx) => {
      await getWorkOrderRow(tx, id);
      return laborSummary(tx, id);
    });
  }

  @Post('work-orders/:id/labor')
  recordLabor(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RecordLabor, { id, body: b ?? {} }, principal, request, reply);
  }

  @Get('work-orders/:id/spare-parts')
  spareParts(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.WO_READ, (tx) => sparePartsView(tx, id));
  }

  @Post('work-orders/:id/spare-parts')
  addSparePart(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddSparePart, { id, body: b ?? {} }, principal, request, reply);
  }

  @Get('work-orders/:id/costs')
  costs(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.COST_READ, (tx) => workOrderCosts(tx, id));
  }

  @Put('work-orders/:id/cost-estimates')
  setEstimates(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SetCostEstimates, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('work-orders/:id/costs')
  recordCost(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RecordCost, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('work-orders/:id/:action')
  action(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = ACTION_PATHS[checkAction(action, Object.keys(ACTION_PATHS))]!;
    return this.api.run(
      WorkOrderAction,
      { id, action: a, body: b ?? {} },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }

  // -- tasks ---------------------------------------------------------------------------------------
  @Patch('work-order-tasks/:id')
  updateTask(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateTask, { id, changes: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('work-order-tasks/:id/record')
  recordTask(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RecordTask, { id, body: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- assignments and labour ----------------------------------------------------------------------
  @Get('assignments')
  listAssignments(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(AssignmentListQuery)) q: z.output<typeof AssignmentListQuery>,
  ) {
    return this.api.read(principal, P.WO_READ, (tx) => listAssignments(tx, q, principal));
  }

  @Post('assignments/:id/:action')
  assignmentAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, ASSIGNMENT_ACTIONS);
    const command = a === 'accept' ? AcceptAssignment : ArriveAssignment;
    return this.api.run(command, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('labor/:id/void')
  voidLabor(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(VoidLabor, { id, body: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- spare parts and materials -------------------------------------------------------------------
  @Patch('spare-parts/:id')
  updateSparePart(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateSparePart, { id, changes: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('spare-parts/:id/remove')
  removeSparePart(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RemoveSparePart, { id }, principal, request, reply);
  }

  @Get('materials')
  materials(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(MaterialListQuery)) q: z.output<typeof MaterialListQuery>,
  ) {
    return this.api.read(principal, P.WO_READ, (tx) => listMaterials(tx, q));
  }

  // -- cost entries --------------------------------------------------------------------------------
  @Post('cost-entries/:id/:action')
  costDecision(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, COST_ACTIONS);
    return this.api.run(DecideCost, { id, action: a, body: body(b) }, principal, request, reply, {
      versioned: true,
    });
  }
}
