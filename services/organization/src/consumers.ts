/**
 * Event consumers of organization-service (docs/DEV_SECTIONS/J-workflow-approval-management.md
 * §1.3). Organization owns the per-user notification inbox (`/me/notifications`); workflow asks for
 * notifications with `mom.workflow.notification.requested.v1` and this consumer delivers them, so
 * the platform keeps one notification centre.
 *
 * Consumed (consumer organization.workflow-notifications):
 *   mom.workflow.notification.requested.v1 → organization.notification (recipient must be a
 *                                            member of the organization; otherwise ignored)
 */
import { and, eq, sql } from 'drizzle-orm';
import { WORKFLOW_EVENTS, WORKFLOW_TOPICS, WorkflowNotificationData } from '@mom/contracts';
import {
  EventConsumer,
  type Database,
  type EventConsumerOptions,
  type EventHandler,
} from '@mom/service-kit';
import { NotificationRepository } from './infrastructure/access.repository';
import { memberTable } from './infrastructure/tables';

export const NOTIFICATION_CONSUMER = 'organization.workflow-notifications';

export const workflowNotificationHandler: EventHandler = async (event, tx) => {
  const data = WorkflowNotificationData.parse(event.data);
  // The inbox and membership are row-level secured to their user: deliver as the recipient, for
  // this delivery only (the consumer session has no user of its own).
  await tx.execute(sql`SELECT set_config('app.user_id', ${data.recipient_user_id}, true)`);
  try {
    await deliver(tx, event.tenantid, event.time, data);
  } finally {
    await tx.execute(sql`SELECT set_config('app.user_id', '', true)`);
  }
};

async function deliver(
  tx: Parameters<EventHandler>[1],
  tenantId: string,
  time: string,
  data: ReturnType<typeof WorkflowNotificationData.parse>,
) {
  const [member] = await tx
    .select({ id: memberTable.id })
    .from(memberTable)
    .where(and(eq(memberTable.tenantId, tenantId), eq(memberTable.userId, data.recipient_user_id)))
    .limit(1);
  if (!member) return;
  await new NotificationRepository(tx).add(
    tenantId,
    [
      {
        recipientUserId: data.recipient_user_id,
        type: data.notification_type,
        title: data.title,
        body: data.body,
        resourceType: data.resource_type,
        resourceId: data.resource_id,
      },
    ],
    new Date(time),
  );
}

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  return [
    new EventConsumer(db, NOTIFICATION_CONSUMER, options).on(
      WORKFLOW_TOPICS.NOTIFICATION_EVENTS,
      WORKFLOW_EVENTS.NOTIFICATION_REQUESTED,
      workflowNotificationHandler,
    ),
  ];
}
