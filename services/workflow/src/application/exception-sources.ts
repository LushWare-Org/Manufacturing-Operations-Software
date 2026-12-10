/**
 * Exceptions from module events (plan §4.5, §8.2). Each rule maps an event to an exception type,
 * a dedupe key (one exception per source condition, whatever the redeliveries) and a title; some
 * events resolve what an earlier one raised. Payloads are read leniently: only the fields used
 * here matter, so a module adding fields never breaks the feed. Events without a plant are skipped.
 */
import { z } from 'zod';
import {
  INVENTORY_EVENTS,
  MAINTENANCE_EVENTS,
  PLANNING_EVENTS,
  PROCUREMENT_EVENTS,
  QUALITY_EVENTS,
  type CloudEvent,
  type WfSeverity,
  type WfSourceModule,
} from '@mom/contracts';
import { isUuid } from './common';
import { ensureDefaults } from './defaults';
import type { Env } from './events';
import { raiseException, resolveByKey } from './exception-core';

const Payload = z.looseObject({});
type Data = Record<string, unknown>;

const str = (d: Data, ...keys: string[]): string | null => {
  for (const k of keys) {
    const v = d[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
};

/** Module severities (critical/major/minor, high/medium/low) → exception severity. */
function severityOf(d: Data, fallback: WfSeverity | undefined): WfSeverity | undefined {
  const s = str(d, 'severity')?.toLowerCase();
  if (!s) return fallback;
  if (s === 'critical' || s === 'emergency') return 'critical';
  if (s === 'major' || s === 'high') return 'high';
  if (s === 'minor' || s === 'medium' || s === 'moderate') return 'medium';
  if (s === 'low') return 'low';
  return fallback;
}

interface Rule {
  module: WfSourceModule;
  type: string;
  /** 'raise' (default) or 'resolve' the exceptions of `key`. */
  mode?: 'raise' | 'resolve';
  key: (e: CloudEvent, d: Data) => string;
  title?: (e: CloudEvent, d: Data) => string;
  source_type: string;
  reference?: (d: Data) => string | null;
  severity?: WfSeverity;
}

const ref =
  (...keys: string[]) =>
  (d: Data) =>
    str(d, ...keys);

export const EXCEPTION_RULES: Record<string, Rule> = {
  [MAINTENANCE_EVENTS.BREAKDOWN_REPORTED]: {
    module: 'maintenance',
    type: 'MACHINE_BREAKDOWN',
    key: (e, d) => `breakdown:${str(d, 'breakdown_id') ?? e.aggregateid}`,
    title: (_e, d) =>
      `Breakdown ${str(d, 'number', 'breakdown_number') ?? ''}: ${str(d, 'title') ?? 'machine down'}`,
    source_type: 'breakdown',
    reference: ref('number', 'breakdown_number'),
  },
  [MAINTENANCE_EVENTS.BREAKDOWN_RESOLVED]: {
    module: 'maintenance',
    type: 'MACHINE_BREAKDOWN',
    mode: 'resolve',
    key: (e, d) => `breakdown:${str(d, 'breakdown_id') ?? e.aggregateid}`,
    source_type: 'breakdown',
  },
  [QUALITY_EVENTS.NCR_CREATED]: {
    module: 'quality',
    type: 'QUALITY_NCR',
    key: (e, d) => `ncr:${str(d, 'ncr_id', 'non_conformance_id') ?? e.aggregateid}`,
    title: (_e, d) =>
      `Non-conformance ${str(d, 'ncr_number', 'number') ?? ''}: ${str(d, 'title') ?? ''}`.trim(),
    source_type: 'non_conformance',
    reference: ref('ncr_number', 'number'),
  },
  [QUALITY_EVENTS.INSPECTION_FAILED]: {
    module: 'quality',
    type: 'INSPECTION_FAILED',
    key: (e, d) => `inspection:${str(d, 'inspection_id') ?? e.aggregateid}`,
    title: (_e, d) => `Inspection ${str(d, 'inspection_number', 'number') ?? ''} failed`,
    source_type: 'inspection',
    reference: ref('inspection_number', 'number'),
  },
  [QUALITY_EVENTS.BATCH_REJECTED]: {
    module: 'quality',
    type: 'BATCH_REJECTED',
    key: (e, d) => `batch:${str(d, 'batch_id') ?? e.aggregateid}:rejected`,
    title: (_e, d) => `Batch ${str(d, 'batch_number', 'lot_number', 'number') ?? ''} rejected`,
    source_type: 'batch',
    reference: ref('batch_number', 'lot_number', 'number'),
  },
  [PLANNING_EVENTS.EXCEPTION_RAISED]: {
    module: 'planning',
    type: 'SCHEDULE_DISRUPTION',
    key: (e, d) => `planning:${str(d, 'exception_id') ?? e.aggregateid}`,
    title: (_e, d) =>
      `Planning: ${str(d, 'message', 'title') ?? str(d, 'exception_type') ?? 'schedule disruption'}`,
    source_type: 'planning_exception',
    reference: ref('source_reference', 'exception_type'),
  },
  [INVENTORY_EVENTS.RESERVATION_SHORTAGE_DETECTED]: {
    module: 'inventory',
    type: 'MATERIAL_SHORTAGE',
    key: (e, d) => `shortage:${str(d, 'reservation_id') ?? e.aggregateid}`,
    title: (_e, d) =>
      `Material shortage for ${str(d, 'reference_number', 'reservation_number') ?? 'a reservation'}`,
    source_type: 'reservation',
    reference: ref('reference_number', 'reservation_number'),
  },
  [INVENTORY_EVENTS.STOCK_DISCREPANCY_DETECTED]: {
    module: 'inventory',
    type: 'INVENTORY_DISCREPANCY',
    key: (e) => `discrepancy:${e.id}`,
    title: (_e, d) =>
      `Inventory discrepancy${str(d, 'item_code') ? ` for ${str(d, 'item_code')}` : ''}`,
    source_type: 'stock',
    reference: ref('item_code', 'count_number'),
  },
  [PROCUREMENT_EVENTS.DELIVERY_DELAYED]: {
    module: 'procurement',
    type: 'SUPPLIER_DELAY',
    key: (e, d) => `delivery:${str(d, 'delivery_id') ?? e.aggregateid}:delayed`,
    title: (_e, d) =>
      `Supplier delivery delayed${str(d, 'po_number') ? ` (${str(d, 'po_number')})` : ''}`,
    source_type: 'delivery',
    reference: ref('po_number', 'delivery_number'),
  },
  [PROCUREMENT_EVENTS.GOODS_RECEIPT_DISCREPANCY]: {
    module: 'procurement',
    type: 'RECEIPT_DISCREPANCY',
    key: (e, d) =>
      `receipt:${str(d, 'receipt_id', 'goods_receipt_id') ?? e.aggregateid}:discrepancy`,
    title: (_e, d) =>
      `Goods receipt discrepancy${str(d, 'receipt_number', 'gr_number') ? ` (${str(d, 'receipt_number', 'gr_number')})` : ''}`,
    source_type: 'goods_receipt',
    reference: ref('receipt_number', 'gr_number'),
  },
};

export async function onModuleException(env: Env, event: CloudEvent): Promise<void> {
  const rule = EXCEPTION_RULES[event.type];
  if (!rule) return;
  const d = Payload.parse(event.data ?? {}) as Data;
  const key = rule.key(event, d);
  if (rule.mode === 'resolve') {
    await resolveByKey(env, key, `Resolved in ${rule.module}`);
    return;
  }
  const site = str(d, 'site_id') ?? event.siteid ?? null;
  if (!site || !isUuid(site)) return;
  await ensureDefaults(env.tx, env.tenantId, env.now);
  const sourceId = str(d, `${rule.source_type}_id`) ?? event.aggregateid;
  await raiseException(env, {
    site_id: site,
    type_code: rule.type,
    title: (rule.title?.(event, d) ?? rule.type).slice(0, 200),
    description: str(d, 'description', 'message', 'reason'),
    severity: severityOf(d, rule.severity),
    source_module: rule.module,
    source_event_type: event.type,
    source_event_id: isUuid(event.id) ? event.id : null,
    source_type: rule.source_type,
    source_id: isUuid(sourceId) ? sourceId : null,
    source_reference: rule.reference?.(d) ?? null,
    dedupe_key: key,
    status: 'detected',
  });
}
