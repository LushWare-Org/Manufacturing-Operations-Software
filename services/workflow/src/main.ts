/**
 * workflow-service API process (workflow definitions, approval requests and tasks, rules and
 * delegations, exceptions, escalations, production change requests, reports).
 *
 *   pnpm --filter @mom/workflow-service dev   (watch mode, :8111)
 *   node dist/main.js                          (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createWorkflowApp } from './app';
import { workflowSettings } from './settings';

const settings = workflowSettings();
await listen(await createWorkflowApp(settings), settings);
