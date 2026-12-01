/**
 * Quantity value object: an exact decimal amount bound to a unit of measure.
 *
 * Floats are never used for quantities. Arithmetic across different units is an
 * error; conversions are explicit (UoM conversion arrives with the configuration module).
 */
import Decimal from 'decimal.js';

export type DecimalInput = string | number | bigint | Decimal;

export class Quantity {
  readonly value: Decimal;
  readonly uom: string;

  private constructor(value: Decimal, uom: string) {
    if (!uom) throw new Error('Quantity requires a unit of measure');
    if (!value.isFinite()) throw new Error('Quantity must be finite');
    this.value = value;
    this.uom = uom;
    Object.freeze(this);
  }

  /** Numbers are converted through their decimal string, so `of(0.1)` is exactly 0.1. */
  static of(value: DecimalInput, uom: string): Quantity {
    const decimal =
      value instanceof Decimal
        ? value
        : new Decimal(typeof value === 'bigint' ? value.toString() : value);
    return new Quantity(decimal, uom);
  }

  private check(other: Quantity): void {
    if (other.uom !== this.uom) throw new Error(`unit mismatch: ${this.uom} vs ${other.uom}`);
  }

  add(other: Quantity): Quantity {
    this.check(other);
    return new Quantity(this.value.plus(other.value), this.uom);
  }

  sub(other: Quantity): Quantity {
    this.check(other);
    return new Quantity(this.value.minus(other.value), this.uom);
  }

  mul(factor: DecimalInput): Quantity {
    return new Quantity(this.value.times(new Decimal(factor.toString())), this.uom);
  }

  neg(): Quantity {
    return new Quantity(this.value.negated(), this.uom);
  }

  lt(other: Quantity): boolean {
    this.check(other);
    return this.value.lessThan(other.value);
  }

  lte(other: Quantity): boolean {
    this.check(other);
    return this.value.lessThanOrEqualTo(other.value);
  }

  equals(other: Quantity): boolean {
    return this.uom === other.uom && this.value.equals(other.value);
  }

  get isNegative(): boolean {
    return this.value.isNegative() && !this.value.isZero();
  }

  get isZero(): boolean {
    return this.value.isZero();
  }

  toString(): string {
    return `${this.value.toFixed()} ${this.uom}`;
  }

  toJSON(): { value: string; uom: string } {
    return { value: this.value.toFixed(), uom: this.uom };
  }
}
