/**
 * Employees, plant memberships, identifiers, history, skills, certifications, qualification
 * and workforce requirements (plan §5.1).
 */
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
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CERTIFICATION_ACTIONS,
  CertificationListQuery,
  EMPLOYEE_ACTIONS,
  EmployeeListQuery,
  QualificationCheckBody,
  RequirementListQuery,
  SkillMatrixQuery,
  StatusActionBody,
} from '@mom/contracts';
import type { Clock } from '@mom/kernel';
import {
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  UuidPipe,
  ZodPipe,
  transitionHistory,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import { PERMISSIONS as P, getEmployee, getSite, todayIn } from '../application/common';
import {
  AddEmployeeIdentifier,
  AddEmployeeSite,
  ChangeEmployeeLifecycle,
  EndEmployeeSite,
  LinkEmployeeUser,
  RegisterEmployee,
  RevokeEmployeeIdentifier,
  SetPrimarySite,
  UpdateEmployee,
  UpdateEmployeePrivate,
  employeeView,
  identifierView,
  privateView,
} from '../application/employees';
import {
  CertificationActionCommand,
  ChangeRequirementStatus,
  CreateRequirement,
  RecordCertification,
  RecordSkillAssessment,
  RevokeSkill,
  UpdateRequirement,
  assessments,
  certificationRows,
  certificationViews,
  employeeSkills,
  listRequirements,
  requirementView,
} from '../application/qualifications';
import {
  employmentHistory,
  listEmployees,
  qualificationCheck,
  qualificationStatus,
  skillMatrix,
} from '../application/queries';
import { rows, where } from '../infrastructure/sql';
import { Api, checkAction, etag } from './support';

const body = (b: unknown) => (b && typeof b === 'object' ? (b as Record<string, unknown>) : {});

@Controller('api/v1/workforce')
@ApiTags('workforce-employees')
export class EmployeesController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- employees -----------------------------------------------------------------------------------
  @Get('employees')
  list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(EmployeeListQuery)) q: z.output<typeof EmployeeListQuery>,
  ) {
    return this.api.read(principal, P.EMPLOYEE_READ, (tx) => listEmployees(tx, q));
  }

  @Post('employees')
  create(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RegisterEmployee, b, principal, request, reply, {
      location: (d) => `/api/v1/workforce/employees/${String(d.id)}`,
    });
  }

  @Get('employees/:id')
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const e = await this.api.read(principal, P.EMPLOYEE_READ, (tx) => employeeView(tx, id));
    etag(reply, e.version);
    return e;
  }

  @Patch('employees/:id')
  update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateEmployee, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Get('employees/:id/private')
  getPrivate(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.EMPLOYEE_READ_PRIVATE, async (tx) => {
      await getEmployee(tx, id);
      return privateView(tx, id);
    });
  }

  @Put('employees/:id/private')
  updatePrivate(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateEmployeePrivate, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('employees/:id/sites')
  addSite(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddEmployeeSite, { ...body(b), id }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('employees/:id/sites/:siteId/end')
  endSite(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('siteId', new UuidPipe()) siteId: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      EndEmployeeSite,
      { ...body(b), id, site_id: siteId },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('employees/:id/primary-site')
  primarySite(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SetPrimarySite, { ...body(b), id }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('employees/:id/user-link')
  linkUser(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      LinkEmployeeUser,
      { user_id: body(b).user_id, id },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('employees/:id/user-link/remove')
  unlinkUser(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(LinkEmployeeUser, { id, user_id: null }, principal, request, reply, {
      versioned: true,
    });
  }

  @Get('employees/:id/identifiers')
  identifiers(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.EMPLOYEE_READ_PRIVATE, async (tx) => {
      await getEmployee(tx, id);
      const list = await rows<Record<string, unknown>>(
        tx,
        sql`SELECT * FROM workforce.employee_identifier WHERE employee_id = ${id} ORDER BY status, created_at DESC`,
      );
      return list.map(identifierView);
    });
  }

  @Post('employees/:id/identifiers')
  addIdentifier(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddEmployeeIdentifier, { ...body(b), id }, principal, request, reply);
  }

  @Post('identifiers/:iid/revoke')
  revokeIdentifier(
    @CurrentPrincipal() principal: Principal,
    @Param('iid', new UuidPipe()) iid: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      RevokeEmployeeIdentifier,
      { identifier_id: iid },
      principal,
      request,
      reply,
    );
  }

  @Get('employees/:id/employment-history')
  history(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.EMPLOYMENT_HISTORY_READ, async (tx) => {
      await getEmployee(tx, id);
      return employmentHistory(tx, id);
    });
  }

  @Get('employees/:id/history')
  transitions(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.EMPLOYMENT_HISTORY_READ, async (tx) => {
      await getEmployee(tx, id);
      return transitionHistory(tx, this.api.db.platform, [id]);
    });
  }

  @Post('employees/:id/:action')
  lifecycle(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, EMPLOYEE_ACTIONS);
    return this.api.run(
      ChangeEmployeeLifecycle,
      { ...body(b), id, action },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // -- skills --------------------------------------------------------------------------------------
  @Get('employees/:id/skills')
  skills(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.SKILL_READ, async (tx) => {
      const e = await getEmployee(tx, id);
      const site = await getSite(tx, e.primary_site_id);
      return employeeSkills(tx, id, todayIn(site?.time_zone ?? 'UTC', this.api.now()));
    });
  }

  @Get('employees/:id/skill-assessments')
  assessments(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(z.object({ skill_id: z.uuid().optional() }))) q: { skill_id?: string },
  ) {
    return this.api.read(principal, P.SKILL_READ, async (tx) => {
      await getEmployee(tx, id);
      return assessments(tx, id, q.skill_id);
    });
  }

  @Post('employees/:id/skill-assessments')
  assess(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      RecordSkillAssessment,
      { ...body(b), employee_id: id },
      principal,
      request,
      reply,
    );
  }

  @Post('employees/:id/skills/:skillId/revoke')
  revokeSkill(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('skillId', new UuidPipe()) skillId: string,
    @Body(new ZodPipe(StatusActionBody)) b: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      RevokeSkill,
      { employee_id: id, skill_id: skillId, reason: b.reason },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }

  @Get('skill-matrix')
  matrix(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(SkillMatrixQuery)) q: z.output<typeof SkillMatrixQuery>,
  ) {
    return this.api.read(principal, P.SKILL_READ, (tx) => skillMatrix(tx, q, this.api.now()));
  }

  // -- certifications ------------------------------------------------------------------------------
  @Get('employees/:id/certifications')
  certifications(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(z.object({ include_history: z.enum(['true', 'false']).optional() })))
    q: { include_history?: string },
  ) {
    return this.api.read(principal, P.CERTIFICATION_READ, async (tx) => {
      await getEmployee(tx, id);
      const condition =
        q.include_history === 'true'
          ? sql`c.employee_id = ${id}`
          : sql`c.employee_id = ${id} AND c.status = 'active'`;
      return certificationViews(tx, await certificationRows(tx, condition), this.api.now());
    });
  }

  @Post('employees/:id/certifications')
  recordCertification(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      RecordCertification,
      { ...body(b), employee_id: id },
      principal,
      request,
      reply,
    );
  }

  /** Certification register across employees; `validity` filters (csv), e.g. expiring,expired. */
  @Get('certifications')
  listCertifications(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(CertificationListQuery)) q: z.output<typeof CertificationListQuery>,
  ) {
    return this.api.read(principal, P.CERTIFICATION_READ, async (tx) => {
      const list = await certificationRows(
        tx,
        where([
          q.include_history ? null : sql`c.status = 'active'`,
          q.site_id
            ? sql`c.employee_id IN (SELECT employee_id FROM workforce.employee_site WHERE site_id = ${q.site_id} AND status = 'active')`
            : null,
          q.certification_type_id
            ? sql`c.certification_type_id = ${q.certification_type_id}`
            : null,
          q.within_days !== undefined
            ? sql`c.expires_on IS NOT NULL AND c.expires_on <= current_date + ${q.within_days}::int`
            : null,
        ]),
      );
      const views = await certificationViews(tx, list, this.api.now());
      const wanted = q.validity ? q.validity.split(',').map((v) => v.trim()) : null;
      return wanted ? views.filter((v) => wanted.includes(v.validity)) : views;
    });
  }

  @Get('certifications/expiring')
  expiring(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(CertificationListQuery)) q: z.output<typeof CertificationListQuery>,
  ) {
    return this.api.read(principal, P.CERTIFICATION_READ, async (tx) => {
      const days = q.within_days ?? 30;
      const list = await certificationRows(
        tx,
        where([
          sql`c.status = 'active' AND c.expires_on IS NOT NULL AND c.expires_on <= current_date + ${days}::int`,
          sql`NOT EXISTS (SELECT 1 FROM workforce.employee_certification n WHERE n.renews_certification_id = c.id)`,
          q.site_id
            ? sql`c.employee_id IN (SELECT employee_id FROM workforce.employee_site WHERE site_id = ${q.site_id} AND status = 'active')`
            : null,
          q.certification_type_id
            ? sql`c.certification_type_id = ${q.certification_type_id}`
            : null,
        ]),
      );
      return (await certificationViews(tx, list, this.api.now())).sort((a, b) =>
        (a.expires_on ?? '').localeCompare(b.expires_on ?? ''),
      );
    });
  }

  @Post('certifications/:cid/:action')
  certificationAction(
    @CurrentPrincipal() principal: Principal,
    @Param('cid', new UuidPipe()) cid: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, CERTIFICATION_ACTIONS);
    const payload = body(b);
    const renewal = action === 'renew' ? payload : null;
    return this.api.run(
      CertificationActionCommand,
      {
        id: cid,
        action,
        note: renewal ? null : payload.note,
        document_id: renewal ? null : payload.document_id,
        renewal,
      },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // -- qualification -------------------------------------------------------------------------------
  @Get('employees/:id/qualification-status')
  qualificationStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.api.read(principal, P.SKILL_READ, (tx) =>
      qualificationStatus(tx, id, this.api.now()),
    );
  }

  @Post('qualification-check')
  @HttpCode(200)
  check(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(QualificationCheckBody)) b: z.output<typeof QualificationCheckBody>,
  ) {
    return this.api.read(principal, P.SKILL_READ, (tx) =>
      qualificationCheck(tx, b, this.api.now()),
    );
  }

  /** Find qualified (and, unless disabled, available) employees for a target. */
  @Post('qualified-employees')
  @HttpCode(200)
  qualified(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(QualificationCheckBody)) b: z.output<typeof QualificationCheckBody>,
  ) {
    return this.api.read(principal, P.SKILL_READ, (tx) =>
      qualificationCheck(
        tx,
        { ...b, only_qualified: true, only_available: b.only_available ?? true },
        this.api.now(),
      ),
    );
  }

  // -- requirements --------------------------------------------------------------------------------
  @Get('requirements')
  requirements(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(RequirementListQuery)) q: z.output<typeof RequirementListQuery>,
  ) {
    return this.api.read(principal, P.SKILL_READ, async (tx) =>
      (
        await listRequirements(
          tx,
          where([
            q.site_id ? sql`(r.site_id = ${q.site_id} OR r.site_id IS NULL)` : null,
            q.target_type ? sql`r.target_type = ${q.target_type}` : null,
            q.target_id ? sql`r.target_id = ${q.target_id}` : null,
            q.status ? sql`r.status = ${q.status}` : null,
          ]),
        )
      ).map(requirementView),
    );
  }

  @Post('requirements')
  createRequirement(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateRequirement, b, principal, request, reply);
  }

  @Patch('requirements/:id')
  updateRequirement(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateRequirement, { id, changes: b }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('requirements/:id/:action')
  requirementStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) b: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, ['activate', 'deactivate'] as const);
    return this.api.run(
      ChangeRequirementStatus,
      { id, action, reason: b.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}
