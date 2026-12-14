/**
 * Statistical anomaly flags (doc 02 `find_anomalies`). No judgement: each flag
 * says which statistic tripped and by how much, against the user's own history.
 *
 *   amount_outlier_for_category — robust z-score (median / MAD) of the amount
 *                                  within its category, on a log scale: what
 *                                  people spend is skewed, and on the plain
 *                                  scale every larger restaurant bill trips it.
 *                                  Never a charge below the user's median
 *                                  charge, nor one in a recurring series (its
 *                                  own price is usual; a rise is reported as
 *                                  recurring_amount_jump)
 *   new_merchant_large_amount   — first-ever charge at a merchant, larger than
 *                                  a high percentile of past charges that are
 *                                  not set-price bills: one mortgage
 *                                  payment a month would hide the rest
 *   possible_duplicate_charge   — same account, bank text and amount within a day,
 *                                  unless that exact charge is a habit (a daily
 *                                  coffee): HABIT_DAYS days or more, not a bill
 *   recurring_amount_jump       — a recurring charge whose price went up
 */
import { cleanDescription } from '../categorize/merchants.js';
import { daysBetween } from '../ingest/dates.js';
import { normalizeDescription } from '../ingest/natural-key.js';
import type { DB } from '../store/db.js';
import { statementHoles } from './coverage.js';
import { AMOUNT_TOLERANCE, dataEndByAccount, detectRecurring, DEFAULT_MIN_OCCURRENCES, type RecurringTxn } from './recurring.js';

export type Sensitivity = 'low' | 'medium' | 'high';
export type AnomalyReason = 'amount_outlier_for_category' | 'new_merchant_large_amount' | 'possible_duplicate_charge' | 'recurring_amount_jump';

/** Higher sensitivity flags more: a lower z threshold and a lower percentile. */
export const THRESHOLDS: Record<Sensitivity, { z: number; percentile: number }> = {
  low: { z: 5, percentile: 0.99 },
  medium: { z: 3.5, percentile: 0.95 },
  high: { z: 2.5, percentile: 0.9 },
};
/** Fewer past rows than this and a statistic is not meaningful; no flag is raised. */
export const MIN_HISTORY = 5;
/** Scales MAD to a standard deviation for normal data (Iglewicz & Hoaglin). */
const MAD_SCALE = 0.6745;
const DUPLICATE_WINDOW_DAYS = 1;
/**
 * The same charge on this many different days is a habit, so two in a row say nothing. Not when it is a recurring
 * charge: a monthly bill also repeats, and charged twice is exactly what to flag.
 */
export const HABIT_DAYS = 5;

export interface AnomalyTxn extends RecurringTxn {
  is_transfer: number;
}

export interface Anomaly {
  txn: AnomalyTxn;
  reason: AnomalyReason;
  z_score: number | null;
  category_median_cents: number | null;
  detail: Record<string, unknown>;
}

const medianOf = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
};

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? 0) : Math.round(((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2);
};

/** Nearest-rank percentile of an already ascending array. */
const percentileOfSorted = (s: readonly number[], p: number): number => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] ?? 0;

/** Inserts v into an ascending array, keeping it ascending (binary search + splice). */
const insertSorted = (s: number[], v: number): void => {
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((s[mid] ?? 0) <= v) lo = mid + 1;
    else hi = mid;
  }
  s.splice(lo, 0, v);
};

const keyOf = (t: RecurringTxn): string => t.merchant ?? cleanDescription(t.raw_description);
const round2 = (x: number): number => Math.round(x * 100) / 100;

export function findAnomalies(db: DB, opts: { from: string; to: string; sensitivity: Sensitivity; includeTransfers: boolean }): Anomaly[] {
  const th = THRESHOLDS[opts.sensitivity];
  const all = db
    .prepare(
      `SELECT id, account_id, txn_date, amount_cents, raw_description, merchant, category, is_transfer
       FROM transactions WHERE amount_cents < 0 ${opts.includeTransfers ? '' : 'AND is_transfer = 0'}
       ORDER BY txn_date, id`,
    )
    .all() as AnomalyTxn[];
  const inRange = all.filter((t) => t.txn_date >= opts.from && t.txn_date <= opts.to);
  const out: Anomaly[] = [];
  // Every pass below is linear or n·log n in the history: a few years of data is tens of thousands of rows.
  const key = new Map(all.map((t) => [t.id, keyOf(t)]));
  const k = (t: AnomalyTxn): string => key.get(t.id) ?? keyOf(t);

  // Category statistics over all history (absolute amounts).
  const byCategory = new Map<string, number[]>();
  for (const t of all) {
    if (!t.category) continue;
    const xs = byCategory.get(t.category);
    if (xs) xs.push(-t.amount_cents);
    else byCategory.set(t.category, [-t.amount_cents]);
  }
  const catStats = new Map<string, { median: number; logMedian: number; logMad: number }>();
  for (const [c, xs] of byCategory) {
    if (xs.length < MIN_HISTORY) continue;
    const m = median(xs);
    const logs = xs.map((x) => Math.log(x));
    const logMedian = medianOf(logs);
    catStats.set(c, { median: m, logMedian, logMad: medianOf(logs.map((x) => Math.abs(x - logMedian))) });
  }
  const categoryMedian = (c: string | null): number | null => {
    const s = c === null ? undefined : catStats.get(c);
    return s === undefined ? null : -s.median;
  };

  const series = detectRecurring(all, { minOccurrences: DEFAULT_MIN_OCCURRENCES, dataEnd: dataEndByAccount(db), holes: statementHoles(db) });
  const recurringIds = new Set(series.flatMap((s) => s.member_ids));
  // A bill that varies has no usual price of its own to be judged by, so a high one is still compared with its category.
  const pricedIds = new Set(series.flatMap((s) => (s.amount_varies ? [] : s.member_ids)));
  const medianCharge = median(all.map((t) => -t.amount_cents));

  for (const t of inRange) {
    const s = t.category === null ? undefined : catStats.get(t.category);
    if (!s || s.logMad === 0 || -t.amount_cents < medianCharge || pricedIds.has(t.id)) continue;
    const z = (MAD_SCALE * (Math.log(-t.amount_cents) - s.logMedian)) / s.logMad;
    if (z >= th.z) out.push({ txn: t, reason: 'amount_outlier_for_category', z_score: round2(z), category_median_cents: -s.median, detail: {} });
  }

  // First charge ever at a merchant, larger than the chosen percentile of every earlier charge.
  // `all` and `inRange` are in date order, so "every earlier charge" grows as a sorted prefix. Bills at a set price are
  // compared with only while there are too few others.
  const firstSeen = new Map<string, string>();
  for (const t of all) if (!firstSeen.has(k(t))) firstSeen.set(k(t), t.id);
  const irregular: number[] = [];
  const every: number[] = [];
  let next = 0;
  for (const t of inRange) {
    if (firstSeen.get(k(t)) !== t.id) continue;
    for (let x = all[next]; x !== undefined && x.txn_date < t.txn_date; x = all[++next]) {
      insertSorted(every, -x.amount_cents);
      if (!pricedIds.has(x.id)) insertSorted(irregular, -x.amount_cents);
    }
    const earlier = irregular.length >= MIN_HISTORY ? irregular : every;
    if (earlier.length < MIN_HISTORY) continue;
    const cutoff = percentileOfSorted(earlier, th.percentile);
    if (-t.amount_cents > cutoff) {
      out.push({
        txn: t,
        reason: 'new_merchant_large_amount',
        z_score: null,
        category_median_cents: categoryMedian(t.category),
        detail: { percentile: th.percentile, percentile_amount_cents: -cutoff, history_size: earlier.length },
      });
    }
  }

  // Same account, bank text and amount within a day of an earlier charge. Grouped first, so each charge is compared
  // only with charges that share all three (groups keep `all` order). The text, not the merchant: two branches of a
  // chain, or two orders with their own numbers, are two purchases.
  const dupKey = (t: AnomalyTxn): string => JSON.stringify([t.account_id, t.amount_cents, normalizeDescription(t.raw_description)]);
  const groups = new Map<string, AnomalyTxn[]>();
  for (const t of all) {
    const g = dupKey(t);
    const list = groups.get(g);
    if (list) list.push(t);
    else groups.set(g, [t]);
  }
  for (const t of inRange) {
    const same = groups.get(dupKey(t)) ?? [];
    if (new Set(same.map((x) => x.txn_date)).size >= HABIT_DAYS && !same.some((x) => recurringIds.has(x.id))) continue;
    const dup = same.find(
      (x) =>
        x.id !== t.id &&
        (x.txn_date < t.txn_date || (x.txn_date === t.txn_date && x.id < t.id)) &&
        daysBetween(x.txn_date, t.txn_date) <= DUPLICATE_WINDOW_DAYS,
    );
    if (dup) {
      out.push({
        txn: t,
        reason: 'possible_duplicate_charge',
        z_score: null,
        category_median_cents: categoryMedian(t.category),
        detail: { duplicate_of_id: dup.id, duplicate_of_date: dup.txn_date },
      });
    }
  }

  // A recurring series whose price rose (beyond rounding noise) inside the range.
  const byId = new Map(all.map((t) => [t.id, t]));
  for (const s of series) {
    for (const ch of s.amount_changes) {
      if (ch.date < opts.from || ch.date > opts.to) continue;
      if (-ch.to_cents <= -ch.from_cents * (1 + AMOUNT_TOLERANCE)) continue;
      const txn = s.member_ids.map((id) => byId.get(id)).find((m) => m?.txn_date === ch.date);
      if (!txn) continue;
      out.push({
        txn,
        reason: 'recurring_amount_jump',
        z_score: null,
        category_median_cents: categoryMedian(txn.category),
        detail: { cadence: s.cadence, from_cents: ch.from_cents, to_cents: ch.to_cents, change_cents: ch.to_cents - ch.from_cents },
      });
    }
  }

  return out.sort((a, b) => b.txn.txn_date.localeCompare(a.txn.txn_date) || a.txn.id.localeCompare(b.txn.id) || a.reason.localeCompare(b.reason));
}
