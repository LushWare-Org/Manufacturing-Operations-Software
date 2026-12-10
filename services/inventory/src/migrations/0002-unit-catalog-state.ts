/**
 * The unit catalog is published (docs/DEV_SECTIONS/E §12): units and conversions carry the
 * version last published as state, so the maintenance job publishes rows created before this
 * migration (and any whose publication was missed) once.
 */
import type { Migration } from '@mom/service-kit';

export const unitCatalogState: Migration = {
  id: '0002_unit_catalog_state',
  async up(m) {
    await m.exec(`ALTER TABLE inventory.uom ADD COLUMN state_published_version integer`);
    await m.exec(`ALTER TABLE inventory.uom_conversion ADD COLUMN state_published_version integer`);
  },
};
