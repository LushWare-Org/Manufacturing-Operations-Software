import type { Migration } from '@mom/service-kit';

/** Audit records v2 (Platform Core): resource type/id and field-level changes. */
export const auditResources: Migration = {
  id: '0002_audit_resources',
  async up(m) {
    await m.extendAuditRecord();
  },
};
