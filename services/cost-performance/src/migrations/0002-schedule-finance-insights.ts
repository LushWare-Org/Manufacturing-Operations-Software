/**
 * Schedule-based planned time, finance integration and insights
 * (docs/DEV_SECTIONS/K-cost-performance-management.md §4.3, §8.4, §12.4).
 *
 * - `schedule_ref` / `schedule_operation_ref`: the operations of each plant's published production
 *   schedule (planning), replaced as a whole when a new version is published and removed when the
 *   schedule is released (the header stays, marked released, so a late older version cannot revive
 *   it). They are the planned production time of the "schedule" basis.
 * - `source` / `source_reference` on standard costs, adjustments and cost pools: records posted by
 *   finance (§8.4) are kept apart from manual ones and are idempotent on finance's own key.
 * - `cost_insight`: anomalies found by the detectors and observations submitted by agents or
 *   people, with their evidence and a human decision (acknowledge / dismiss / resolve);
 *   `insight_detection` remembers which plant-days the detectors have evaluated.
 */
import type { Migration } from '@mom/service-kit';

const S = 'cost_performance';
const AUDIT = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;

export const scheduleFinanceInsights: Migration = {
  id: '0002_schedule_finance_insights',
  async up(m) {
    await m.exec(`ALTER TABLE ${S}.cost_policy DROP CONSTRAINT ck_cost_policy_basis`);
    await m.exec(`
      ALTER TABLE ${S}.cost_policy ADD CONSTRAINT ck_cost_policy_basis
        CHECK (planned_time_basis IN ('calendar', 'status', 'schedule')
          AND utilization_basis IN ('scheduled', 'calendar'))`);

    // -- published schedules (planning) ------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.schedule_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, schedule_number varchar(40) NOT NULL,
        version_id uuid NOT NULL, version_no integer NOT NULL, horizon_start timestamptz NOT NULL,
        horizon_end timestamptz NOT NULL, operations integer NOT NULL, published_at timestamptz NOT NULL,
        released_at timestamptz, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_schedule_ref PRIMARY KEY (id),
        CONSTRAINT ck_schedule_ref_horizon CHECK (horizon_end >= horizon_start)
      )`);
    await m.exec(
      `CREATE INDEX ix_schedule_ref_site ON ${S}.schedule_ref (site_id, horizon_start, horizon_end)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.schedule_operation_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, schedule_id uuid NOT NULL,
        version_id uuid NOT NULL, production_order_id uuid NOT NULL, order_number varchar(40) NOT NULL,
        operation_code varchar(40), work_center_id uuid, resource_type varchar(20),
        resource_id uuid, start_at timestamptz NOT NULL, end_at timestamptz NOT NULL,
        quantity numeric(18,6) NOT NULL,
        CONSTRAINT pk_schedule_operation_ref PRIMARY KEY (id),
        CONSTRAINT fk_schedule_operation_ref_schedule FOREIGN KEY (schedule_id)
          REFERENCES ${S}.schedule_ref (id) ON DELETE CASCADE,
        CONSTRAINT ck_schedule_operation_ref_span CHECK (end_at > start_at)
      )`);
    await m.exec(
      `CREATE INDEX ix_schedule_operation_ref_resource ON ${S}.schedule_operation_ref (resource_id, start_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_schedule_operation_ref_schedule ON ${S}.schedule_operation_ref (schedule_id)`,
    );

    // -- finance sources -----------------------------------------------------------------------------
    for (const table of ['standard_cost', 'cost_adjustment', 'cost_pool']) {
      await m.exec(`
        ALTER TABLE ${S}.${table}
          ADD COLUMN source varchar(20) NOT NULL DEFAULT 'manual',
          ADD CONSTRAINT ck_${table}_source CHECK (source IN ('manual', 'finance'))`);
    }
    for (const table of ['standard_cost', 'cost_adjustment']) {
      await m.exec(`ALTER TABLE ${S}.${table} ADD COLUMN source_reference varchar(200)`);
    }
    for (const table of ['standard_cost', 'cost_adjustment', 'cost_pool']) {
      await m.exec(
        `CREATE UNIQUE INDEX uq_${table}_finance ON ${S}.${table} (tenant_id, source_reference) WHERE source = 'finance'`,
      );
    }

    // -- insights ------------------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.cost_insight (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, number varchar(40) NOT NULL,
        kind varchar(30) NOT NULL, source varchar(20) NOT NULL, severity varchar(10) NOT NULL,
        subject_type varchar(30) NOT NULL, subject_id uuid, title varchar(200) NOT NULL, rationale text NOT NULL,
        detected_on date NOT NULL, metric varchar(60), observed numeric(24,6), expected numeric(24,6),
        deviation_pct numeric(14,4), score numeric(12,4), confidence numeric(5,4), evidence jsonb NOT NULL,
        suggested_action jsonb, fingerprint varchar(200), detector_version varchar(20), status varchar(20) NOT NULL,
        decided_by uuid, decided_at timestamptz, decision_reason text, ${AUDIT},
        CONSTRAINT pk_cost_insight PRIMARY KEY (id),
        CONSTRAINT uq_cost_insight_number UNIQUE (tenant_id, number),
        CONSTRAINT ck_cost_insight_kind CHECK (kind IN ('unit_cost_outlier', 'cost_variance', 'oee_drop',
          'downtime_spike', 'material_price_jump', 'agent_observation')),
        CONSTRAINT ck_cost_insight_source CHECK (source IN ('detector', 'agent', 'user')),
        CONSTRAINT ck_cost_insight_severity CHECK (severity IN ('error', 'warning', 'info')),
        CONSTRAINT ck_cost_insight_subject CHECK (subject_type IN ('production_order', 'machine', 'item', 'site')),
        CONSTRAINT ck_cost_insight_status CHECK (status IN ('open', 'acknowledged', 'dismissed', 'resolved')),
        CONSTRAINT ck_cost_insight_confidence CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1)
      )`);
    // One insight per detector finding: a later detection of the same thing updates it.
    await m.exec(
      `CREATE UNIQUE INDEX uq_cost_insight_fingerprint ON ${S}.cost_insight (tenant_id, fingerprint) WHERE fingerprint IS NOT NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_cost_insight_site ON ${S}.cost_insight (site_id, status, detected_on DESC)`,
    );

    // The plant-days the detectors have evaluated (the job runs each once; a manual run repeats).
    await m.exec(`
      CREATE TABLE ${S}.insight_detection (
        tenant_id uuid NOT NULL, site_id uuid NOT NULL, day date NOT NULL, detector_version varchar(20) NOT NULL,
        detected integer NOT NULL, evaluated_at timestamptz NOT NULL,
        CONSTRAINT pk_insight_detection PRIMARY KEY (tenant_id, site_id, day)
      )`);

    const plantTables = [
      'schedule_ref',
      'schedule_operation_ref',
      'cost_insight',
      'insight_detection',
    ];
    for (const table of plantTables) {
      await m.enableTenantRls(`${S}.${table}`);
      await m.enableSiteRls(`${S}.${table}`);
    }
    const q = plantTables.map((t) => `${S}.${t}`);
    await m.grantServiceRoles({ schemas: [S], mutable: q });
    // Operations are replaced as a whole when a schedule version is published or released.
    await m.exec(`GRANT DELETE ON ${S}.schedule_operation_ref TO ${m.appRole}`);
  },
};
