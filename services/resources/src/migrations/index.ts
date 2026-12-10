/** Ordered, forward-only migrations. Append new ones; never edit an applied one. */
import type { Migration } from '@mom/service-kit';
import { initial } from './0001-initial';
import { machineAsset } from './0002-machine-asset';
import { planningReservations } from './0003-planning-reservations';
import { planningWorkstationLoad } from './0004-planning-workstation-load';

export const MIGRATIONS: Migration[] = [
  initial,
  machineAsset,
  planningReservations,
  planningWorkstationLoad,
];
