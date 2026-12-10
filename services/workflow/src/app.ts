import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { DefinitionsController } from './api/definitions.controller';
import { ExceptionsController } from './api/exceptions.controller';
import { RequestsController } from './api/requests.controller';
import { RulesController } from './api/rules.controller';
import { ChangeActionCommand, CreateChange, UpdateChange } from './application/changes';
import {
  CreateDefinition,
  CreateDraft,
  CreateFromTemplate,
  DefinitionAction,
  DiscardDraft,
  PublishDraft,
  SaveDraft,
  UpdateDefinition,
} from './application/definitions';
import { AcknowledgeEscalation, PutEscalationPolicy } from './application/escalations';
import {
  AddCorrectiveAction,
  AddExceptionLink,
  AddExceptionNote,
  AssignException,
  CreateException,
  ExceptionActionCommand,
  PutExceptionType,
  RemoveExceptionLink,
  RequestExceptionApproval,
  UpdateCorrectiveAction,
} from './application/exceptions';
import {
  AddRequestComment,
  CreateRequest,
  RecordExecution,
  RequestActionCommand,
  RetryWorkflow,
  UpdateRequest,
} from './application/requests';
import { DeleteRoleMapping, PutRoleMapping } from './application/role-mappings';
import {
  CreateAuthorityLimit,
  CreateDelegation,
  PutSodRules,
  RevokeDelegation,
  UpdateAuthorityLimit,
} from './application/rules';
import {
  BulkApprove,
  DecideTask,
  DelegateTask,
  ReassignTask,
  RecommendDecision,
  RequestInformation,
} from './application/tasks';

export const WORKFLOW_COMMANDS = [
  // definitions
  CreateDefinition,
  CreateFromTemplate,
  UpdateDefinition,
  SaveDraft,
  CreateDraft,
  DiscardDraft,
  PublishDraft,
  DefinitionAction,
  PutRoleMapping,
  DeleteRoleMapping,
  // requests and tasks
  CreateRequest,
  UpdateRequest,
  RequestActionCommand,
  AddRequestComment,
  RecordExecution,
  RetryWorkflow,
  DecideTask,
  BulkApprove,
  RequestInformation,
  RecommendDecision,
  DelegateTask,
  ReassignTask,
  // rules
  CreateAuthorityLimit,
  UpdateAuthorityLimit,
  PutSodRules,
  CreateDelegation,
  RevokeDelegation,
  // exceptions and escalation
  CreateException,
  AssignException,
  ExceptionActionCommand,
  AddExceptionNote,
  AddCorrectiveAction,
  UpdateCorrectiveAction,
  AddExceptionLink,
  RemoveExceptionLink,
  RequestExceptionApproval,
  PutExceptionType,
  AcknowledgeEscalation,
  PutEscalationPolicy,
  // production change requests
  CreateChange,
  UpdateChange,
  ChangeActionCommand,
];

export function createWorkflowApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'workflow-service',
    slug: 'workflow',
    permissionPrefix: 'workflow',
    controllers: [RequestsController, DefinitionsController, ExceptionsController, RulesController],
    commands: WORKFLOW_COMMANDS,
    // Every command authorizes its own permission in the plant of the record it changes.
    ...overrides,
  });
}
