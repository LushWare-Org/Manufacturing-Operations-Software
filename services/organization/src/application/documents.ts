/**
 * Documents. Two-step upload: register (metadata + pending version, returns the
 * server-built storage path) → the client PUTs the bytes to a signed URL →
 * complete (the service checks the object exists with the declared size).
 * The storage path never authorizes anything: every download goes through the
 * API, which checks the document permission for the document's plant.
 */
import { z } from 'zod';
import {
  CreateDocumentBody,
  DOCUMENT_ACTIONS,
  NewDocumentVersionBody,
  UpdateDocumentBody,
} from '@mom/contracts';
import { NotFound, ValidationFailed } from '@mom/kernel';
import { defineCommand, diffSnapshots } from '@mom/service-kit';
import { Document } from '../domain/document';
import { DocumentRepository } from '../infrastructure/documents.repository';
import { SiteRepository } from '../infrastructure/repositories';
import type { CommandDeps } from './organizations';
import { authorize, documentView } from './views';

export function documentCommands(deps: CommandDeps) {
  const CreateDocument = defineCommand({
    type: 'organization.CreateDocument.v1',
    permission: null,
    schema: CreateDocumentBody,
    successStatus: 201,
    async handle(cmd, ctx) {
      const siteId = cmd.site_id ?? null;
      authorize(ctx, 'organization.document.upload', siteId);
      if (siteId && !(await new SiteRepository(ctx.tx).exists(siteId))) {
        throw new NotFound('Plant not found', { code: 'SITE_NOT_FOUND' });
      }
      const { document, version } = Document.create({
        tenantId: ctx.tenantId,
        siteId,
        title: cmd.title,
        documentType: cmd.document_type,
        description: cmd.description,
        entityType: cmd.entity_type,
        entityId: cmd.entity_id,
        metadata: cmd.metadata,
        file: cmd.file,
        bucket: deps.buckets.documents,
        now: ctx.now,
        actorId: ctx.principal.id,
      });
      await new DocumentRepository(ctx.tx, ctx.tenantId).save(document);
      ctx.track(document);
      return { document: documentView(document, [version]), version_id: version.id };
    },
  });

  const AddDocumentVersion = defineCommand({
    type: 'organization.AddDocumentVersion.v1',
    permission: null,
    schema: z.object({ document_id: z.uuid(), body: NewDocumentVersionBody }),
    successStatus: 201,
    async handle(cmd, ctx) {
      const repo = new DocumentRepository(ctx.tx, ctx.tenantId);
      const document = await repo.get(cmd.document_id, { forUpdate: true });
      authorize(ctx, 'organization.document.upload', document.siteId);
      const version = document.addVersion(
        cmd.body.file,
        deps.buckets.documents,
        ctx.now,
        ctx.principal.id,
        await repo.lastVersionNo(document.id),
      );
      await repo.save(document);
      ctx.track(document);
      ctx.audit({
        resourceType: 'Document',
        resourceId: document.id,
        changes: { version_no: { from: version.versionNo - 1, to: version.versionNo } },
      });
      const versions = (await repo.versions([document.id])).get(document.id) ?? [];
      return { document: documentView(document, versions), version_id: version.id };
    },
  });

  const CompleteDocumentUpload = defineCommand({
    type: 'organization.CompleteDocumentUpload.v1',
    permission: null,
    schema: z.strictObject({ document_id: z.uuid(), version_id: z.uuid() }),
    async handle(cmd, ctx) {
      const repo = new DocumentRepository(ctx.tx, ctx.tenantId);
      const document = await repo.get(cmd.document_id, { forUpdate: true });
      authorize(ctx, 'organization.document.upload', document.siteId);
      const version = await repo.version(document.id, cmd.version_id);
      if (version.status === 'pending') {
        const stored = await deps.storage.stat(version.storageBucket, version.storagePath);
        if (!stored) {
          throw new ValidationFailed('The file has not been uploaded yet', {
            code: 'UPLOAD_NOT_FOUND',
          });
        }
        if (stored.size !== version.sizeBytes) {
          throw new ValidationFailed('The uploaded file does not match the declared size', {
            code: 'UPLOAD_SIZE_MISMATCH',
            details: { declared: version.sizeBytes, stored: stored.size },
          });
        }
        document.completeUpload(version, ctx.now, ctx.principal.id);
        await repo.save(document);
        ctx.track(document);
      }
      const versions = (await repo.versions([document.id])).get(document.id) ?? [];
      return documentView(document, versions);
    },
  });

  return { CreateDocument, AddDocumentVersion, CompleteDocumentUpload };
}

export const UpdateDocument = defineCommand({
  type: 'organization.UpdateDocument.v1',
  permission: null,
  schema: z.object({ document_id: z.uuid(), changes: UpdateDocumentBody }),
  async handle(cmd, ctx) {
    const repo = new DocumentRepository(ctx.tx, ctx.tenantId);
    const document = await repo.get(cmd.document_id, { forUpdate: true });
    authorize(ctx, 'organization.document.upload', document.siteId);
    ctx.requireVersion(document);
    const before = document.snapshot();
    if (document.update(cmd.changes, ctx.now, ctx.principal.id)) {
      await repo.save(document);
      ctx.track(document);
    }
    ctx.audit({
      resourceType: 'Document',
      resourceId: document.id,
      changes: diffSnapshots(before, document.snapshot()),
    });
    const versions = (await repo.versions([document.id])).get(document.id) ?? [];
    return documentView(document, versions);
  },
});

export const ChangeDocumentStatus = defineCommand({
  type: 'organization.ChangeDocumentStatus.v1',
  permission: null,
  schema: z.strictObject({
    document_id: z.uuid(),
    action: z.enum(DOCUMENT_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const repo = new DocumentRepository(ctx.tx, ctx.tenantId);
    const document = await repo.get(cmd.document_id, { forUpdate: true });
    authorize(ctx, 'organization.document.archive', document.siteId);
    ctx.requireVersion(document);
    const before = document.status;
    document.apply(cmd.action, ctx.now, cmd.reason ?? ctx.meta.reason, ctx.principal.id);
    await repo.save(document);
    ctx.track(document);
    ctx.audit({
      resourceType: 'Document',
      resourceId: document.id,
      changes: { status: { from: before, to: document.status } },
    });
    return documentView(document);
  },
});

export const DOCUMENT_COMMANDS = [UpdateDocument, ChangeDocumentStatus];
