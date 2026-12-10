/** Ordered, forward-only migrations. Append new ones; never edit an applied one. */
import type { Migration } from '@mom/service-kit';
import { initial } from './0001-initial';
import { roleMappingPlanning } from './0002-role-mapping-planning';

export const MIGRATIONS: Migration[] = [initial, roleMappingPlanning];
