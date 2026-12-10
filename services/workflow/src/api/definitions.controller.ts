/** Workflow definitions, versions, templates, validation and simulation (plan §7). */
import {
  Body,
  Controller,
  Delete,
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
import type { z } from 'zod';
import { WfDefinitionListQuery, WfGraphBody, WfSimulateBody } from '@mom/contracts';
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
import { notFound, PERMISSIONS as P } from '../application/common';
import {
  CreateDefinition,
  CreateDraft,
  CreateFromTemplate,
  DefinitionAction,
  definitionDetail,
  DiscardDraft,
  listDefinitions,
  PublishDraft,
  SaveDraft,
  simulate,
  templates,
  UpdateDefinition,
  validateBody,
  versionDetail,
} from '../application/definitions';
import {
  DeleteRoleMapping,
  PutRoleMapping,
  roleMappingOverview,
} from '../application/role-mappings';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;
const READERS = [P.DEFINITION_READ, P.DEFINITION_MANAGE, P.REQUEST_CREATE] as const;

@Controller(BASE)
@ApiTags('workflow-definitions')
export class DefinitionsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- role mapping (J §13.3) ---------------------------------------------------------------------
  @Get('role-mappings')
  roleMappings(@CurrentPrincipal() p: Principal) {
    return this.api.readAny(p, [P.DEFINITION_READ, P.DEFINITION_MANAGE], (tx) =>
      roleMappingOverview(tx),
    );
  }

  @Put('role-mappings')
  putRoleMapping(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(PutRoleMapping, b, p, rq, rp);
  }

  @Delete('role-mappings/:role')
  deleteRoleMapping(
    @CurrentPrincipal() p: Principal,
    @Param('role') role: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(DeleteRoleMapping, { role_code: role }, p, rq, rp);
  }

  @Get('templates')
  templates(@CurrentPrincipal() p: Principal) {
    return this.api.readAny(p, READERS, async () => ({ items: templates() }));
  }

  @Get('definitions')
  list(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(WfDefinitionListQuery)) q: z.output<typeof WfDefinitionListQuery>,
  ) {
    return this.api.readAny(p, READERS, (tx) => listDefinitions(tx, q));
  }

  @Post('definitions')
  create(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateDefinition, b, p, rq, rp, { location: at('definitions') });
  }

  @Post('definitions/from-template')
  fromTemplate(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateFromTemplate, b, p, rq, rp, { location: at('definitions') });
  }

  @Post('definitions/validate')
  @HttpCode(200)
  validate(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodPipe(WfGraphBody)) b: z.output<typeof WfGraphBody>,
  ) {
    return this.api.readAny(p, READERS, async (tx) => ({ issues: await validateBody(tx, b) }));
  }

  @Get('definitions/:id')
  detail(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.readAny(p, READERS, async (tx) => withEtag(rp, await definitionDetail(tx, id)));
  }

  @Patch('definitions/:id')
  update(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateDefinition, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Get('definitions/:id/draft')
  draft(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.readAny(p, READERS, async (tx) => {
      const d = await definitionDetail(tx, id);
      if (!d.draft_version_id) throw notFound('DRAFT_NOT_FOUND', 'The definition has no draft');
      return withEtag(rp, await versionDetail(tx, d.draft_version_id));
    });
  }

  @Post('definitions/:id/draft')
  createDraft(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateDraft, { id }, p, rq, rp);
  }

  @Put('definitions/:id/draft')
  saveDraft(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(SaveDraft, { ...body(b), id }, p, rq, rp);
  }

  @Delete('definitions/:id/draft')
  discardDraft(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(DiscardDraft, { id }, p, rq, rp);
  }

  @Post('definitions/:id/publish')
  @HttpCode(200)
  publish(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(PublishDraft, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('definitions/:id/:action')
  @HttpCode(200)
  action(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, ['activate', 'deactivate'] as const);
    return this.api.run(DefinitionAction, { id, action: a }, p, rq, rp, { versioned: true });
  }

  @Get('versions/:id')
  version(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.readAny(p, READERS, async (tx) => withEtag(rp, await versionDetail(tx, id)));
  }

  @Post('versions/:id/simulate')
  @HttpCode(200)
  simulate(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(WfSimulateBody)) b: z.output<typeof WfSimulateBody>,
  ) {
    return this.api.readAny(p, [P.DEFINITION_READ, P.DEFINITION_MANAGE], async (tx) => {
      const v = await versionDetail(tx, id);
      const d = await definitionDetail(tx, v.definition_id);
      return simulate(tx, id, b, { category: d.category });
    });
  }
}
