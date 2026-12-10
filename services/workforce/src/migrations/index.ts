/** Ordered, forward-only migrations. Append new ones; never edit an applied one. */
import type { Migration } from '@mom/service-kit';
import { initial } from './0001-initial';
import { planningFeed } from './0002-planning-feed';
import { planningReservations } from './0003-planning-reservations';

export const MIGRATIONS: Migration[] = [initial, planningFeed, planningReservations];
