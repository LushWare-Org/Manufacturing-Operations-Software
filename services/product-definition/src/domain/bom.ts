/**
 * Bill of materials revision (docs/DEV_SECTIONS/B §2.3 W1, §3.2, §4.1).
 *
 * The aggregate holds its lines and their alternatives, so a state snapshot carries
 * the full revision content (production keeps a projection of it). Checks that need
 * other data (component items, units, cycles across BOMs) run in the application
 * layer; the structural rules of one revision live here.
 */
import type { BomStateData, BomType, DefinitionStatus, IssueMethod } from '@mom/contracts';
import { ErrorCollector, NotFound, uuid7, type AggregateMeta, type JsonObject } from '@mom/kernel';
import {
  DefinitionHeader,
  checkEffectivity,
  decimal,
  normalizeNumber,
  positive,
  throwIfAny,
  type ChangeSet,
  type HeaderState,
} from './definition';
import Decimal from 'decimal.js';

const META: AggregateMeta = {
  aggregateType: 'Bom',
  eventPrefix: 'mom.product_definition.bom',
  // Production keeps a projection (bom_ref) to snapshot orders from.
  publishesState: true,
};

const OPERATION_CODE = /^[A-Za-z0-9._/-]{1,20}$/;

/**
 * A quantity entered in `uom`, and its factor to the item's base unit (inventory's unit catalog,
 * resolved by the application layer when the line is saved). Published downstream in the base
 * unit, so production, planning and inventory never see another unit.
 */
export interface Converted {
  quantity: string;
  uom: string;
  baseUom: string;
  conversionFactor: string;
}

/** `quantity × factor` in the base unit (six decimals, as stored everywhere). */
export const baseQuantity = (c: Pick<Converted, 'quantity' | 'conversionFactor'>): string =>
  new Decimal(c.quantity)
    .times(c.conversionFactor)
    .toDecimalPlaces(6, Decimal.ROUND_HALF_UP)
    .toFixed();

export interface BomAlternativeState extends Converted {
  id: string;
  itemId: string;
  priority: number;
  notes: string | null;
}

export interface BomLineState extends Converted {
  id: string;
  lineNo: number;
  componentItemId: string;
  scrapPercentage: string;
  isOptional: boolean;
  consumeAtOperation: string | null;
  issueMethod: IssueMethod;
  notes: string | null;
  alternatives: BomAlternativeState[];
}

type Conversion = Pick<Converted, 'baseUom' | 'conversionFactor'>;

/**
 * Line input with units already resolved (default = the component's base unit). The factor is
 * set by the application layer after the change (`Partial`: a copy keeps the stored one).
 */
export interface BomLineData extends Partial<Conversion> {
  componentItemId: string;
  quantity: string;
  uom: string;
  scrapPercentage: string;
  isOptional: boolean;
  consumeAtOperation: string | null;
  issueMethod: IssueMethod;
  notes: string | null;
  lineNo?: number | null;
  alternatives: (Omit<BomAlternativeState, 'id' | keyof Conversion> & Partial<Conversion>)[];
}

export interface BomState extends HeaderState {
  bomType: BomType;
  baseQuantity: string;
  lines: BomLineState[];
}

export class Bom extends DefinitionHeader {
  readonly meta = META;
  protected readonly label = 'BOM';
  protected readonly notEditableCode = 'BOM_NOT_EDITABLE';
  bomType: BomType;
  baseQuantity: string;
  lines: BomLineState[];
  /** Lines changed since load: the repository rewrites them on save. */
  linesDirty = false;

  private constructor(s: BomState) {
    super(s);
    this.bomType = s.bomType;
    this.baseQuantity = s.baseQuantity;
    this.lines = s.lines;
  }

  static rehydrate(state: BomState): Bom {
    return new Bom(state);
  }

  get bomNumber(): string {
    return this.number;
  }

  static create(input: {
    tenantId: string;
    itemId: string;
    siteId: string | null;
    bomNumber: string;
    revision?: number;
    name: string;
    description?: string | null;
    bomType: BomType;
    baseQuantity: string;
    effectiveFrom?: string | null;
    effectiveTo?: string | null;
    lines: BomLineData[];
    now: Date;
    actorId: string | null;
    origin?: Record<string, unknown>;
  }): Bom {
    const errors = new ErrorCollector();
    const number = normalizeNumber(errors, 'bom_number', input.bomNumber);
    const baseQuantity = decimal(errors, 'base_quantity', input.baseQuantity, positive);
    if (!input.name.trim()) errors.add('name', 'Name is required', 'REQUIRED');
    checkEffectivity(errors, input.effectiveFrom ?? null, input.effectiveTo ?? null);
    throwIfAny(errors, 'Invalid BOM', 'BOM_INVALID');

    const bom = new Bom({
      id: uuid7(),
      tenantId: input.tenantId,
      itemId: input.itemId,
      siteId: input.siteId,
      number,
      revision: input.revision ?? 1,
      name: input.name.trim(),
      description: input.description ?? null,
      status: 'draft',
      effectiveFrom: input.effectiveFrom ?? null,
      effectiveTo: input.effectiveTo ?? null,
      approvedAt: null,
      approvedBy: null,
      activatedAt: null,
      activatedBy: null,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
      bomType: input.bomType,
      baseQuantity,
      lines: [],
    });
    for (const line of input.lines) bom.pushLine(line);
    bom.validateLines();
    bom.markNew();
    bom.linesDirty = true;
    bom.recordTransition('create', null, 'draft', input.now);
    bom.recordEvent(
      'created',
      input.now,
      { ...bom.reference(), line_count: bom.lines.length, ...(input.origin ?? {}) },
      { siteId: bom.siteId },
    );
    return bom;
  }

  /** A new draft with the same content: next revision of this number, or a duplicate. */
  copy(input: {
    bomNumber?: string;
    revision: number;
    itemId?: string;
    name?: string | null;
    now: Date;
    actorId: string | null;
  }): Bom {
    return Bom.create({
      tenantId: this.tenantId,
      itemId: input.itemId ?? this.itemId,
      siteId: this.siteId,
      bomNumber: input.bomNumber ?? this.number,
      revision: input.revision,
      name: input.name ?? this.name,
      description: this.description,
      bomType: this.bomType,
      baseQuantity: this.baseQuantity,
      effectiveFrom: input.bomNumber ? this.effectiveFrom : null,
      effectiveTo: input.bomNumber ? this.effectiveTo : null,
      lines: this.lines.map((l) => ({
        ...l,
        alternatives: l.alternatives.map(({ id: _, ...a }) => a),
      })),
      now: input.now,
      actorId: input.actorId,
      origin: { copied_from: this.id, copied_from_revision: this.revision },
    });
  }

  // -- header ------------------------------------------------------------------------------

  updateHeader(
    input: {
      name?: string;
      description?: string | null;
      siteId?: string | null;
      bomType?: BomType;
      baseQuantity?: string;
      effectiveFrom?: string | null;
      effectiveTo?: string | null;
    },
    now: Date,
    actorId: string | null,
  ): ChangeSet {
    this.requireDraft();
    const errors = new ErrorCollector();
    const baseQuantity =
      input.baseQuantity !== undefined
        ? decimal(errors, 'base_quantity', input.baseQuantity, positive)
        : undefined;
    const changes = this.applyHeader(
      {
        name: input.name?.trim(),
        description: input.description,
        siteId: input.siteId,
        bomType: input.bomType,
        baseQuantity,
        effectiveFrom: input.effectiveFrom,
        effectiveTo: input.effectiveTo,
      },
      {
        siteId: 'site_id',
        bomType: 'bom_type',
        baseQuantity: 'base_quantity',
        effectiveFrom: 'effective_from',
        effectiveTo: 'effective_to',
      },
    );
    this.validateHeader(errors);
    throwIfAny(errors, 'Invalid BOM', 'BOM_INVALID');
    if (Object.keys(changes).length > 0) {
      this.touchBy(now, actorId);
      this.recordEvent('updated', now, { ...this.reference(), changes }, { siteId: this.siteId });
    }
    return changes;
  }

  // -- lines -------------------------------------------------------------------------------

  private pushLine(data: BomLineData): BomLineState {
    const errors = new ErrorCollector();
    const line = this.buildLine(errors, uuid7(), data, data.lineNo ?? this.nextLineNo());
    throwIfAny(errors, 'Invalid BOM line', 'BOM_INVALID');
    this.lines.push(line);
    return line;
  }

  private nextLineNo(): number {
    const max = Math.max(0, ...this.lines.map((l) => l.lineNo));
    return Math.min(9999, Math.floor(max / 10) * 10 + 10);
  }

  private buildLine(
    errors: ErrorCollector,
    id: string,
    data: BomLineData,
    lineNo: number,
  ): BomLineState {
    const quantity = decimal(errors, 'quantity', data.quantity, positive);
    const scrapPercentage = decimal(errors, 'scrap_percentage', data.scrapPercentage, (d) =>
      d.gte(0) && d.lt(100) ? null : 'Scrap must be at least 0 and below 100 %',
    );
    if (data.consumeAtOperation !== null && !OPERATION_CODE.test(data.consumeAtOperation)) {
      errors.add('consume_at_operation', 'Operation code: 1-20 characters', 'INVALID_CODE');
    }
    const seen = new Set<string>();
    const alternatives = data.alternatives.map((a) => {
      if (a.itemId === data.componentItemId) {
        errors.add(
          'alternatives',
          'An alternative must differ from the component',
          'ALTERNATIVE_IS_COMPONENT',
        );
      }
      if (seen.has(a.itemId)) {
        errors.add('alternatives', 'Each alternative item may appear once', 'DUPLICATE');
      }
      seen.add(a.itemId);
      const uom = a.uom.trim().toUpperCase();
      return {
        id: uuid7(),
        itemId: a.itemId,
        quantity: decimal(errors, 'alternatives.quantity', a.quantity, positive),
        uom,
        baseUom: a.baseUom ?? uom,
        conversionFactor: a.conversionFactor ?? '1',
        priority: a.priority,
        notes: a.notes ?? null,
      };
    });
    const uom = data.uom.trim().toUpperCase();
    return {
      id,
      lineNo,
      componentItemId: data.componentItemId,
      quantity,
      uom,
      // The application layer replaces both for a changed line (applyConversions).
      baseUom: data.baseUom ?? uom,
      conversionFactor: data.conversionFactor ?? '1',
      scrapPercentage,
      isOptional: data.isOptional,
      consumeAtOperation: data.consumeAtOperation,
      issueMethod: data.issueMethod,
      notes: data.notes,
      alternatives,
    };
  }

  /** Rules across lines: parent never a component, unique components and line numbers. */
  private validateLines(): void {
    const errors = new ErrorCollector();
    const components = new Set<string>();
    const lineNos = new Set<number>();
    for (const line of this.lines) {
      const at = `lines[${line.lineNo}]`;
      if (line.componentItemId === this.itemId) {
        errors.add(at, 'A BOM cannot contain its own item', 'BOM_CYCLE');
      }
      if (line.alternatives.some((a) => a.itemId === this.itemId)) {
        errors.add(at, 'An alternative cannot be the BOM item itself', 'BOM_CYCLE');
      }
      if (components.has(line.componentItemId)) {
        errors.add(at, 'The component is already on another line', 'DUPLICATE_COMPONENT');
      }
      if (lineNos.has(line.lineNo)) {
        errors.add(at, `Line number ${line.lineNo} is used twice`, 'DUPLICATE_LINE_NO');
      }
      components.add(line.componentItemId);
      lineNos.add(line.lineNo);
    }
    const cycle = errors.violations.some((v) => v.code === 'BOM_CYCLE');
    throwIfAny(errors, 'Invalid BOM lines', cycle ? 'BOM_CYCLE' : 'BOM_INVALID');
  }

  line(lineId: string): BomLineState {
    const line = this.lines.find((l) => l.id === lineId);
    if (!line) throw new NotFound(`BOM line ${lineId} not found`, { code: 'BOM_LINE_NOT_FOUND' });
    return line;
  }

  addLine(data: BomLineData, now: Date, actorId: string | null): BomLineState {
    this.requireDraft();
    const line = this.pushLine(data);
    this.validateLines();
    this.lineChanged('line_added', { line_id: line.id, line_no: line.lineNo }, now, actorId);
    return line;
  }

  updateLine(
    lineId: string,
    patch: Partial<BomLineData>,
    now: Date,
    actorId: string | null,
  ): BomLineState {
    this.requireDraft();
    const current = this.line(lineId);
    const errors = new ErrorCollector();
    const merged: BomLineData = {
      componentItemId: current.componentItemId,
      quantity: patch.quantity ?? current.quantity,
      uom: patch.uom ?? current.uom,
      baseUom: current.baseUom,
      conversionFactor: current.conversionFactor,
      scrapPercentage: patch.scrapPercentage ?? current.scrapPercentage,
      isOptional: patch.isOptional ?? current.isOptional,
      consumeAtOperation:
        patch.consumeAtOperation !== undefined
          ? patch.consumeAtOperation
          : current.consumeAtOperation,
      issueMethod: patch.issueMethod ?? current.issueMethod,
      notes: patch.notes !== undefined ? patch.notes : current.notes,
      alternatives: patch.alternatives ?? current.alternatives,
    };
    const next = this.buildLine(errors, current.id, merged, patch.lineNo ?? current.lineNo);
    if (!patch.alternatives) next.alternatives = current.alternatives;
    throwIfAny(errors, 'Invalid BOM line', 'BOM_INVALID');
    this.lines = this.lines.map((l) => (l.id === lineId ? next : l));
    this.validateLines();
    this.lineChanged('line_updated', { line_id: lineId, line_no: next.lineNo }, now, actorId);
    return next;
  }

  removeLine(lineId: string, now: Date, actorId: string | null): void {
    this.requireDraft();
    const line = this.line(lineId);
    this.lines = this.lines.filter((l) => l.id !== lineId);
    this.lineChanged('line_removed', { line_id: lineId, line_no: line.lineNo }, now, actorId);
  }

  private lineChanged(
    change: string,
    data: Record<string, unknown>,
    now: Date,
    actorId: string | null,
  ): void {
    this.lines.sort((a, b) => a.lineNo - b.lineNo);
    this.linesDirty = true;
    this.touchBy(now, actorId);
    this.recordEvent(
      'updated',
      now,
      { ...this.reference(), change, ...data },
      { siteId: this.siteId },
    );
  }

  /** Structure required before review: at least one line. */
  structureProblems(): { field: string; message: string; code: string }[] {
    return this.lines.length === 0
      ? [{ field: 'lines', message: 'A BOM needs at least one line', code: 'BOM_EMPTY' }]
      : [];
  }

  /** Every item referenced by the revision (parent, components, alternatives). */
  referencedItemIds(): string[] {
    const ids = new Set([this.itemId]);
    for (const line of this.lines) {
      ids.add(line.componentItemId);
      for (const a of line.alternatives) ids.add(a.itemId);
    }
    return [...ids];
  }

  /** Requirement of a line in the component's base unit for `quantity` units of the parent. */
  static requirement(
    line: Pick<BomLineState, 'quantity' | 'conversionFactor' | 'scrapPercentage'>,
    bomBaseQuantity: string,
    quantity: Decimal.Value,
  ): Decimal {
    return new Decimal(baseQuantity(line))
      .div(bomBaseQuantity)
      .times(quantity)
      .times(new Decimal(1).plus(new Decimal(line.scrapPercentage).div(100)));
  }

  protected reference(): Record<string, unknown> {
    return {
      bom_id: this.id,
      item_id: this.itemId,
      bom_number: this.number,
      revision: this.revision,
    };
  }

  override stateSnapshot(): JsonObject {
    const data: BomStateData = {
      bom_id: this.id,
      item_id: this.itemId,
      site_id: this.siteId,
      bom_number: this.number,
      revision: this.revision,
      name: this.name,
      bom_type: this.bomType,
      base_quantity: this.baseQuantity,
      status: this.status as DefinitionStatus,
      effective_from: this.effectiveFrom,
      effective_to: this.effectiveTo,
      lines: this.lines.map((l) => ({
        id: l.id,
        line_no: l.lineNo,
        component_item_id: l.componentItemId,
        // Downstream (production, planning) works in the base unit only.
        quantity: baseQuantity(l),
        uom: l.baseUom,
        entered_quantity: l.quantity,
        entered_uom: l.uom,
        scrap_percentage: l.scrapPercentage,
        is_optional: l.isOptional,
        consume_at_operation: l.consumeAtOperation,
        issue_method: l.issueMethod,
        alternatives: l.alternatives.map((a) => ({
          item_id: a.itemId,
          quantity: baseQuantity(a),
          uom: a.baseUom,
          entered_quantity: a.quantity,
          entered_uom: a.uom,
          priority: a.priority,
        })),
      })),
    };
    return data as unknown as JsonObject;
  }
}
