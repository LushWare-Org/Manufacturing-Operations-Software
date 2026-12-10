/** Ordered, forward-only migrations. Append new ones; never edit an applied one. */
import type { Migration } from '@mom/service-kit';
import { initial } from './0001-initial';
import { unitCatalogState } from './0002-unit-catalog-state';

export const MIGRATIONS: Migration[] = [initial, unitCatalogState];
