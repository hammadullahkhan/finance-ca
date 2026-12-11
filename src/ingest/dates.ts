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

/** "11/03/2026", "11-03-2026", "11/3/26": day and month in either order, a two-digit year is 20YY. */
const SLASH_DATE = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4}|\d{2})$/;
const yearOf2or4 = (y: string): number => (y.length === 2 ? 2000 + Number(y) : Number(y)); // not-a-figure: century of a two-digit year

/** "DD/MM/YYYY" → "YYYY-MM-DD", or null if malformed or not a real date. */
export function parseDmy(text: string): IsoDate | null {
  const m = SLASH_DATE.exec(text.trim());
  if (!m) return null;
  return isoDate(yearOf2or4(m[4] ?? ''), Number(m[3]), Number(m[1]));
}

const MONTHS: Readonly<Record<string, number>> = {
  jan: 1, janv: 1, feb: 2, fev: 2, fevr: 2, mar: 3, mars: 3, apr: 4, avr: 4, may: 5, mai: 5, jun: 6, juin: 6,
  jul: 7, juil: 7, aug: 8, aou: 8, aout: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  january: 1, janvier: 1, february: 2, fevrier: 2, march: 3, april: 4, avril: 4, june: 6, july: 7, juillet: 7,
  august: 8, september: 9, septembre: 9, october: 10, octobre: 10, november: 11, novembre: 11, december: 12, decembre: 12,
}; // not-a-figure: month numbers

const monthNumber = (name: string): number | undefined => MONTHS[name.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')];

/**
 * A date as a bank export prints it, or as Excel rewrites it on saving: year
 * first ("2026-11-03", "2026/11/3"), a named month, English or French, short or
 * full ("03-Nov-26", "3 nov. 2026", "3 novembre 2026", "Nov 3, 2026",
 * "November 3, 2026"), or day and month as numbers ("11/03/2026",
 * "11-03-2026", "11/3/26") in the file's order. A two-digit year is 20YY. All
 * but the last are unambiguous whatever the file's order. Dotted dates
 * ("03.11.2026") are not Canadian and are refused.
 */
export function parseExportDate(text: string, order: 'mdy' | 'dmy'): IsoDate | null {
  const t = text.trim();
  const yearFirst = /^(\d{4})([/-])(\d{1,2})\2(\d{1,2})$/.exec(t);
  if (yearFirst) return isoDate(Number(yearFirst[1]), Number(yearFirst[3]), Number(yearFirst[4]));
  const dayName = /^(\d{1,2})[- ]([A-Za-zÀ-ÿ]{3,9})\.?[- ](\d{2}|\d{4})$/.exec(t);
  if (dayName) {
    const month = monthNumber(dayName[2] ?? '');
    return month === undefined ? null : isoDate(yearOf2or4(dayName[3] ?? ''), month, Number(dayName[1]));
  }
  const nameDay = /^([A-Za-zÀ-ÿ]{3,9})\.? (\d{1,2}),? (\d{4})$/.exec(t.replace(/\s+/g, ' '));
  if (nameDay) {
    const month = monthNumber(nameDay[1] ?? '');
    return month === undefined ? null : isoDate(Number(nameDay[3]), month, Number(nameDay[2]));
  }
  return order === 'dmy' ? parseDmy(t) : parseMdy(t);
}

/** For sniffing only: a date in any form parseExportDate reads, slash dates in either order. */
export const parseExportDateEither = (text: string): IsoDate | null => parseExportDate(text, 'mdy') ?? parseExportDate(text, 'dmy');

/** For sniffing only: a slash date in either order. */
export const parseSlashDateEither = (text: string): IsoDate | null => parseMdy(text) ?? parseDmy(text);

export interface SlashDateReading {
  order: 'mdy' | 'dmy' | 'mixed';
  /** numbers: some number above 12 decided it; sequence: only one reading keeps the rows in date order; assumed: neither decided. */
  basis: 'numbers' | 'sequence' | 'assumed';
}

/**
 * The order of a file's slash dates, decided from all of them at once. English
 * exports write month/day, French ones often day/month, and a date with both
 * numbers at most 12 reads either way: read row by row, a day-first file would
 * have every early-month date silently swapped (03/11 → March 11) and the rest
 * refused. Only dates valid in some order count. A first number above 12 means
 * day-first, a second above 12 month-first, both an inconsistent file. If no
 * number decides, exports are sorted by date, so the reading that keeps the
 * rows in order wins; if neither or both do, month/day is assumed.
 */
export function slashDateOrder(texts: readonly string[]): SlashDateReading {
  const valid = texts.map((t) => t.trim()).filter((t) => parseSlashDateEither(t) !== null);
  let firstOver = false;
  let secondOver = false;
  for (const t of valid) {
    const m = SLASH_DATE.exec(t);
    if (!m) continue;
    if (Number(m[1]) > 12) firstOver = true; // not-a-figure: months in a year
    if (Number(m[3]) > 12) secondOver = true; // not-a-figure: months in a year
  }
  if (firstOver && secondOver) return { order: 'mixed', basis: 'numbers' };
  if (firstOver) return { order: 'dmy', basis: 'numbers' };
  if (secondOver) return { order: 'mdy', basis: 'numbers' };
  const sorted = (ds: (IsoDate | null)[]): boolean => {
    const xs = ds.filter((d): d is IsoDate => d !== null);
    const up = xs.every((d, i) => i === 0 || d >= (xs[i - 1] ?? d));
    const down = xs.every((d, i) => i === 0 || d <= (xs[i - 1] ?? d));
    return up || down;
  };
  const mdySorted = sorted(valid.map(parseMdy));
  const dmySorted = sorted(valid.map(parseDmy));
  if (mdySorted && !dmySorted) return { order: 'mdy', basis: 'sequence' };
  if (dmySorted && !mdySorted) return { order: 'dmy', basis: 'sequence' };
  const matters = valid.some((t) => parseMdy(t) !== parseDmy(t));
  return { order: 'mdy', basis: matters && !mdySorted ? 'assumed' : 'sequence' };
}

/** Warning for a reading that was not plain month/day decided by the numbers, or null. */
export function dateOrderWarning(r: SlashDateReading): { code: string; message: string } | null {
  if (r.order === 'dmy') {
    return { code: 'day_first_dates', message: r.basis === 'numbers' ? 'Dates were read as day/month/year: some first numbers are above 12.' : 'Dates were read as day/month/year: only that reading keeps the rows in date order.' };
  }
  if (r.basis === 'assumed') {
    return { code: 'date_order_assumed', message: 'Neither month/day nor day/month order could be confirmed from the dates, so month/day/year was assumed. If the file is day/month/year, its dates are wrong.' };
  }
  return null;
}

/** "MM/DD/YYYY" → "YYYY-MM-DD", or null if malformed or not a real date. */
export function parseMdy(text: string): IsoDate | null {
  const m = SLASH_DATE.exec(text.trim());
  if (!m) return null;
  return isoDate(yearOf2or4(m[4] ?? ''), Number(m[1]), Number(m[3]));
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
