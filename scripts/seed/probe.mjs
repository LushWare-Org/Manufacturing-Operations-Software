#!/usr/bin/env node
/** Count the rows each list page reads, to see which pages the demo data leaves empty. */
import { call, items } from './lib.mjs';

const P = process.argv.slice(2);
const paths = P.length
  ? P
  : `sites departments documents members roles items boms routings production-orders work-orders production-records
production-lines work-centers workstations machines asset-locations sensors sensor-integrations
machine-categories machine-manufacturers downtime-reasons capability-definitions specification-definitions
workforce/employees workforce/job-titles workforce/employee-categories workforce/skill-categories workforce/proficiency-scales
workforce/skills workforce/certification-types workforce/certifications workforce/requirements workforce/shifts workforce/shift-patterns
workforce/shift-instances workforce/working-time-policies workforce/working-hours workforce/adjustments workforce/availability-periods
workforce/attendance workforce/attendance/events workforce/attendance/exceptions workforce/attendance/devices workforce/task-assignments workforce/skill-matrix
inventory/uoms inventory/uom-conversions inventory/items inventory/warehouses inventory/stock inventory/movements inventory/ledger
inventory/reservations inventory/lots inventory/serials inventory/consumption inventory/adjustments
maintenance/work-order-types maintenance/failure-codes maintenance/labor-rates maintenance/teams maintenance/work-orders
maintenance/procedures maintenance/preventive-plans maintenance/schedules maintenance/occurrences maintenance/breakdowns
maintenance/defects maintenance/downtime-events maintenance/assignments maintenance/materials
quality/checkpoint-types quality/codes quality/checkpoints quality/delegations quality/inspection-plans quality/inspections
quality/batches quality/defects quality/non-conformances quality/capa quality/approvals
procurement/categories procurement/terms procurement/tax-codes procurement/exchange-rates procurement/approval-rules
procurement/approval-authorities procurement/delegations procurement/suppliers procurement/supplier-items procurement/supplier-communications
procurement/requisitions procurement/demand-signals procurement/rfqs procurement/purchase-orders procurement/approvals
procurement/deliveries procurement/discrepancies procurement/receiving-lines procurement/goods-receipts procurement/timeline
planning/calendars planning/capacity-profiles planning/compatibility-rules planning/labor-requirements planning/changeover-rules
planning/production-plans planning/scheduling-runs planning/schedules planning/schedule-revisions planning/production-priorities
planning/exceptions planning/capacity-plans planning/material-planning/requirements planning/material-planning/shortages
planning/material-planning/procurement-requests planning/resource-availability/reservations planning/resource-availability/conflicts
workflow/definitions workflow/templates workflow/requests workflow/tasks workflow/change-requests workflow/exceptions
workflow/escalations workflow/escalation-policies workflow/exception-types workflow/authority-limits workflow/delegations workflow/activity
cost-performance/downtime-reasons cost-performance/ideal-cycle-times cost-performance/calculation-runs cost-performance/data-quality-issues
cost-performance/production-costs cost-performance/material-costs cost-performance/labor-costs cost-performance/maintenance-costs
cost-performance/quality-costs cost-performance/machine-performance cost-performance/oee cost-performance/downtime-events
cost-performance/labor-rates cost-performance/machine-rates cost-performance/standard-costs cost-performance/exchange-rates
cost-performance/periods cost-performance/cost-pools cost-performance/allocation-rules cost-performance/cost-adjustments cost-performance/insights`.split(/\s+/);

for (const p of paths) {
  try {
    const d = await call('GET', `/api/v1/${p}${p.includes('?') ? '&' : '?'}limit=200`);
    const n = Array.isArray(d) ? d.length : Array.isArray(d?.items) ? d.items.length : Array.isArray(d?.data) ? d.data.length : `{${Object.keys(d ?? {}).slice(0, 6).join(',')}}`;
    console.log(`${String(n).padStart(4)}  ${p}`);
  } catch (e) {
    console.log(` ERR  ${p}  ${e.message.slice(0, 160)}`);
  }
}
