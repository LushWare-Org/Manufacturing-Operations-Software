/**
 * What happens in this service when a request reaches an outcome (or is returned): requests that
 * the workflow service itself raised — production change requests and exception approvals — follow
 * their approval. Other modules learn the outcome from the published request events.
 */
import type { Env } from './events';
import { onChangeApprovalOutcome } from './changes';
import { onExceptionApprovalOutcome } from './exceptions';
import type { RequestRow } from './types';

export async function onRequestOutcome(
  env: Env,
  request: RequestRow,
  outcome: string,
  reason: string | null,
): Promise<void> {
  if (request.source_module !== 'workflow' || !request.source_id) return;
  if (request.source_type === 'production_change_request') {
    await onChangeApprovalOutcome(env, request, outcome, reason);
  } else if (request.source_type === 'operational_exception') {
    await onExceptionApprovalOutcome(env, request, outcome, reason);
  }
}
