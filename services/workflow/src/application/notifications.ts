/**
 * Notifications (plan §6.6): every notification is stored here (append-only delivery record) and
 * published as `notification.requested`; organization-service delivers it to the user's inbox.
 * Durable jobs, not the notification, drive escalation: a lost notification never loses a task.
 */
import { sql } from 'drizzle-orm';
import {
  WORKFLOW_EVENTS,
  type WfNotification,
  type WorkflowNotificationData,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { WorkflowRecord } from '../domain/record';
import { iso, rows } from '../infrastructure/sql';
import { SYSTEM_USER, type Env } from './events';

const RESOURCE: Record<string, string> = {
  request: 'workflow_approval_request',
  task: 'workflow_approval_task',
  exception: 'workflow_exception',
  change_request: 'workflow_change_request',
  escalation: 'workflow_escalation',
  delegation: 'workflow_delegation',
};

export interface NotifyInput {
  recipients: readonly string[];
  type: string;
  title: string;
  body?: string | null;
  subject_kind: 'request' | 'task' | 'exception' | 'change_request' | 'escalation' | 'delegation';
  subject_id: string;
  site_id?: string | null;
}

/** Notify each distinct recipient once (the acting user is not notified of their own action). */
export async function notify(env: Env, n: NotifyInput): Promise<number> {
  const recipients = [...new Set(n.recipients)].filter(
    (u) => u && u !== SYSTEM_USER && u !== env.userId,
  );
  for (const recipient of recipients) {
    const id = uuid7();
    const title = n.title.slice(0, 200);
    const body = n.body ? n.body.slice(0, 4000) : null;
    await env.tx.execute(sql`
      INSERT INTO workflow.workflow_notification (id, tenant_id, recipient_user_id, notification_type, title, body,
        subject_kind, subject_id, created_at)
      VALUES (${id}, ${env.tenantId}, ${recipient}, ${n.type}, ${title}, ${body}, ${n.subject_kind}, ${n.subject_id}, ${env.now})`);
    const data: WorkflowNotificationData = {
      notification_id: id,
      recipient_user_id: recipient,
      notification_type: n.type,
      title,
      body,
      resource_type: RESOURCE[n.subject_kind] ?? 'workflow',
      resource_id: n.subject_id,
    };
    env.sink(
      WorkflowRecord.of('WorkflowNotification', 'notification', {
        id,
        tenant_id: env.tenantId,
      }).event('requested', env.now, data, n.site_id ?? null),
    );
  }
  return recipients.length;
}

export const NOTIFICATION_EVENT = WORKFLOW_EVENTS.NOTIFICATION_REQUESTED;

export async function myNotifications(
  db: Queryable,
  userId: string,
  limit = 50,
): Promise<WfNotification[]> {
  const list = await rows<{
    id: string;
    notification_type: string;
    title: string;
    body: string | null;
    subject_kind: string;
    subject_id: string;
    created_at: unknown;
  }>(
    db,
    sql`SELECT id, notification_type, title, body, subject_kind, subject_id, created_at
        FROM workflow.workflow_notification WHERE recipient_user_id = ${userId}
        ORDER BY created_at DESC LIMIT ${limit}`,
  );
  return list.map((n) => ({ ...n, created_at: iso(n.created_at) }));
}
