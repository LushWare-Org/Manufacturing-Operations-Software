import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { ConfigController } from './api/config.controller';
import { CostsController } from './api/costs.controller';
import { FinanceController } from './api/finance.controller';
import { InsightsController } from './api/insights.controller';
import { PerformanceController } from './api/performance.controller';
import { AdjustmentActionCommand, CreateCostAdjustment } from './application/adjustments';
import {
  CancelCostPool,
  CreateAllocationRule,
  CreateCostPool,
  RunAllocation,
  UpdateAllocationRule,
} from './application/allocation';
import {
  CreateDowntimeReason,
  CreateIdealCycleTime,
  PutCalendar,
  PutStatusClassifications,
  UpdateDowntimeReason,
  UpdateIdealCycleTime,
  UpdatePolicy,
} from './application/config';
import { DowntimeActionCommand, RecordDowntime } from './application/downtime';
import { CreateInsight, DetectInsights, InsightActionCommand } from './application/insights';
import { CalculatePerformance } from './application/machine-performance';
import { CalculateOrderCosts } from './application/order-costs';
import { CreatePeriod, PeriodActionCommand } from './application/periods';
import {
  CreateExchangeRate,
  CreateLaborRate,
  CreateMachineRate,
  CreateStandardCost,
  RateActionCommand,
} from './application/rates';
import { ResolveIssue } from './application/runs';

export const COST_PERFORMANCE_COMMANDS = [
  // configuration
  UpdatePolicy,
  PutStatusClassifications,
  CreateDowntimeReason,
  UpdateDowntimeReason,
  PutCalendar,
  CreateIdealCycleTime,
  UpdateIdealCycleTime,
  // rates, standards, exchange rates, periods
  CreateLaborRate,
  CreateMachineRate,
  CreateStandardCost,
  RateActionCommand,
  CreateExchangeRate,
  CreatePeriod,
  PeriodActionCommand,
  // calculations
  CalculateOrderCosts,
  CalculatePerformance,
  ResolveIssue,
  // downtime registry
  RecordDowntime,
  DowntimeActionCommand,
  // allocation and adjustments
  CreateCostPool,
  CancelCostPool,
  CreateAllocationRule,
  UpdateAllocationRule,
  RunAllocation,
  CreateCostAdjustment,
  AdjustmentActionCommand,
  // insights
  DetectInsights,
  CreateInsight,
  InsightActionCommand,
];

export function createCostPerformanceApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'cost-performance-service',
    slug: 'cost-performance',
    permissionPrefix: 'cost_performance',
    // order matters: literal paths (exchange-rates, periods, …) before the `:kind/:id` rate routes
    controllers: [
      ConfigController,
      CostsController,
      PerformanceController,
      InsightsController,
      FinanceController,
    ],
    commands: COST_PERFORMANCE_COMMANDS,
    // Every command authorizes its own permission in the plant of the record it changes.
    ...overrides,
  });
}
