/**
 * Documents: metadata in the database, bytes in private object storage.
 *
 * A document has immutable versions. Each upload is two-step: the version is
 * registered (pending) and the client uploads to a signed URL; completing the
 * upload verifies the stored object and makes it the current version.
 *
 *   document: pending → active ⇄ archived      version: pending → uploaded
 */
import type { DocumentAction, DocumentStatus, DocumentType, FileDescriptor } from '@mom/contracts';
import {
  AggregateRoot,
  Conflict,
  StateMachine,
  ValidationFailed,
  uuid7,
  type AggregateMeta,
} from '@mom/kernel';
import { clean, type Snapshot } from './common';
import { checkDocumentFile, paths, sanitizeFileName } from './files';

export const DOCUMENT_LIFECYCLE = new StateMachine<DocumentStatus, DocumentAction | 'activate'>(
  'Document',
  [
    { action: 'activate', from: ['pending'], to: 'active' },
    { action: 'archive', from: ['pending', 'active'], to: 'archived' },
    { action: 'restore', from: ['archived'], to: 'active' },
  ],
);

const META: AggregateMeta = {
  aggregateType: 'Document',
  eventPrefix: 'mom.organization.document',
  publishesState: false,
};

export interface DocumentVersionData {
  id: string;
  tenantId: string;
  documentId: string;
  versionNo: number;
  fileName: string;
  originalFileName: string;
  storageBucket: string;
  storagePath: string;
  mimeType: string;
  sizeBytes: number;
  status: 'pending' | 'uploaded';
  uploadedBy: string;
  createdAt: Date;
  uploadedAt: Date | null;
}

export interface DocumentState {
  id: string;
  tenantId: string;
  siteId: string | null;
  title: string;
  description: string | null;
  documentType: DocumentType;
  status: DocumentStatus;
  currentVersionId: string | null;
  currentVersionNo: number;
  entityType: string | null;
  entityId: string | null;
  metadata: Record<string, unknown>;
  archivedAt: Date | null;
  archivedBy: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

const METADATA_MAX_BYTES = 16 * 1024;

export class Document extends AggregateRoot {
  readonly meta = META;
  state: DocumentState;
  /** Versions created or changed in this unit of work (the repository saves them). */
  readonly pendingVersions: DocumentVersionData[] = [];

  private constructor(state: DocumentState) {
    super(state.id, state.tenantId, state.version);
    this.state = state;
  }

  static rehydrate(state: DocumentState): Document {
    return new Document(state);
  }

  get siteId(): string | null {
    return this.state.siteId;
  }

  get status(): DocumentStatus {
    return this.state.status;
  }

  static create(input: {
    tenantId: string;
    siteId: string | null;
    title: string;
    documentType: DocumentType;
    description?: string | null;
    entityType?: string | null;
    entityId?: string | null;
    metadata: Record<string, unknown>;
    file: Required<FileDescriptor>;
    bucket: string;
    now: Date;
    actorId: string;
  }): { document: Document; version: DocumentVersionData } {
    const title = input.title.trim();
    if (!title) {
      throw new ValidationFailed('Invalid document', {
        violations: [{ field: 'title', message: 'Title is required', code: 'REQUIRED' }],
      });
    }
    if (((input.entityType ?? null) === null) !== ((input.entityId ?? null) === null)) {
      throw new ValidationFailed('entity_type and entity_id go together', {
        violations: [{ field: 'entity_id', message: 'Give both or neither', code: 'INVALID' }],
      });
    }
    checkMetadata(input.metadata);
    const doc = new Document({
      id: uuid7(),
      tenantId: input.tenantId,
      siteId: input.siteId,
      title,
      description: clean(input.description),
      documentType: input.documentType,
      status: 'pending',
      currentVersionId: null,
      currentVersionNo: 0,
      entityType: input.entityType ?? null,
      entityId: input.entityId ?? null,
      metadata: input.metadata,
      archivedAt: null,
      archivedBy: null,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    doc.markNew();
    doc.recordTransition('create', null, 'pending', input.now);
    doc.recordEvent(
      'created',
      input.now,
      {
        document_id: doc.id,
        title,
        document_type: input.documentType,
        entity_type: doc.state.entityType,
        entity_id: doc.state.entityId,
      },
      { siteId: input.siteId },
    );
    const version = doc.addVersion(input.file, input.bucket, input.now, input.actorId);
    return { document: doc, version };
  }

  /** Register a new (pending) version. The highest registered number wins. */
  addVersion(
    file: Required<FileDescriptor>,
    bucket: string,
    now: Date,
    actorId: string,
    lastVersionNo = this.state.currentVersionNo,
  ): DocumentVersionData {
    if (this.state.status === 'archived') {
      throw new Conflict('Restore the document before adding versions', {
        code: 'DOCUMENT_ARCHIVED',
      });
    }
    checkDocumentFile(file);
    const versionNo = lastVersionNo + 1;
    const fileName = sanitizeFileName(file.name);
    const version: DocumentVersionData = {
      id: uuid7(),
      tenantId: this.tenantId,
      documentId: this.id,
      versionNo,
      fileName,
      originalFileName: file.name.slice(0, 255),
      storageBucket: bucket,
      storagePath: paths.documentVersion(this.tenantId, this.id, versionNo, fileName),
      mimeType: file.mime_type,
      sizeBytes: file.size_bytes,
      status: 'pending',
      uploadedBy: actorId,
      createdAt: now,
      uploadedAt: null,
    };
    this.pendingVersions.push(version);
    return version;
  }

  /** The bytes are in storage: make the version current (and the document active). */
  completeUpload(version: DocumentVersionData, now: Date, actorId: string): void {
    if (version.status === 'uploaded') return;
    version.status = 'uploaded';
    version.uploadedAt = now;
    this.pendingVersions.push(version);
    if (version.versionNo > this.state.currentVersionNo || this.state.currentVersionId === null) {
      this.state.currentVersionId = version.id;
      this.state.currentVersionNo = version.versionNo;
    }
    this.state.updatedAt = now;
    this.state.updatedBy = actorId;
    if (this.state.status === 'pending') {
      this.state.status = DOCUMENT_LIFECYCLE.target('pending', 'activate');
      this.recordTransition('activate', 'pending', 'active', now);
    }
    this.recordEvent(
      'version_uploaded',
      now,
      {
        document_id: this.id,
        version_id: version.id,
        version_no: version.versionNo,
        mime_type: version.mimeType,
        size_bytes: version.sizeBytes,
      },
      { siteId: this.state.siteId },
    );
  }

  snapshot(): Snapshot {
    const s = this.state;
    return {
      title: s.title,
      description: s.description,
      document_type: s.documentType,
      metadata: s.metadata,
    };
  }

  update(
    changes: {
      title?: string;
      description?: string | null;
      document_type?: DocumentType;
      metadata?: Record<string, unknown>;
    },
    now: Date,
    actorId: string,
  ): boolean {
    const before = JSON.stringify(this.snapshot());
    if (changes.title !== undefined) {
      const title = changes.title.trim();
      if (!title) {
        throw new ValidationFailed('Invalid document', {
          violations: [{ field: 'title', message: 'Title is required', code: 'REQUIRED' }],
        });
      }
      this.state.title = title;
    }
    if (changes.description !== undefined) this.state.description = clean(changes.description);
    if (changes.document_type !== undefined) this.state.documentType = changes.document_type;
    if (changes.metadata !== undefined) {
      checkMetadata(changes.metadata);
      this.state.metadata = changes.metadata;
    }
    if (JSON.stringify(this.snapshot()) === before) return false;
    this.state.updatedAt = now;
    this.state.updatedBy = actorId;
    this.recordEvent(
      'updated',
      now,
      { document_id: this.id, title: this.state.title },
      {
        siteId: this.state.siteId,
      },
    );
    return true;
  }

  apply(action: DocumentAction, now: Date, reason: string | null, actorId: string): void {
    const previous = this.state.status;
    this.state.status = DOCUMENT_LIFECYCLE.target(previous, action);
    this.state.updatedAt = now;
    this.state.updatedBy = actorId;
    if (action === 'archive') {
      this.state.archivedAt = now;
      this.state.archivedBy = actorId;
    } else {
      this.state.archivedAt = null;
      this.state.archivedBy = null;
    }
    this.recordTransition(action, previous, this.state.status, now, reason);
    this.recordEvent(
      action === 'archive' ? 'archived' : 'restored',
      now,
      { document_id: this.id, reason },
      { siteId: this.state.siteId },
    );
  }

  get allowedActions(): DocumentAction[] {
    return DOCUMENT_LIFECYCLE.allowedActions(this.state.status).filter(
      (a): a is DocumentAction => a !== 'activate',
    );
  }
}

function checkMetadata(metadata: Record<string, unknown>): void {
  if (JSON.stringify(metadata).length > METADATA_MAX_BYTES) {
    throw new ValidationFailed('Metadata is too large (16 KB max)', {
      violations: [{ field: 'metadata', message: 'At most 16 KB', code: 'TOO_LARGE' }],
    });
  }
}
