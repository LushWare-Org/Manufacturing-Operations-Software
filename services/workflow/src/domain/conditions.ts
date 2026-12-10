/**
 * Structured conditions (plan §6.2): a closed set of operators over request facts. Nothing is
 * executed: a condition is data validated by the contract schema and evaluated here.
 *
 * Fields: amount, currency, priority, category, request_type, emergency, site_id, source_module,
 * source_type, department_id, requester_kind, context.<path>. A missing field is `undefined`; every
 * comparison with it is false except `exists` (false) and `neq` / `not_in` (true).
 */
import type { WfCondition } from '@mom/contracts';

export interface Facts {
  amount: string | null;
  currency: string | null;
  priority: string;
  category: string;
  request_type: string;
  emergency: boolean;
  site_id: string;
  source_module: string;
  source_type: string | null;
  department_id: string | null;
  requester_kind: string;
  context: Record<string, unknown>;
}

export function readField(facts: Facts, field: string): unknown {
  if (field.startsWith('context.')) {
    let value: unknown = facts.context;
    for (const part of field.slice('context.'.length).split('.')) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
      value = (value as Record<string, unknown>)[part];
    }
    return value;
  }
  return (facts as unknown as Record<string, unknown>)[field];
}

const isNumeric = (v: unknown): boolean =>
  (typeof v === 'number' && Number.isFinite(v)) ||
  (typeof v === 'string' && v.trim() !== '' && /^-?\d+(\.\d+)?$/.test(v.trim()));

/** Compare as numbers when both sides are numeric, otherwise as case-insensitive text. */
function compare(a: unknown, b: unknown): number | null {
  if (a === undefined || a === null || b === undefined || b === null) return null;
  if (isNumeric(a) && isNumeric(b)) return Number(a) - Number(b);
  if (typeof a === 'boolean' || typeof b === 'boolean') return a === b ? 0 : null;
  const x = String(a).toLowerCase();
  const y = String(b).toLowerCase();
  return x === y ? 0 : x < y ? -1 : 1;
}

const equal = (a: unknown, b: unknown) => compare(a, b) === 0;

export function evaluate(condition: WfCondition, facts: Facts): boolean {
  if ('all' in condition) return condition.all.every((c) => evaluate(c, facts));
  if ('any' in condition) return condition.any.some((c) => evaluate(c, facts));
  if ('not' in condition) return !evaluate(condition.not, facts);
  const actual = readField(facts, condition.field);
  const expected = condition.value;
  switch (condition.op) {
    case 'exists':
      return actual !== undefined && actual !== null && actual !== '';
    case 'eq':
      return equal(actual, expected);
    case 'neq':
      return !equal(actual, expected);
    case 'gt': {
      const c = compare(actual, expected);
      return c !== null && c > 0;
    }
    case 'gte': {
      const c = compare(actual, expected);
      return c !== null && c >= 0;
    }
    case 'lt': {
      const c = compare(actual, expected);
      return c !== null && c < 0;
    }
    case 'lte': {
      const c = compare(actual, expected);
      return c !== null && c <= 0;
    }
    case 'in':
      return Array.isArray(expected) && expected.some((v) => equal(actual, v));
    case 'not_in':
      return !Array.isArray(expected) || !expected.some((v) => equal(actual, v));
    case 'contains':
      if (Array.isArray(actual)) return actual.some((v) => equal(v, expected));
      return (
        typeof actual === 'string' &&
        expected !== undefined &&
        expected !== null &&
        actual.toLowerCase().includes(String(expected).toLowerCase())
      );
  }
}

/** Human-readable form for simulations and the designer. */
export function describe(condition: WfCondition): string {
  if ('all' in condition) return condition.all.map(describe).join(' AND ');
  if ('any' in condition) return `(${condition.any.map(describe).join(' OR ')})`;
  if ('not' in condition) return `NOT (${describe(condition.not)})`;
  const v = Array.isArray(condition.value)
    ? `[${condition.value.join(', ')}]`
    : JSON.stringify(condition.value ?? null);
  return condition.op === 'exists'
    ? `${condition.field} exists`
    : `${condition.field} ${condition.op} ${v}`;
}
