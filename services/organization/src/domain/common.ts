/** Value rules shared by the organization aggregates. Framework-free. */
import type { Address, AddressView } from '@mom/contracts';
import { isValidTimeZone, type ErrorCollector } from '@mom/kernel';

export const CODE_PATTERN = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
export const CODE_RULE = "1-40 chars: A-Z, 0-9, '.', '_', '-'";

export function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

export function checkCode(code: string, errors: ErrorCollector): void {
  if (!CODE_PATTERN.test(code)) errors.add('code', CODE_RULE, 'INVALID_CODE');
}

export function checkTimeZone(field: string, value: string, errors: ErrorCollector): void {
  if (!isValidTimeZone(value)) {
    errors.add(field, `Unknown IANA time zone '${value}'`, 'INVALID_TIME_ZONE');
  }
}

/** Trimmed text or null (empty strings are stored as null). */
export function clean(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export const EMPTY_ADDRESS: AddressView = {
  address_line_1: null,
  address_line_2: null,
  city: null,
  state_or_province: null,
  postal_code: null,
  country_code: null,
};

export function normalizeAddress(address: Address | null | undefined): AddressView {
  if (!address) return { ...EMPTY_ADDRESS };
  const country = clean(address.country_code)?.toUpperCase() ?? null;
  return {
    address_line_1: clean(address.address_line_1),
    address_line_2: clean(address.address_line_2),
    city: clean(address.city),
    state_or_province: clean(address.state_or_province),
    postal_code: clean(address.postal_code),
    country_code: country,
  };
}

/** Columns ↔ address view (repositories). */
export interface AddressColumns {
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  stateOrProvince: string | null;
  postalCode: string | null;
  countryCode: string | null;
}

export function addressFromColumns(row: AddressColumns): AddressView {
  return {
    address_line_1: row.addressLine1,
    address_line_2: row.addressLine2,
    city: row.city,
    state_or_province: row.stateOrProvince,
    postal_code: row.postalCode,
    country_code: row.countryCode,
  };
}

export function addressToColumns(address: AddressView): AddressColumns {
  return {
    addressLine1: address.address_line_1,
    addressLine2: address.address_line_2,
    city: address.city,
    stateOrProvince: address.state_or_province,
    postalCode: address.postal_code,
    countryCode: address.country_code,
  };
}

/** Flat snapshot of an aggregate's editable fields, for audit change sets. */
export type Snapshot = Record<string, unknown>;
