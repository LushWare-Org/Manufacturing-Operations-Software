/**
 * Display preferences from the user's profile: `locale` (date and number
 * formats) and `preferences.color_scheme`. Stored server-side so they follow
 * the user across devices; applied by <ProfilePreferences /> in the shell.
 */
import type { Profile } from '@mom/contracts';

export type ColorSchemePreference = 'auto' | 'light' | 'dark';

/** Languages offered in the profile; codes match the profile `locale` rule (`en`, `en-GB`). */
export const LOCALES = ['en', 'en-GB', 'en-US', 'de', 'fr', 'es', 'it', 'nl', 'pt', 'pl', 'sv'];

export function localeLabel(code: string): string {
  try {
    return new Intl.DisplayNames([code], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

let displayLocale: string | undefined;

/** Locale used by formatDateTime/qty; undefined = browser default. */
export function getDisplayLocale(): string | undefined {
  return displayLocale;
}

export function setDisplayLocale(locale: string | undefined): void {
  displayLocale =
    locale && Intl.DateTimeFormat.supportedLocalesOf([locale]).length ? locale : undefined;
}

export function colorSchemeOf(profile: Pick<Profile, 'preferences'>): ColorSchemePreference {
  const value = profile.preferences['color_scheme'];
  return value === 'light' || value === 'dark' ? value : 'auto';
}
