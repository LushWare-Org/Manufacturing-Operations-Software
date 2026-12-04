import { z } from 'zod';

export const Uuid = z.uuid();

/** RFC 9457 Problem Details with the MOM `code` extension. */
export const ProblemViolation = z.object({
  field: z.string(),
  message: z.string(),
  code: z.string(),
});
export type ProblemViolation = z.infer<typeof ProblemViolation>;

export const Problem = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  code: z.string(),
  instance: z.string().optional(),
  violations: z.array(ProblemViolation).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type Problem = z.infer<typeof Problem>;

export function page<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), next_cursor: z.string().nullable() });
}
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

/** Optional body of lifecycle action endpoints (POST /<resource>/{id}/<action>). */
export const StatusActionBody = z.strictObject({
  reason: z.string().max(1000).nullish(),
});
export type StatusActionBody = z.infer<typeof StatusActionBody>;

/** Structured-mode CloudEvent as published to Kafka and the /events feed. */
export const CloudEvent = z.object({
  specversion: z.literal('1.0'),
  id: Uuid,
  source: z.string(),
  type: z.string(),
  subject: z.string(),
  time: z.string(),
  datacontenttype: z.literal('application/json'),
  tenantid: Uuid,
  siteid: Uuid.nullable(),
  correlationid: Uuid,
  causationid: Uuid,
  actor: z.record(z.string(), z.unknown()),
  aggregatetype: z.string(),
  aggregateid: Uuid,
  aggregateversion: z.number().int(),
  sequence: z.number().int(),
  data: z.record(z.string(), z.unknown()),
});
export type CloudEvent = z.infer<typeof CloudEvent>;

export const AuditRecord = z.object({
  id: Uuid,
  command_id: Uuid,
  command_type: z.string(),
  status: z.enum(['executed', 'rejected']),
  actor: z.record(z.string(), z.unknown()),
  payload: z.record(z.string(), z.unknown()),
  error: z.record(z.string(), z.unknown()).nullable(),
  reason: z.string().nullable(),
  correlation_id: Uuid,
  resource_type: z.string().nullable().optional(),
  resource_id: Uuid.nullable().optional(),
  /** Field-level changes: { field: { from, to } }. */
  changes: z
    .record(z.string(), z.object({ from: z.unknown(), to: z.unknown() }))
    .nullable()
    .optional(),
  client: z.record(z.string(), z.unknown()).nullable().optional(),
  recorded_at: z.string(),
});
export type AuditRecord = z.infer<typeof AuditRecord>;
