/** Glue between server problem documents and React Hook Form. */
import type { FieldValues, Path, UseFormSetError } from 'react-hook-form';
import { notifications } from '@mantine/notifications';
import { ApiError, describeError } from '../api/client';

/**
 * Put server-side violations on the matching form fields. Violations for fields
 * the form does not show (and any other error) become a notification.
 */
export function applyServerErrors<T extends FieldValues>(
  error: unknown,
  setError: UseFormSetError<T>,
  fields: readonly string[],
): void {
  if (error instanceof ApiError && error.violations.length > 0) {
    const unmatched = error.violations.filter((v) => !fields.includes(v.field));
    for (const v of error.violations) {
      if (fields.includes(v.field))
        setError(v.field as Path<T>, { type: v.code, message: v.message });
    }
    if (unmatched.length) notifyError(unmatched.map((v) => v.message).join(' · '));
    return;
  }
  if (error instanceof ApiError && error.code.endsWith('_CODE_EXISTS') && fields.includes('code')) {
    setError('code' as Path<T>, { type: error.code, message: error.message });
    return;
  }
  notifyError(describeError(error));
}

export function notifyError(message: string): void {
  notifications.show({ color: 'red', title: 'Not saved', message });
}

export function notifySuccess(message: string): void {
  notifications.show({ color: 'teal', message });
}

/** '' → undefined, so optional inputs are omitted instead of sent empty. */
export const blankToUndefined = (value: string | undefined | null) =>
  value === undefined || value === null || value.trim() === '' ? undefined : value.trim();

/**
 * For forms without React Hook Form: server violations on `fields` as a field → message
 * map; anything else (other fields, other errors) becomes a notification.
 */
export function fieldErrors(error: unknown, fields: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {};
  if (error instanceof ApiError && error.violations.length > 0) {
    const unmatched = error.violations.filter((v) => !fields.includes(v.field));
    for (const v of error.violations) if (fields.includes(v.field)) result[v.field] = v.message;
    if (unmatched.length) notifyError(unmatched.map((v) => v.message).join(' · '));
    return result;
  }
  notifyError(describeError(error));
  return result;
}
