/**
 * Coverage (doc 02 `get_coverage_gaps`): which months each account has no
 * ingested statement for, and which days are missing from months a statement
 * only touches (card cycles straddle months).
 */
import { addDays, daysBetween, monthOf, monthsBetween } from '../ingest/dates.js';
import type { DB } from '../store/db.js';

export interface AccountGap {
  account_id: string;
  coverage: { from: string; to: string };
  missing_months: string[];
  /** Stretches no statement covers inside months one does touch: a card cycle ending on the 10th leaves the rest of that month out. */
  uncovered_days: Days[];
}

interface Period {
  account_id: string;
  period_from: string;
  period_to: string;
  opening_balance_cents: number | null;
  closing_balance_cents: number | null;
}

/**
 * An export's period runs from its first to its last transaction, so a few days without one at either end are
 * ordinary. Longer than this and the statement may simply stop there.
 */
export const QUIET_DAYS = 7;

export interface Days {
  from: string;
  to: string;
}

const shown = (a: Period, b: Period): boolean => {
  const x = a.closing_balance_cents;
  const y = b.opening_balance_cents;
  return x !== null && x === y && x !== 0;
};

/**
 * Per account, the stretches between two statements that a missing statement
 * could fill: longer than a quiet spell, and not shown empty by a balance that
 * carries on. A charge not seen there may have been made.
 */
export function statementHoles(db: DB): Map<string, Days[]> {
  const out = new Map<string, Days[]>();
  let end: Period | undefined;
  for (const p of allPeriods(db)) {
    if (end?.account_id !== p.account_id) end = undefined;
    if (end && daysBetween(end.period_to, p.period_from) - 1 > QUIET_DAYS && !shown(end, p)) {
      out.set(p.account_id, [...(out.get(p.account_id) ?? []), { from: addDays(end.period_to, 1), to: addDays(p.period_from, -1) }]);
    }
    if (!end || p.period_to > end.period_to) end = p;
  }
  return out;
}

const allPeriods = (db: DB): Period[] =>
  db
    .prepare(
      `SELECT account_id, period_from, period_to, opening_balance_cents, closing_balance_cents FROM ingest_batches
       WHERE period_from IS NOT NULL AND period_to IS NOT NULL ORDER BY account_id, period_from, period_to`,
    )
    .all() as Period[];

/**
 * The days of [from, to] outside every statement, less whole missing months
 * (reported as such) and short quiet spells. Between two statements, a balance
 * that carries on (other than zero, which a card paid in full shows every
 * month) proves nothing was missed, and one that does not is a balance break.
 */
function uncoveredDays(periods: readonly Period[], from: string, to: string, missing: ReadonlySet<string>): Days[] {
  const holes: Days[] = [];
  let end: Period | undefined;
  for (const p of periods) {
    if (!end) {
      if (p.period_from > from) holes.push({ from, to: addDays(p.period_from, -1) });
    } else if (p.period_from > addDays(end.period_to, 1)) {
      const a = end.closing_balance_cents;
      const b = p.opening_balance_cents;
      if (a === null || b === null || (a === 0 && b === 0)) holes.push({ from: addDays(end.period_to, 1), to: addDays(p.period_from, -1) });
    }
    if (!end || p.period_to > end.period_to) end = p;
  }
  if (end && end.period_to < to) holes.push({ from: addDays(end.period_to, 1), to });

  const out: Days[] = [];
  for (const hole of holes) {
    const h = { from: hole.from < from ? from : hole.from, to: hole.to > to ? to : hole.to };
    if (h.from > h.to) continue;
    let run: Days | undefined;
    for (const m of monthsBetween(h.from, h.to)) {
      if (missing.has(m)) {
        run = undefined;
        continue;
      }
      const first = `${m}-01` < h.from ? h.from : `${m}-01`;
      const lastOfMonth = addDays(`${monthOf(addDays(`${m}-28`, 4))}-01`, -1);
      const last = lastOfMonth > h.to ? h.to : lastOfMonth;
      if (run) run.to = last;
      else out.push((run = { from: first, to: last }));
    }
  }
  return out.filter((r) => daysBetween(r.from, r.to) + 1 > QUIET_DAYS);
}

/**
 * Missing months per account. With no range, only gaps between an account's
 * first and last covered month count; a given `from`/`to` extends the window,
 * so months before the first statement are reported too. A month after
 * `today`'s has not happened, so it is never missing; nor is one before the
 * account opened or after it closed, when those dates are on file.
 */
export function findCoverageGaps(db: DB, opts: { today: string; from?: string | undefined; to?: string | undefined; accountIds?: readonly string[] | undefined }): AccountGap[] {
  const periods = allPeriods(db);
  const byAccount = new Map<string, Period[]>();
  for (const p of periods) {
    if (opts.accountIds && opts.accountIds.length > 0 && !opts.accountIds.includes(p.account_id)) continue;
    byAccount.set(p.account_id, [...(byAccount.get(p.account_id) ?? []), p]);
  }

  const life = new Map(
    (db.prepare(`SELECT account_id, opened_date, closed_date FROM accounts`).all() as { account_id: string; opened_date: string | null; closed_date: string | null }[]).map((a) => [a.account_id, a]),
  );

  const out: AccountGap[] = [];
  for (const [account_id, ps] of byAccount) {
    const covered = new Set<string>();
    for (const p of ps) for (const m of monthsBetween(p.period_from, p.period_to)) covered.add(m);
    const first = ps.reduce((a, p) => (p.period_from < a ? p.period_from : a), ps[0]?.period_from ?? '');
    const last = ps.reduce((a, p) => (p.period_to > a ? p.period_to : a), ps[0]?.period_to ?? '');
    const from = opts.from ?? first;
    const asked = opts.to ?? last;
    const to = asked > opts.today ? opts.today : asked;
    if (from > to) continue;
    const opened = life.get(account_id)?.opened_date;
    const closed = life.get(account_id)?.closed_date;
    const missing = monthsBetween(from, to).filter((m) => !covered.has(m) && (!opened || m >= monthOf(opened)) && (!closed || m <= monthOf(closed)));
    const alive = { from: opened && opened > from ? opened : from, to: closed && closed < to ? closed : to };
    const uncovered = alive.from > alive.to ? [] : uncoveredDays(ps, alive.from, alive.to, new Set(missing));
    if (missing.length > 0 || uncovered.length > 0) out.push({ account_id, coverage: { from: first, to: last }, missing_months: missing, uncovered_days: uncovered });
  }
  return out;
}

/** First day of the quarter/year containing `date`, as a period label. */
export function periodLabel(date: string, granularity: 'month' | 'quarter' | 'year'): string {
  if (granularity === 'month') return monthOf(date);
  if (granularity === 'year') return date.slice(0, 4);
  const q = Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1;
  return `${date.slice(0, 4)}-Q${q}`;
}

/** One character per month of a year in `months_by_year`: a statement covers it, none does, or it is outside the account's records. */
export const GRID_LEGEND = { covered: 'x', missing: '.', outside: '-' } as const;

/**
 * Per account and calendar year, twelve characters, January first: which months a statement covers. Without from/to,
 * months between the account's first and last statement count; a month before it opened, after it closed, or after
 * `today` is outside. Years of statements read at a glance, without one row per month.
 */
export function monthsByYear(db: DB, opts: { today: string; from?: string | undefined; to?: string | undefined; accountIds?: readonly string[] | undefined }): Record<string, Record<string, string>> {
  const gaps = new Map(findCoverageGaps(db, opts).map((g) => [g.account_id, new Set(g.missing_months)]));
  const byAccount = new Map<string, Period[]>();
  for (const p of allPeriods(db)) {
    if (opts.accountIds && opts.accountIds.length > 0 && !opts.accountIds.includes(p.account_id)) continue;
    byAccount.set(p.account_id, [...(byAccount.get(p.account_id) ?? []), p]);
  }
  const out: Record<string, Record<string, string>> = {};
  for (const [account_id, ps] of [...byAccount].sort(([x], [y]) => (x < y ? -1 : 1))) {
    const covered = new Set<string>();
    for (const p of ps) for (const m of monthsBetween(p.period_from, p.period_to)) covered.add(m);
    const missing = gaps.get(account_id) ?? new Set<string>();
    const first = ps.reduce((a, p) => (p.period_from < a ? p.period_from : a), ps[0]?.period_from ?? '');
    const last = ps.reduce((a, p) => (p.period_to > a ? p.period_to : a), ps[0]?.period_to ?? '');
    const from = opts.from !== undefined && opts.from < first ? opts.from : first;
    const toAsked = opts.to !== undefined && opts.to > last ? opts.to : last;
    const to = toAsked > opts.today ? opts.today : toAsked;
    const years: Record<string, string> = {};
    for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) {
      let row = '';
      for (let m = 1; m <= 12; m++) {
        const month = `${String(y)}-${String(m).padStart(2, '0')}`;
        row += covered.has(month) ? GRID_LEGEND.covered : missing.has(month) ? GRID_LEGEND.missing : GRID_LEGEND.outside;
      }
      years[String(y)] = row;
    }
    out[account_id] = years;
  }
  return out;
}

/** Days between one account's last statement and another's first for the second to read as the first carried on. */
export const CONTINUATION_DAYS = 45;

export interface Continuation {
  earlier_account_id: string;
  later_account_id: string;
  earlier_last_statement_to: string;
  later_first_statement_from: string;
  balance_cents: number;
}

/**
 * Accounts that look like one account under two ids: a card replaced with a new number, or an account the bank
 * moved. Same institution and kind; the later one starts within CONTINUATION_DAYS of the earlier one's last statement
 * and opens on exactly the balance the earlier one closed on (not zero, which a paid-off card shows every month).
 * An earlier account with a closed_date on file is left out: the user has already said what happened to it.
 */
export function findContinuations(db: DB, accountIds?: readonly string[]): Continuation[] {
  const accounts = db.prepare(`SELECT account_id, institution, kind, closed_date FROM accounts`).all() as { account_id: string; institution: string; kind: string; closed_date: string | null }[];
  const ends = new Map<string, Period>();
  const starts = new Map<string, Period>();
  for (const p of allPeriods(db)) {
    if (!starts.has(p.account_id)) starts.set(p.account_id, p);
    const e = ends.get(p.account_id);
    if (!e || p.period_to > e.period_to) ends.set(p.account_id, p);
  }
  const out: Continuation[] = [];
  for (const a of accounts) {
    const end = ends.get(a.account_id);
    if (!end || a.closed_date !== null || end.closing_balance_cents === null || end.closing_balance_cents === 0) continue;
    for (const b of accounts) {
      if (b.account_id === a.account_id || b.institution !== a.institution || b.kind !== a.kind) continue;
      if (accountIds && accountIds.length > 0 && !accountIds.includes(a.account_id) && !accountIds.includes(b.account_id)) continue;
      const start = starts.get(b.account_id);
      if (!start || start.period_from <= end.period_to) continue;
      if (daysBetween(end.period_to, start.period_from) > CONTINUATION_DAYS) continue;
      if (start.opening_balance_cents !== end.closing_balance_cents) continue;
      out.push({
        earlier_account_id: a.account_id,
        later_account_id: b.account_id,
        earlier_last_statement_to: end.period_to,
        later_first_statement_from: start.period_from,
        balance_cents: end.closing_balance_cents,
      });
    }
  }
  return out;
}
