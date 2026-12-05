import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { CATALOG_CONTROLLERS } from './api/catalogs.controller';
import { EmployeesController } from './api/employees.controller';
import { OperationsController } from './api/operations.controller';
import { SchedulingController } from './api/scheduling.controller';
import { ASSIGNMENT_COMMANDS } from './application/assignments';
import { ATTENDANCE_COMMANDS } from './application/attendance';
import { AVAILABILITY_COMMANDS } from './application/availability';
import { ALL_CATALOG_COMMANDS } from './application/catalogs';
import { PERMISSIONS } from './application/common';
import { EMPLOYEE_COMMANDS } from './application/employees';
import { QUALIFICATION_COMMANDS } from './application/qualifications';
import { SHIFT_COMMANDS } from './application/shifts';
import { WORKING_TIME_COMMANDS } from './application/working-time';

export const WORKFORCE_COMMANDS = [
  ...ALL_CATALOG_COMMANDS,
  ...EMPLOYEE_COMMANDS,
  ...QUALIFICATION_COMMANDS,
  ...SHIFT_COMMANDS,
  ...ATTENDANCE_COMMANDS,
  ...WORKING_TIME_COMMANDS,
  ...AVAILABILITY_COMMANDS,
  ...ASSIGNMENT_COMMANDS,
];

export function createWorkforceApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'workforce-service',
    slug: 'workforce',
    permissionPrefix: 'workforce',
    controllers: [
      ...CATALOG_CONTROLLERS,
      EmployeesController,
      SchedulingController,
      OperationsController,
    ],
    commands: WORKFORCE_COMMANDS,
    // Plant-owned tables: commands default to the employee read scope.
    sitePermission: PERMISSIONS.EMPLOYEE_READ,
    ...overrides,
  });
}
