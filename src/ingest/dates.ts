import type { IsoDate } from '../types.js';

/** Days in month, Gregorian. Pure integer math: no Date objects (CLAUDE.md rule 4). */
function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function isoDate(year: number, month: number, day: number): IsoDate | null {
  if (!Number.isInteger(year) || year < 1900 || year > 2999) return null; // not-a-figure: sanity bounds on a year
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth(year, month)) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** "MM/DD/YYYY" → "YYYY-MM-DD", or null if malformed or not a real date. */
export function parseMdy(text: string): IsoDate | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text.trim());
  if (!m) return null;
  return isoDate(Number(m[3]), Number(m[1]), Number(m[2]));
}

export function isIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m !== null && isoDate(Number(m[1]), Number(m[2]), Number(m[3])) === s;
}

/** Adds `days` (may be negative) to an ISO date, via day-number arithmetic. */
export function addDays(date: IsoDate, days: number): IsoDate {
  return fromDayNumber(toDayNumber(date) + days);
}

/** Days since 0000-03-01 (proleptic Gregorian). Used for date differences. */
export function toDayNumber(date: IsoDate): number {
  const y0 = Number(date.slice(0, 4));
  const m0 = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  const y = m0 <= 2 ? y0 - 1 : y0;
  const m = m0 <= 2 ? m0 + 9 : m0 - 3;
  return 365 * y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) + Math.floor((153 * m + 2) / 5) + d - 1;
}

export function fromDayNumber(n: number): IsoDate {
  let y = Math.floor((10000 * n + 14780) / 3652425); // not-a-figure: Gregorian day-number constants
  let doy = n - (365 * y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400));
  if (doy < 0) {
    y -= 1;
    doy = n - (365 * y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400));
  }
  const mi = Math.floor((100 * doy + 52) / 3060); // not-a-figure: Gregorian day-number constants
  const month = mi < 10 ? mi + 3 : mi - 9;
  const year = y + (mi < 10 ? 0 : 1);
  const day = doy - Math.floor((mi * 306 + 5) / 10) + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function daysBetween(a: IsoDate, b: IsoDate): number {
  return toDayNumber(b) - toDayNumber(a);
}

/** "YYYY-MM" of a date. */
export const monthOf = (date: IsoDate): string => date.slice(0, 7);

/** Adds whole months, clamping the day to the target month's length (Jan 31 + 1 month = Feb 28/29). */
export function addMonths(date: IsoDate, months: number): IsoDate {
  const total = Number(date.slice(0, 4)) * 12 + (Number(date.slice(5, 7)) - 1) + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  const day = Math.min(Number(date.slice(8, 10)), daysInMonth(year, month));
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Every "YYYY-MM" from the month of `from` to the month of `to`, inclusive. */
export function monthsBetween(from: IsoDate, to: IsoDate): string[] {
  const out: string[] = [];
  for (let d = `${monthOf(from)}-01`; monthOf(d) <= monthOf(to); d = addMonths(d, 1)) out.push(monthOf(d));
  return out;
}

/** Calendar year of a YYYY-MM-DD date. */
export function yearOf(date: string): number {
  return Number(date.slice(0, 4));
}

/**
 * The user's calendar date at an instant (the clock gives UTC timestamps). The
 * server runs on the user's machine, so its local time zone is the user's: at
 * 7 pm on December 31 in Vancouver it is already January 1 in UTC, and taking
 * the UTC date would move "this year", the last closed month and the RRSP
 * deadline a day early. A Date is used here only to read the local calendar,
 * never stored (rule 4).
 */
export function localDate(instant: string): IsoDate {
  const t = new Date(instant);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(t.getFullYear())}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
}
