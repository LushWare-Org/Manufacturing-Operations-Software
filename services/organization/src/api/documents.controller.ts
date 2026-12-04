/**
 * Documents. Upload: POST /documents (or /documents/{id}/versions) → PUT the file
 * to `upload.url` → POST /documents/{id}/versions/{versionId}/complete.
 * Download: GET /documents/{id}/download returns a 60-second signed URL after
 * checking the caller may read documents of that plant.
 */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateDocumentBody,
  DOCUMENT_ACTIONS,
  Document as DocumentResource,
  DocumentListQuery,
  DocumentPage,
  DocumentUpload,
  NewDocumentVersionBody,
  SignedUrl,
  StatusActionBody,
  UpdateDocumentBody,
} from '@mom/contracts';
import { Conflict, NotFound, type JsonObject } from '@mom/kernel';
import {
  ApiCommand,
  ApiResult,
  BUS,
  CurrentPrincipal,
  DB,
  UuidPipe,
  ZodPipe,
  decodeCursor,
  requirePermission,
  runCommand,
  toPage,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import { ChangeDocumentStatus, UpdateDocument } from '../application/documents';
import { COMMANDS, type BuiltCommands } from '../application/index';
import { documentView } from '../application/views';
import { DocumentRepository, toDocument } from '../infrastructure/documents.repository';
import { ServiceUnavailable } from '../infrastructure/storage';
import { DOWNLOAD_TTL_SECONDS, InjectFiles, uploadTicket, type FilesConfig } from './files';

const READ = 'organization.document.read';

@Controller('api/v1/documents')
@ApiTags('documents')
export class DocumentsController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
    @Inject(COMMANDS) private readonly commands: BuiltCommands,
    @InjectFiles() private readonly files: FilesConfig,
  ) {}

  private requireStorage(): void {
    if (!this.files.storage.configured) {
      throw new ServiceUnavailable('File storage is not configured', {
        code: 'STORAGE_NOT_CONFIGURED',
      });
    }
  }

  /** Attach a fresh signed upload URL for the pending version (never stored). */
  private async withTicket(principal: Principal, data: JsonObject) {
    const document = data.document as { id: string };
    const versionId = String(data.version_id);
    const version = await this.db.principalTx(principal, (tx) =>
      new DocumentRepository(tx, principal.tenantId).version(document.id, versionId),
    );
    if (version.status !== 'pending') {
      throw new Conflict('This version was already uploaded', { code: 'UPLOAD_COMPLETE' });
    }
    return {
      ...data,
      upload: await uploadTicket(this.files.storage, version.storageBucket, version.storagePath),
    };
  }

  @Get()
  @ApiResult(DocumentPage)
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(DocumentListQuery)) query: z.output<typeof DocumentListQuery>,
  ) {
    requirePermission(principal, READ, { anySite: true });
    const sites = principal.sitesWith(READ);
    return this.db.principalTx(principal, async (tx) => {
      const repo = new DocumentRepository(tx, principal.tenantId);
      const rows = await repo.list({
        siteId: query.site_id,
        sites,
        documentType: query.document_type,
        status: query.status,
        entityType: query.entity_type,
        entityId: query.entity_id,
        q: query.q,
        before: decodeCursor(query.cursor),
        limit: query.limit,
      });
      const versions = await repo.versions(rows.map((r) => r.id));
      return toPage(rows, query.limit, (row) => {
        const doc = toDocument(row);
        const current = (versions.get(row.id) ?? []).filter((v) => v.id === row.currentVersionId);
        const view = documentView(doc, current);
        delete view.versions;
        return view;
      });
    });
  }

  @Get(':id')
  @ApiResult(DocumentResource)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    requirePermission(principal, READ, { anySite: true });
    const view = await this.db.principalTx(principal, async (tx) => {
      const repo = new DocumentRepository(tx, principal.tenantId);
      const doc = await repo.get(id);
      requirePermission(principal, READ, { siteId: doc.siteId });
      return documentView(doc, (await repo.versions([id])).get(id) ?? []);
    });
    reply.header('etag', `"${view.version}"`);
    return view;
  }

  @Post()
  @ApiCommand({ body: CreateDocumentBody, response: DocumentUpload, status: 201 })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    this.requireStorage();
    const data = await runCommand(
      this.bus,
      this.commands.CreateDocument,
      body,
      principal,
      request,
      reply,
      {
        location: (d) => `/api/v1/documents/${String((d.document as { id: string }).id)}`,
      },
    );
    return this.withTicket(principal, data);
  }

  @Post(':id/versions')
  @ApiCommand({ body: NewDocumentVersionBody, response: DocumentUpload, status: 201 })
  async addVersion(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    this.requireStorage();
    const data = await runCommand(
      this.bus,
      this.commands.AddDocumentVersion,
      { document_id: id, body: body ?? {} },
      principal,
      request,
      reply,
    );
    return this.withTicket(principal, data);
  }

  @Post(':id/versions/:versionId/complete')
  @ApiCommand({ response: DocumentResource })
  async complete(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('versionId', new UuidPipe()) versionId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    this.requireStorage();
    return runCommand(
      this.bus,
      this.commands.CompleteDocumentUpload,
      { document_id: id, version_id: versionId },
      principal,
      request,
      reply,
    );
  }

  /** Short-lived signed download URL for the current (or a given) version. */
  @Get(':id/download')
  @ApiResult(SignedUrl)
  async download(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(z.object({ version_id: z.uuid().optional() })))
    query: { version_id?: string },
  ) {
    this.requireStorage();
    requirePermission(principal, READ, { anySite: true });
    const version = await this.db.principalTx(principal, async (tx) => {
      const repo = new DocumentRepository(tx, principal.tenantId);
      const doc = await repo.get(id);
      requirePermission(principal, READ, { siteId: doc.siteId });
      const versionId = query.version_id ?? doc.state.currentVersionId;
      if (!versionId)
        throw new NotFound('The document has no uploaded file yet', { code: 'NO_FILE' });
      return repo.version(id, versionId);
    });
    if (version.status !== 'uploaded') {
      throw new NotFound('This version has not been uploaded', { code: 'NO_FILE' });
    }
    const { url, expiresAt } = await this.files.storage.createDownloadUrl(
      version.storageBucket,
      version.storagePath,
      { expiresInSeconds: DOWNLOAD_TTL_SECONDS, downloadName: version.originalFileName },
    );
    return { url, expires_at: expiresAt.toISOString() };
  }

  @Patch(':id')
  @ApiCommand({ body: UpdateDocumentBody, response: DocumentResource })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      UpdateDocument,
      { document_id: id, changes: body ?? {} },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  /** POST /documents/{id}/archive | /restore (If-Match required). */
  @Post(':id/:action')
  @ApiCommand({ body: StatusActionBody, response: DocumentResource })
  async changeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!(DOCUMENT_ACTIONS as readonly string[]).includes(action)) {
      throw new NotFound(`Unknown action '${action}'`, { code: 'ACTION_NOT_FOUND' });
    }
    return runCommand(
      this.bus,
      ChangeDocumentStatus,
      { document_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}
