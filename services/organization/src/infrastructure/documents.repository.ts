/** Document metadata and versions (RLS: document permissions per plant). */
import { and, asc, desc, eq, ilike, inArray, lt, or, type SQL } from 'drizzle-orm';
import type { DocumentStatus, DocumentType } from '@mom/contracts';
import { NotFound, VersionConflict } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { Document, type DocumentVersionData } from '../domain/document';
import { documentTable, documentVersionTable } from './tables';

type DocumentRow = typeof documentTable.$inferSelect;
type VersionRow = typeof documentVersionTable.$inferSelect;

export function toDocument(r: DocumentRow): Document {
  return Document.rehydrate({ ...r, documentType: r.documentType as DocumentType });
}

function toVersion(r: VersionRow): DocumentVersionData {
  return { ...r, status: r.status as DocumentVersionData['status'] };
}

export interface DocumentFilters {
  siteId?: string;
  /** null = every plant and organization-wide; a set = only these plants. */
  sites?: ReadonlySet<string> | null;
  documentType?: DocumentType;
  status?: DocumentStatus;
  entityType?: string;
  entityId?: string;
  q?: string;
  before?: string | null;
  limit: number;
}

export class DocumentRepository {
  constructor(
    private readonly db: Queryable,
    private readonly tenantId: string,
  ) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Document> {
    const query = this.db
      .select()
      .from(documentTable)
      .where(and(eq(documentTable.tenantId, this.tenantId), eq(documentTable.id, id)))
      .limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound('Document not found', { code: 'DOCUMENT_NOT_FOUND' });
    return toDocument(row);
  }

  async list(f: DocumentFilters): Promise<DocumentRow[]> {
    const where: SQL[] = [eq(documentTable.tenantId, this.tenantId)];
    if (f.siteId) where.push(eq(documentTable.siteId, f.siteId));
    if (f.sites) {
      if (f.sites.size === 0) return [];
      where.push(inArray(documentTable.siteId, [...f.sites]));
    }
    if (f.documentType) where.push(eq(documentTable.documentType, f.documentType));
    if (f.status) where.push(eq(documentTable.status, f.status));
    else where.push(or(eq(documentTable.status, 'active'), eq(documentTable.status, 'pending'))!);
    if (f.entityType) where.push(eq(documentTable.entityType, f.entityType));
    if (f.entityId) where.push(eq(documentTable.entityId, f.entityId));
    if (f.q?.trim()) {
      const like = `%${f.q.trim().replace(/[%_\\]/g, '\\$&')}%`;
      where.push(or(ilike(documentTable.title, like), ilike(documentTable.description, like))!);
    }
    if (f.before) where.push(lt(documentTable.id, f.before));
    return this.db
      .select()
      .from(documentTable)
      .where(and(...where))
      .orderBy(desc(documentTable.id))
      .limit(f.limit + 1);
  }

  async versions(documentIds: string[]): Promise<Map<string, DocumentVersionData[]>> {
    const map = new Map<string, DocumentVersionData[]>();
    if (documentIds.length === 0) return map;
    const rows = await this.db
      .select()
      .from(documentVersionTable)
      .where(
        and(
          eq(documentVersionTable.tenantId, this.tenantId),
          inArray(documentVersionTable.documentId, documentIds),
        ),
      )
      .orderBy(asc(documentVersionTable.versionNo));
    for (const r of rows) map.set(r.documentId, [...(map.get(r.documentId) ?? []), toVersion(r)]);
    return map;
  }

  async version(documentId: string, versionId: string): Promise<DocumentVersionData> {
    const [row] = await this.db
      .select()
      .from(documentVersionTable)
      .where(
        and(
          eq(documentVersionTable.tenantId, this.tenantId),
          eq(documentVersionTable.documentId, documentId),
          eq(documentVersionTable.id, versionId),
        ),
      )
      .limit(1);
    if (!row)
      throw new NotFound('Document version not found', { code: 'DOCUMENT_VERSION_NOT_FOUND' });
    return toVersion(row);
  }

  async lastVersionNo(documentId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: documentVersionTable.versionNo })
      .from(documentVersionTable)
      .where(
        and(
          eq(documentVersionTable.tenantId, this.tenantId),
          eq(documentVersionTable.documentId, documentId),
        ),
      )
      .orderBy(desc(documentVersionTable.versionNo))
      .limit(1);
    return row?.n ?? 0;
  }

  async save(doc: Document): Promise<void> {
    const s = doc.state;
    const values = {
      siteId: s.siteId,
      title: s.title,
      description: s.description,
      documentType: s.documentType,
      status: s.status,
      currentVersionId: s.currentVersionId,
      currentVersionNo: s.currentVersionNo,
      entityType: s.entityType,
      entityId: s.entityId,
      metadata: s.metadata,
      archivedAt: s.archivedAt,
      archivedBy: s.archivedBy,
      version: doc.version,
      updatedAt: s.updatedAt,
      updatedBy: s.updatedBy,
    };
    if (doc.isNew) {
      await this.db.insert(documentTable).values({
        ...values,
        id: doc.id,
        tenantId: doc.tenantId,
        createdAt: s.createdAt,
        createdBy: s.createdBy,
      });
    } else if (doc.version !== doc.persistedVersion) {
      const updated = await this.db
        .update(documentTable)
        .set(values)
        .where(and(eq(documentTable.id, doc.id), eq(documentTable.version, doc.persistedVersion)))
        .returning({ id: documentTable.id });
      if (updated.length === 0) {
        throw new VersionConflict('The record was modified concurrently; reload and retry');
      }
    }
    for (const v of doc.pendingVersions.splice(0)) {
      if (v.status === 'pending') {
        await this.db.insert(documentVersionTable).values(v);
      } else {
        await this.db
          .update(documentVersionTable)
          .set({ status: v.status, uploadedAt: v.uploadedAt })
          .where(eq(documentVersionTable.id, v.id));
      }
    }
    doc.markPersisted();
  }
}
