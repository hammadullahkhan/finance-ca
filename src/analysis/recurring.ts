/**
 * Recurring-charge detection (doc 02 `get_recurring_charges`).
 *
 * Groups money-out rows by merchant, then looks for a regular interval:
 *   1. the whole merchant group as one series, allowing price changes
 *      ("runs" of similar amounts, each run but the last at least two long);
 *   2. otherwise, as one series whose amount varies (electricity), when its
 *      dates alone are regular enough to say so;
 *   3. otherwise, each cluster of similar amounts on its own (Amazon Prime
 *      inside a stream of irregular Amazon purchases).
 *
 * "Active" is judged against the last date the account has data for, never
 * the clock, so an old export does not make everything look cancelled.
 */
import { cleanDescription } from '../categorize/merchants.js';
import { addDays, addMonths, daysBetween } from '../ingest/dates.js';
import { prorate, sumCents } from '../money.js';
import type { DB } from '../store/db.js';
import type { Clock } from '../store/db.js';
import { sha256 } from '../ingest/natural-key.js';
import { statementHoles, type Days } from './coverage.js';

export type Cadence = 'weekly' | 'biweekly' | 'semi_monthly' | 'monthly' | 'bimonthly' | 'quarterly' | 'semi_annual' | 'annual';

/** Interval ranges in days, nominal length, and occurrences per year. */
interface CadenceRange {
  cadence: Cadence;
  min: number;
  max: number;
  nominal: number;
  perYear: number;
}

/** Twice a month (the 1st and the 16th): its gaps of 13 to 16 days are told from every two weeks by their average. */
const SEMI_MONTHLY: CadenceRange = { cadence: 'semi_monthly', min: 13, max: 17, nominal: 15, perYear: 24 };
/** Between an average gap of 14.0 days (biweekly) and 15.2 (twice a month), from this many gaps on. */
const SEMI_MONTHLY_MEAN_GAP = 14.6;
const SEMI_MONTHLY_MIN_GAPS = 3;

export const CADENCES: readonly CadenceRange[] = [
  { cadence: 'weekly', min: 6, max: 8, nominal: 7, perYear: 52 },
  { cadence: 'biweekly', min: 13, max: 16, nominal: 14, perYear: 26 },
  { cadence: 'monthly', min: 27, max: 33, nominal: 30, perYear: 12 },
  { cadence: 'bimonthly', min: 57, max: 65, nominal: 61, perYear: 6 },
  { cadence: 'quarterly', min: 85, max: 95, nominal: 91, perYear: 4 },
  { cadence: 'semi_annual', min: 175, max: 190, nominal: 182, perYear: 2 },
  { cadence: 'annual', min: 355, max: 375, nominal: 365, perYear: 1 },
];

/** Two amounts are "the same price" within this relative tolerance. */
export const AMOUNT_TOLERANCE = 0.03;
/** Share of intervals that must fit the cadence (one missed or late charge is tolerated). */
const REGULAR_SHARE = 2 / 3;
/**
 * Amounts that vary say nothing, so the dates must say it all: at least this many charges, monthly or rarer, and every
 * interval fitting. The range is this many days wider each way: a bill is due so long after a meter reading, not on a date.
 */
const VARYING_MIN_CHARGES = 4;
const VARYING_SLACK_DAYS = 3;
/** A charge "on the same day of the month" may move this far around weekends and holidays. */
const SAME_DAY_SLACK = 3;
/** Cents by which one price can differ between bills: a yearly amount split in twelve, tax rounding. */
const PRICE_ROUNDING = 2;
/** Overdue by more than this many cadences ⇒ appears_active = false. */
const OVERDUE_CADENCES = 1.5;

export interface RecurringTxn {
  id: string;
  account_id: string;
  txn_date: string;
  amount_cents: number;
  raw_description: string;
  merchant: string | null;
  category: string | null;
}

export interface RecurringSeries {
  recurring_id: string;
  merchant: string;
  category: string | null;
  account_ids: string[];
  cadence: Cadence;
  occurrences: number;
  typical_amount_cents: number;
  first_seen: string;
  last_seen: string;
  amount_changes: { date: string; from_cents: number; to_cents: number }[];
  appears_active: boolean;
  /** Days from last_seen to the last date the account has data for. */
  days_since_last_seen: number;
  /** last_seen plus one interval, on the series' usual day of the month for monthly and rarer; null when not active. */
  next_expected_date: string | null;
  annualized_cost_cents: number;
  /** A regular bill with a different amount each time: the typical amount is the median, the yearly cost the average. */
  amount_varies: boolean;
  /** Ended as a series, yet the same merchant charged again afterwards, at another price or interval. */
  later_charges: { txn_count: number; last_date: string; last_amount_cents: number } | null;
  member_ids: string[];
}

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? 0) : Math.round(((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2);
};

const similar = (a: number, b: number): boolean => Math.abs(a - b) <= AMOUNT_TOLERANCE * Math.max(Math.abs(a), Math.abs(b));

function cadenceOf(txns: readonly RecurringTxn[], holes: ReadonlyMap<string, readonly Days[]>, varying = false): CadenceRange | undefined {
  const gaps: number[] = [];
  /** Gaps with a missing statement inside: charges made there are not seen, so their length is not the interval. */
  const unsure: number[] = [];
  for (let i = 1; i < txns.length; i++) {
    const a = txns[i - 1];
    const b = txns[i];
    if (!a || !b) continue;
    const hidden = [a.account_id, b.account_id].some((id) => holes.get(id)?.some((h) => h.from > a.txn_date && h.to < b.txn_date));
    (hidden ? unsure : gaps).push(daysBetween(a.txn_date, b.txn_date));
  }
  if (gaps.length < (varying ? VARYING_MIN_CHARGES - 1 : 1)) return undefined;
  const m = median(gaps);
  let c = CADENCES.find((k) => m >= k.min && m <= k.max);
  if (!c) return undefined;
  if (c.cadence === 'biweekly') {
    const single = gaps.filter((g) => g >= SEMI_MONTHLY.min && g <= SEMI_MONTHLY.max);
    if (single.length >= SEMI_MONTHLY_MIN_GAPS && single.reduce((s, g) => s + g, 0) / single.length >= SEMI_MONTHLY_MEAN_GAP) c = SEMI_MONTHLY;
  }
  // One short gap beside missing statements is two visits, not a habit: a weekly charge would show more of them.
  if (unsure.length > 0 && gaps.length < 2 && c.nominal <= SEMI_MONTHLY.nominal) return undefined;
  if (varying && c.nominal < SEMI_MONTHLY.nominal * 2) return undefined;
  const slack = varying ? VARYING_SLACK_DAYS : 0;
  const min = c.min - slack;
  const max = c.max + slack;
  // A missed charge doubles one gap; tolerate it, but not irregular spending.
  const fitting = gaps.filter((g) => (g >= min && g <= max) || (g >= 2 * min && g <= 2 * max)).length;
  // Across a missing statement, any whole number of intervals fits.
  const whole = unsure.filter((g) => Math.ceil(g / max) <= Math.floor(g / min)).length;
  return (fitting + whole) / (gaps.length + unsure.length) >= (varying ? 1 : REGULAR_SHARE) ? c : undefined;
}

/**
 * A few similar amounts among many other purchases at one shop can fall a month apart by chance (a tank of gas, a
 * coffee order), and the more visits, the likelier. A subscription there also has one exact price, or one day of the month.
 */
function standsOut(cluster: readonly RecurringTxn[], chargeDays: number, c: CadenceRange): boolean {
  if (cluster.length * 2 >= chargeDays) return true;
  const typical = median(cluster.map((t) => t.amount_cents));
  if (cluster.filter((t) => Math.abs(t.amount_cents - typical) <= PRICE_ROUNDING).length / cluster.length >= REGULAR_SHARE) return true;
  const first = cluster[0];
  if (!first || cluster.length < VARYING_MIN_CHARGES || c.nominal < SEMI_MONTHLY.nominal * 2) return false;
  return cluster.every((t) => {
    const months = Math.round(daysBetween(first.txn_date, t.txn_date) / (365 / 12));
    return Math.abs(daysBetween(addMonths(first.txn_date, months), t.txn_date)) <= SAME_DAY_SLACK;
  });
}

/** Consecutive runs of similar amounts. */
function runsOf(txns: readonly RecurringTxn[]): RecurringTxn[][] {
  const runs: RecurringTxn[][] = [];
  for (const t of txns) {
    const last = runs[runs.length - 1];
    const ref = last?.[last.length - 1];
    if (last && ref && similar(ref.amount_cents, t.amount_cents)) last.push(t);
    else runs.push([t]);
  }
  return runs;
}

function clustersOf(txns: readonly RecurringTxn[]): RecurringTxn[][] {
  const clusters: { ref: number; members: RecurringTxn[] }[] = [];
  for (const t of [...txns].sort((a, b) => a.amount_cents - b.amount_cents)) {
    const c = clusters.find((k) => similar(k.ref, t.amount_cents));
    if (c) c.members.push(t);
    else clusters.push({ ref: t.amount_cents, members: [t] });
  }
  return clusters.map((c) => c.members.sort((a, b) => a.txn_date.localeCompare(b.txn_date) || a.id.localeCompare(b.id)));
}

function byDay(txns: readonly RecurringTxn[]): RecurringTxn[][] {
  const days: RecurringTxn[][] = [];
  for (const t of txns) {
    const day = days[days.length - 1];
    if (day?.[0]?.txn_date === t.txn_date) day.push(t);
    else days.push([t]);
  }
  return days;
}

/**
 * One charge per day (a same-day duplicate is a find_anomalies matter, not a second occurrence): of several, the one
 * priced like the charge before it, else like one on the next day, so a purchase beside a bill does not replace it.
 */
function onePerDay(days: readonly RecurringTxn[][]): RecurringTxn[] {
  const out: RecurringTxn[] = [];
  days.forEach((day, i) => {
    const prev = out[out.length - 1];
    const pick =
      day.find((t) => prev !== undefined && similar(prev.amount_cents, t.amount_cents)) ??
      day.find((t) => days[i + 1]?.some((n) => similar(n.amount_cents, t.amount_cents))) ??
      day[0];
    if (pick) out.push(pick);
  });
  return out;
}

/** Intervals that `minOccurrences` charges cannot show within the lookback window. */
export const cadencesOutsideWindow = (lookbackMonths: number, minOccurrences: number): Cadence[] =>
  CADENCES.filter((c) => (12 / c.perYear) * (minOccurrences - 1) >= lookbackMonths).map((c) => c.cadence);

export interface DetectOptions {
  minOccurrences: number;
  /** Last date with data per account. */
  dataEnd: ReadonlyMap<string, string>;
  /** Stretches per account that a missing statement could fill (statementHoles). */
  holes?: ReadonlyMap<string, readonly Days[]>;
  /** Money out (charges, the default) or money in (pay, benefits). */
  direction?: 'out' | 'in';
}

export function detectRecurring(txns: readonly RecurringTxn[], opts: DetectOptions): RecurringSeries[] {
  const groups = new Map<string, RecurringTxn[]>();
  for (const t of txns) {
    if (opts.direction === 'in' ? t.amount_cents <= 0 : t.amount_cents >= 0) continue;
    const key = t.merchant ?? cleanDescription(t.raw_description);
    if (key === '') continue;
    const g = groups.get(key) ?? [];
    g.push(t);
    groups.set(key, g);
  }

  const holes = opts.holes ?? new Map<string, readonly Days[]>();
  const out: RecurringSeries[] = [];
  for (const [merchant, all] of groups) {
    const days = byDay([...all].sort((a, b) => a.txn_date.localeCompare(b.txn_date) || a.id.localeCompare(b.id)));
    const sorted = onePerDay(days);
    if (sorted.length < opts.minOccurrences) continue;

    const runs = runsOf(sorted);
    const wholeIsSeries = runs.every((r, i) => i === runs.length - 1 || r.length >= 2);
    const wholeCadence = wholeIsSeries ? cadenceOf(sorted, holes) : undefined;
    const candidates: { members: RecurringTxn[]; runs: RecurringTxn[][]; c: CadenceRange; varies?: boolean }[] = [];
    // Different prices on the same day, time after time, are separate charges (two policies, two phone lines).
    const several = days.filter((d) => d.some((t) => !similar(t.amount_cents, d[0]?.amount_cents ?? 0))).length >= opts.minOccurrences;
    const varyingCadence = wholeCadence || several ? undefined : cadenceOf(sorted, holes, true);
    if (varyingCadence) candidates.push({ members: sorted, runs: [sorted], c: varyingCadence, varies: true });
    else if (!wholeCadence || several) {
      for (const group of clustersOf(days.flat())) {
        const cluster = onePerDay(byDay(group));
        if (cluster.length < opts.minOccurrences) continue;
        const c = cadenceOf(cluster, holes);
        if (c && standsOut(cluster, days.length, c)) candidates.push({ members: cluster, runs: [cluster], c });
      }
    }
    if (wholeCadence && candidates.length === 0) candidates.push({ members: sorted, runs, c: wholeCadence });

    const inSeries = new Set(candidates.flatMap((k) => k.members.map((t) => t.id)));
    for (const { members, runs: rs, c, varies = false } of candidates) {
      const first = members[0];
      const last = members[members.length - 1];
      const lastRun = rs[rs.length - 1];
      if (!first || !last || !lastRun) continue;
      const typical = median(lastRun.map((t) => t.amount_cents));
      const changes = rs.slice(1).map((r, i) => ({
        date: r[0]?.txn_date ?? '',
        from_cents: median((rs[i] ?? []).map((t) => t.amount_cents)),
        to_cents: median(r.map((t) => t.amount_cents)),
      }));
      const end = opts.dataEnd.get(last.account_id) ?? last.txn_date;
      const since = daysBetween(last.txn_date, end);
      const active = since <= OVERDUE_CADENCES * c.nominal;
      const later = active ? [] : days.flat().filter((t) => t.txn_date > last.txn_date && !inSeries.has(t.id));
      const latest = later[later.length - 1];
      // The most common category among members (user may have recategorized some).
      const cats = new Map<string, number>();
      for (const m of members) if (m.category) cats.set(m.category, (cats.get(m.category) ?? 0) + 1);
      const category = [...cats.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      out.push({
        recurring_id: `rc_${sha256(`${merchant}|${c.cadence}|${first.id}`).slice(0, 12)}`,
        merchant,
        category,
        account_ids: [...new Set(members.map((m) => m.account_id))].sort(),
        cadence: c.cadence,
        occurrences: members.length,
        typical_amount_cents: typical,
        first_seen: first.txn_date,
        last_seen: last.txn_date,
        amount_changes: changes,
        appears_active: active,
        days_since_last_seen: since,
        next_expected_date: active ? nextExpected(c.cadence, members.map((m) => m.txn_date), last.txn_date) : null,
        annualized_cost_cents: varies ? prorate(sumCents(members.map((t) => t.amount_cents)), c.perYear, members.length) : typical * c.perYear,
        amount_varies: varies,
        later_charges: latest ? { txn_count: later.length, last_date: latest.txn_date, last_amount_cents: latest.amount_cents } : null,
        member_ids: members.map((m) => m.id),
      });
    }
  }
  return out.sort((a, b) => a.annualized_cost_cents - b.annualized_cost_cents || a.merchant.localeCompare(b.merchant));
}

/** Months per interval for the cadences a calendar month measures. */
const MONTHS: Partial<Record<Cadence, number>> = { monthly: 1, bimonthly: 2, quarterly: 3, semi_annual: 6, annual: 12 }; // not-a-figure: months per cadence

/**
 * The date one interval after `last`. A monthly charge keeps its usual day (the most frequent among `dates`, the later
 * one on a tie), so one on the 31st that fell on Feb 28 is next expected on Mar 31, not Mar 28. A semi-monthly
 * one alternates between its usual day in each half of the month (the 15th and the last day, say).
 */
export function nextExpected(cadence: Cadence, dates: readonly string[], last: string): string {
  if (cadence === 'semi_monthly') return nextSemiMonthly(dates, last);
  const months = MONTHS[cadence];
  const range = CADENCES.find((c) => c.cadence === cadence) ?? SEMI_MONTHLY;
  if (months === undefined) return addDays(last, range.nominal);
  const day = usualDay(dates.map((d) => Number(d.slice(8, 10)))) ?? Number(last.slice(8, 10));
  const month = addMonths(`${last.slice(0, 8)}01`, months);
  return `${month.slice(0, 8)}${String(Math.min(day, daysIn(month))).padStart(2, '0')}`;
}

/** The most frequent day of the month among `days`, the later one on a tie. */
const usualDay = (days: readonly number[]): number | undefined => {
  const counts = new Map<number, number>();
  for (const d of days) counts.set(d, (counts.get(d) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0];
};

function nextSemiMonthly(dates: readonly string[], last: string): string {
  const days = dates.map((d) => Number(d.slice(8, 10)));
  const early = usualDay(days.filter((d) => d <= 15)); // not-a-figure: middle of the month
  const late = usualDay(days.filter((d) => d > 15)); // not-a-figure: middle of the month
  if (early === undefined || late === undefined) return addDays(last, SEMI_MONTHLY.nominal);
  const month = `${last.slice(0, 8)}01`;
  const day = (m: string, d: number): string => `${m.slice(0, 8)}${String(Math.min(d, daysIn(m))).padStart(2, '0')}`;
  return Number(last.slice(8, 10)) <= 15 ? day(month, late) : day(addMonths(month, 1), early); // not-a-figure: middle of the month
}

const daysIn = (monthStart: string): number => Number(addDays(addMonths(monthStart, 1), -1).slice(8, 10));

/** Last transaction date per account: "now" for activity purposes. */
export function dataEndByAccount(db: DB): Map<string, string> {
  const rows = db.prepare(`SELECT account_id, MAX(txn_date) AS d FROM transactions GROUP BY account_id`).all() as { account_id: string; d: string }[];
  return new Map(rows.map((r) => [r.account_id, r.d]));
}

export function loadRecurringCandidates(db: DB, opts: { lookbackMonths: number; includeTransfers: boolean; direction?: 'out' | 'in' }): RecurringTxn[] {
  const maxRow = db.prepare(`SELECT MAX(txn_date) AS d FROM transactions`).get() as { d: string | null };
  if (maxRow.d === null) return [];
  const since = addMonths(maxRow.d, -opts.lookbackMonths);
  return db
    .prepare(
      `SELECT id, account_id, txn_date, amount_cents, raw_description, merchant, category
       FROM transactions WHERE txn_date > ? AND amount_cents ${opts.direction === 'in' ? '>' : '<'} 0 ${opts.includeTransfers ? '' : 'AND is_transfer = 0'}`,
    )
    .all(since) as RecurringTxn[];
}

/** Default parameters used for the stored set (which feeds `is_recurring` on transactions). */
export const DEFAULT_LOOKBACK_MONTHS = 12;
export const DEFAULT_MIN_OCCURRENCES = 3;

/** Rebuilds recurring_charges / recurring_members with default parameters. Called after every write. */
export function refreshRecurring(db: DB, clock: Clock): void {
  const series = detectRecurring(loadRecurringCandidates(db, { lookbackMonths: DEFAULT_LOOKBACK_MONTHS, includeTransfers: false }), {
    minOccurrences: DEFAULT_MIN_OCCURRENCES,
    dataEnd: dataEndByAccount(db),
    holes: statementHoles(db),
  });
  const now = clock();
  const insert = db.prepare(
    `INSERT INTO recurring_charges (recurring_id, merchant, category, cadence, typical_amount_cents, first_seen, last_seen,
       occurrences, appears_active, detected_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  const member = db.prepare(`INSERT OR IGNORE INTO recurring_members (recurring_id, transaction_id) VALUES (?, ?)`);
  db.transaction(() => {
    db.prepare(`DELETE FROM recurring_charges`).run();
    for (const s of series) {
      insert.run(s.recurring_id, s.merchant, s.category, s.cadence, s.typical_amount_cents, s.first_seen, s.last_seen, s.occurrences, s.appears_active ? 1 : 0, now);
      for (const id of s.member_ids) member.run(s.recurring_id, id);
    }
  }).immediate();
}
