/**
 * Recurring-charge detection (doc 02 `get_recurring_charges`).
 *
 * Groups money-out rows by merchant, then looks for a regular interval:
 *   1. the whole merchant group as one series, allowing price changes
 *      ("runs" of similar amounts, each run but the last at least two long);
 *   2. otherwise, each cluster of similar amounts on its own (Amazon Prime
 *      inside a stream of irregular Amazon purchases).
 *
 * "Active" is judged against the last date the account has data for, never
 * the clock, so an old export does not make everything look cancelled.
 */
import { cleanDescription } from '../categorize/merchants.js';
import { addMonths, daysBetween } from '../ingest/dates.js';
import type { DB } from '../store/db.js';
import type { Clock } from '../store/db.js';
import { sha256 } from '../ingest/natural-key.js';

export type Cadence = 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'annual';

/** Interval ranges in days, nominal length, and occurrences per year. */
export const CADENCES: readonly { cadence: Cadence; min: number; max: number; nominal: number; perYear: number }[] = [
  { cadence: 'weekly', min: 6, max: 8, nominal: 7, perYear: 52 },
  { cadence: 'biweekly', min: 13, max: 16, nominal: 14, perYear: 26 },
  { cadence: 'monthly', min: 27, max: 33, nominal: 30, perYear: 12 },
  { cadence: 'quarterly', min: 85, max: 95, nominal: 91, perYear: 4 },
  { cadence: 'annual', min: 355, max: 375, nominal: 365, perYear: 1 },
];

/** Two amounts are "the same price" within this relative tolerance. */
export const AMOUNT_TOLERANCE = 0.03;
/** Share of intervals that must fit the cadence (one missed or late charge is tolerated). */
const REGULAR_SHARE = 2 / 3;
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
  annualized_cost_cents: number;
  member_ids: string[];
}

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? 0) : Math.round(((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2);
};

const similar = (a: number, b: number): boolean => Math.abs(a - b) <= AMOUNT_TOLERANCE * Math.max(Math.abs(a), Math.abs(b));

function cadenceOf(dates: readonly string[]): (typeof CADENCES)[number] | undefined {
  if (dates.length < 2) return undefined;
  const gaps: number[] = [];
  for (let i = 1; i < dates.length; i++) gaps.push(daysBetween(dates[i - 1] ?? '', dates[i] ?? ''));
  const m = median(gaps);
  const c = CADENCES.find((k) => m >= k.min && m <= k.max);
  if (!c) return undefined;
  // A missed charge doubles one gap; tolerate it, but not irregular spending.
  const fitting = gaps.filter((g) => (g >= c.min && g <= c.max) || (g >= 2 * c.min && g <= 2 * c.max)).length;
  return fitting / gaps.length >= REGULAR_SHARE ? c : undefined;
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

/** Keeps one charge per day (a same-day duplicate is a find_anomalies matter, not a second occurrence). */
const onePerDay = (txns: readonly RecurringTxn[]): RecurringTxn[] => txns.filter((t, i) => i === 0 || txns[i - 1]?.txn_date !== t.txn_date);

export interface DetectOptions {
  minOccurrences: number;
  /** Last date with data per account. */
  dataEnd: ReadonlyMap<string, string>;
}

export function detectRecurring(txns: readonly RecurringTxn[], opts: DetectOptions): RecurringSeries[] {
  const groups = new Map<string, RecurringTxn[]>();
  for (const t of txns) {
    if (t.amount_cents >= 0) continue;
    const key = t.merchant ?? cleanDescription(t.raw_description);
    if (key === '') continue;
    const g = groups.get(key) ?? [];
    g.push(t);
    groups.set(key, g);
  }

  const out: RecurringSeries[] = [];
  for (const [merchant, all] of groups) {
    const sorted = onePerDay([...all].sort((a, b) => a.txn_date.localeCompare(b.txn_date) || a.id.localeCompare(b.id)));
    if (sorted.length < opts.minOccurrences) continue;

    const runs = runsOf(sorted);
    const wholeIsSeries = runs.every((r, i) => i === runs.length - 1 || r.length >= 2);
    const wholeCadence = wholeIsSeries ? cadenceOf(sorted.map((t) => t.txn_date)) : undefined;
    const candidates: { members: RecurringTxn[]; runs: RecurringTxn[][]; c: (typeof CADENCES)[number] }[] = [];
    if (wholeCadence) candidates.push({ members: sorted, runs, c: wholeCadence });
    else {
      for (const cluster of clustersOf(sorted)) {
        if (cluster.length < opts.minOccurrences) continue;
        const c = cadenceOf(cluster.map((t) => t.txn_date));
        if (c) candidates.push({ members: cluster, runs: [cluster], c });
      }
    }

    for (const { members, runs: rs, c } of candidates) {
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
        appears_active: since <= OVERDUE_CADENCES * c.nominal,
        days_since_last_seen: since,
        annualized_cost_cents: typical * c.perYear,
        member_ids: members.map((m) => m.id),
      });
    }
  }
  return out.sort((a, b) => a.annualized_cost_cents - b.annualized_cost_cents || a.merchant.localeCompare(b.merchant));
}

/** Last transaction date per account: "now" for activity purposes. */
export function dataEndByAccount(db: DB): Map<string, string> {
  const rows = db.prepare(`SELECT account_id, MAX(txn_date) AS d FROM transactions GROUP BY account_id`).all() as { account_id: string; d: string }[];
  return new Map(rows.map((r) => [r.account_id, r.d]));
}

export function loadRecurringCandidates(db: DB, opts: { lookbackMonths: number; includeTransfers: boolean }): RecurringTxn[] {
  const maxRow = db.prepare(`SELECT MAX(txn_date) AS d FROM transactions`).get() as { d: string | null };
  if (maxRow.d === null) return [];
  const since = addMonths(maxRow.d, -opts.lookbackMonths);
  return db
    .prepare(
      `SELECT id, account_id, txn_date, amount_cents, raw_description, merchant, category
       FROM transactions WHERE txn_date > ? AND amount_cents < 0 ${opts.includeTransfers ? '' : 'AND is_transfer = 0'}`,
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
