import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { CapacityController } from './api/capacity.controller';
import { ConfigController } from './api/config.controller';
import { PlansController } from './api/plans.controller';
import { RevisionsController } from './api/revisions.controller';
import { SchedulesController } from './api/schedules.controller';
import { RequestProcurement } from './application/availability';
import {
  CalculateCapacityPlan,
  CreateCapacityPlan,
  UpdateCapacityPlan,
} from './application/capacity';
import {
  AddCalendarException,
  CreateCalendar,
  CreateCapacityProfile,
  CreateChangeoverRule,
  CreateCompatibilityRule,
  CreateLaborRequirement,
  PutPolicy,
  RemoveCalendarException,
  ReplaceCalendarShifts,
  UpdateCalendar,
  UpdateCapacityProfile,
  UpdateChangeoverRule,
  UpdateCompatibilityRule,
  UpdateLaborRequirement,
} from './application/config';
import { EvaluatePlan } from './application/evaluation';
import { ExceptionActionCommand } from './application/exceptions';
import {
  CreatePlan,
  CreateScenario,
  PlanActionCommand,
  ReplacePlanOrders,
  UpdatePlan,
} from './application/plans';
import { OverridePriority, RecalculatePriorities, SetPriority } from './application/priorities';
import { CreateRevision, RevisionActionCommand } from './application/revisions';
import { CancelRun, CreateRun } from './application/runs';
import {
  CreateSchedule,
  MoveOperation,
  ScheduleActionCommand,
  VersionActionCommand,
} from './application/schedules';

export const PLANNING_COMMANDS = [
  // configuration
  PutPolicy,
  CreateCalendar,
  UpdateCalendar,
  ReplaceCalendarShifts,
  AddCalendarException,
  RemoveCalendarException,
  CreateCapacityProfile,
  UpdateCapacityProfile,
  CreateCompatibilityRule,
  UpdateCompatibilityRule,
  CreateLaborRequirement,
  UpdateLaborRequirement,
  CreateChangeoverRule,
  UpdateChangeoverRule,
  // production plans
  CreatePlan,
  UpdatePlan,
  ReplacePlanOrders,
  PlanActionCommand,
  CreateScenario,
  EvaluatePlan,
  // capacity and materials
  CreateCapacityPlan,
  UpdateCapacityPlan,
  CalculateCapacityPlan,
  RequestProcurement,
  // scheduling
  CreateRun,
  CancelRun,
  CreateSchedule,
  ScheduleActionCommand,
  VersionActionCommand,
  MoveOperation,
  CreateRevision,
  RevisionActionCommand,
  // priorities and exceptions
  SetPriority,
  OverridePriority,
  RecalculatePriorities,
  ExceptionActionCommand,
];

export function createPlanningApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'planning-service',
    slug: 'planning',
    permissionPrefix: 'planning',
    controllers: [
      ConfigController,
      PlansController,
      CapacityController,
      SchedulesController,
      RevisionsController,
    ],
    commands: PLANNING_COMMANDS,
    // Every command authorizes its own permission in the plant of the record it changes.
    ...overrides,
  });
}
