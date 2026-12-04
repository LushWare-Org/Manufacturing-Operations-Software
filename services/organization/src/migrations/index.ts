/** Ordered, forward-only migrations. Append new ones; never edit an applied one. */
import type { Migration } from '@mom/service-kit';
import { initial } from './0001-initial';
import { platformCore } from './0002-platform-core';

export const MIGRATIONS: Migration[] = [initial, platformCore];
