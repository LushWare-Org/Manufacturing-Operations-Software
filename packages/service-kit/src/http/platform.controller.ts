/**
 * Standard endpoints every service exposes.
 *
 * - `/health/live`, `/health/ready`: probes (not routed by the gateway)
 * - `/api/v1/<slug>/events`: this service's ordered event feed (pull)
 * - `/api/v1/<slug>/audit`: this service's command audit log
 *
 * Tenant-wide audit search across services is audit-service's job (Phase 1,
 * docs/09 §9.3). Per-service endpoints remain the source of truth.
 */
import { Controller, Get, Inject, Param, Query, type Type } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { and, asc, desc, eq, gt, like, lt, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { NotFound } from '@mom/kernel';
import type { Database } from '../db/database';
import type { PlatformTables } from '../db/platform-tables';
import { rowToCloudEvent } from '../events/envelope';
import type { Principal } from '../identity/principal';
import { decodeCursor, toPage } from './pagination';
import { CurrentPrincipal, Public, UuidPipe, ZodPipe, requirePermission } from './request';
import { DB } from './tokens';

const EventsQuery = z.object({
  after_seq: z.coerce.number().int().min(0).default(0),
  type_prefix: z.string().max(200).optional(),
  aggregate_id: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const AuditQuery = z.object({
  command_type: z.string().max(150).optional(),
  status: z.enum(['executed', 'rejected']).optional(),
  resource_type: z.string().max(100).optional(),
  resource_id: z.uuid().optional(),
  actor_id: z.uuid().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

type AuditRow = PlatformTables['auditRecord']['$inferSelect'];

export function auditView(r: AuditRow) {
  return {
    id: r.id,
    command_id: r.commandId,
    command_type: r.commandType,
    status: r.status,
    actor: r.actor,
    payload: r.payload,
    error: r.error,
    reason: r.reason,
    correlation_id: r.correlationId,
    resource_type: r.resourceType ?? null,
    resource_id: r.resourceId ?? null,
    changes: r.changes ?? null,
    client: r.client ?? null,
    recorded_at: r.recordedAt.toISOString(),
  };
}

@Controller('health')
@ApiTags('health')
export class HealthController {
  constructor(@Inject(DB) private readonly db: Database) {}

  @Get('live')
  @Public()
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  @Public()
  async ready() {
    await this.db.ping();
    return { status: 'ready' };
  }
}

/** Event feed + audit for one service, mounted under `/api/v1/<slug>`. */
export function platformController(slug: string, permissionPrefix: string): Type {
  @Controller(`api/v1/${slug}`)
  @ApiTags(`${slug}: events & audit`)
  class PlatformController {
    constructor(@Inject(DB) private readonly db: Database) {}

    /** Ordered domain-event feed (CloudEvents). Poll with `after_seq`. */
    @Get('events')
    async events(
      @CurrentPrincipal() principal: Principal,
      @Query(new ZodPipe(EventsQuery)) query: z.output<typeof EventsQuery>,
    ) {
      requirePermission(principal, `${permissionPrefix}.event.read`);
      const t = this.db.platform.outboxEvent;
      const filters: SQL[] = [gt(t.seq, query.after_seq), eq(t.kind, 'event')];
      if (query.type_prefix)
        filters.push(like(t.type, `${query.type_prefix.replace(/[%_\\]/g, '\\$&')}%`));
      if (query.aggregate_id) filters.push(eq(t.aggregateId, query.aggregate_id));
      const rows = await this.db.principalTx(principal, (tx) =>
        tx
          .select()
          .from(t)
          .where(and(...filters))
          .orderBy(asc(t.seq))
          .limit(query.limit),
      );
      return {
        items: rows.map(rowToCloudEvent),
        last_seq: rows.at(-1)?.seq ?? query.after_seq,
      };
    }

    @Get('audit')
    async audit(
      @CurrentPrincipal() principal: Principal,
      @Query(new ZodPipe(AuditQuery)) query: z.output<typeof AuditQuery>,
    ) {
      requirePermission(principal, `${permissionPrefix}.audit.read`);
      const t = this.db.platform.auditRecord;
      const filters: SQL[] = [];
      if (query.command_type) filters.push(eq(t.commandType, query.command_type));
      if (query.status) filters.push(eq(t.status, query.status));
      if (query.resource_type) filters.push(eq(t.resourceType, query.resource_type));
      if (query.resource_id) filters.push(eq(t.resourceId, query.resource_id));
      if (query.actor_id) filters.push(sql`${t.actor}->>'id' = ${query.actor_id}`);
      const after = decodeCursor(query.cursor);
      if (after) filters.push(lt(t.id, after));
      const rows = await this.db.principalTx(principal, (tx) =>
        tx
          .select()
          .from(t)
          .where(and(...filters))
          .orderBy(desc(t.id))
          .limit(query.limit + 1),
      );
      return toPage(rows, query.limit, auditView);
    }

    @Get('audit/:id')
    async auditRecord(
      @CurrentPrincipal() principal: Principal,
      @Param('id', new UuidPipe()) id: string,
    ) {
      requirePermission(principal, `${permissionPrefix}.audit.read`);
      const t = this.db.platform.auditRecord;
      const [row] = await this.db.principalTx(principal, (tx) =>
        tx.select().from(t).where(eq(t.id, id)).limit(1),
      );
      if (!row) throw new NotFound('Audit record not found');
      return auditView(row);
    }
  }
  return PlatformController;
}
