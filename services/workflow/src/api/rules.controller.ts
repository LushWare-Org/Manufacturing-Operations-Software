/** Authority limits, separation-of-duties rules, delegations and production change requests (plan §7). */
import {
  Body,
  Controller,
  Get,
  HttpCode,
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
import { WF_CHANGE_ACTIONS, WfChangeListQuery } from '@mom/contracts';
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
  changeDetail,
  ChangeActionCommand,
  CreateChange,
  listChanges,
  UpdateChange,
} from '../application/changes';
import {
  CreateAuthorityLimit,
  CreateDelegation,
  listAuthorityLimits,
  listDelegations,
  listSodRules,
  PutSodRules,
  RevokeDelegation,
  UpdateAuthorityLimit,
} from '../application/rules';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;
const DelegationQuery = z.object({ scope: z.enum(['mine', 'all']).default('mine') });

@Controller(BASE)
@ApiTags('workflow-rules-changes')
export class RulesController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- authority limits --------------------------------------------------------------------------
  @Get('authority-limits')
  limits(@CurrentPrincipal() p: Principal) {
    return this.api.readAny(p, [P.RULE_READ, P.RULE_MANAGE], async (tx) => ({
      items: await listAuthorityLimits(tx),
    }));
  }

  @Post('authority-limits')
  createLimit(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateAuthorityLimit, b, p, rq, rp, { location: at('authority-limits') });
  }

  @Patch('authority-limits/:id')
  updateLimit(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateAuthorityLimit, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  // -- separation of duties ----------------------------------------------------------------------
  @Get('sod-rules')
  sod(@CurrentPrincipal() p: Principal) {
    return this.api.readAny(p, [P.RULE_READ, P.RULE_MANAGE], async (tx) => ({
      items: await listSodRules(tx),
    }));
  }

  @Put('sod-rules')
  putSod(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(PutSodRules, b, p, rq, rp);
  }

  // -- delegations -------------------------------------------------------------------------------
  @Get('delegations')
  delegations(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(DelegationQuery)) q: z.output<typeof DelegationQuery>,
  ) {
    if (q.scope === 'all') {
      return this.api.readAny(p, [P.DELEGATION_ADMIN, P.RULE_READ], async (tx) => ({
        items: await listDelegations(tx, p, 'all', this.api.now()),
      }));
    }
    return this.api.readMine(p, async (tx) => ({
      items: await listDelegations(tx, p, 'mine', this.api.now()),
    }));
  }

  @Post('delegations')
  delegate(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateDelegation, b, p, rq, rp, { location: at('delegations') });
  }

  @Post('delegations/:id/revoke')
  @HttpCode(200)
  revoke(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RevokeDelegation, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  // -- production change requests ----------------------------------------------------------------
  @Get('change-requests')
  changes(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(WfChangeListQuery)) q: z.output<typeof WfChangeListQuery>,
  ) {
    return this.api.read(p, P.CHANGE_READ, (tx) => listChanges(tx, q));
  }

  @Post('change-requests')
  createChange(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateChange, b, p, rq, rp, { location: at('change-requests') });
  }

  @Get('change-requests/:id')
  change(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(p, P.CHANGE_READ, async (tx) => withEtag(rp, await changeDetail(tx, id)));
  }

  @Patch('change-requests/:id')
  updateChange(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateChange, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('change-requests/:id/:action')
  @HttpCode(200)
  changeAction(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, WF_CHANGE_ACTIONS);
    return this.api.run(ChangeActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }
}
