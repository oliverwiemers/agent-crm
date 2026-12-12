export interface Clock { now(): string }

export const systemClock: Clock = {
  now: () => new Date().toISOString(),
};

/** One day in milliseconds. */
export const DAY_MS = 86_400_000;

/** The whole UTC calendar day a time falls on, counted from 1970-01-01. */
export const dayIndex = (iso: string): number => Math.floor(Date.parse(iso) / DAY_MS);

const POINT = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z)?$/;

/** The longest text `utcPoint` accepts: a time with milliseconds, `YYYY-MM-DDTHH:MM:SS.sssZ`. */
export const UTC_POINT_MAX_CHARS = 24;
/** The accepted forms, for a hint or a description. */
export const UTC_POINT_FORMS = 'a UTC date such as 2026-03-01, a time such as 2026-03-01T09:00:00Z, or a time with milliseconds such as 2026-03-01T09:00:00.000Z (the form acrm prints)';

/**
 * A UTC date (`YYYY-MM-DD`; `edge` picks 00:00:00 or 23:59:59), time (`YYYY-MM-DDTHH:MM:SSZ`) or time with exactly three fraction digits
 * (`YYYY-MM-DDTHH:MM:SS.sssZ`, the form acrm prints) as an ISO time with milliseconds. Any other form, and a date or time that does not exist, gives null.
 */
export function utcPoint(text: string, edge: 'start' | 'end'): string | null {
  const m = POINT.exec(text);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi, s] = m[4] === undefined ? (edge === 'start' ? [0, 0, 0] : [23, 59, 59]) : [Number(m[4]), Number(m[5]), Number(m[6])];
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  date.setUTCHours(h!, mi!, s!, m[7] === undefined ? 0 : Number(m[7]));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d || date.getUTCHours() !== h || date.getUTCMinutes() !== mi || date.getUTCSeconds() !== s) return null;
  return date.toISOString();
}
