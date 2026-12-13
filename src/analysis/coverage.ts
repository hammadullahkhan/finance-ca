/**
 * Month-level coverage (doc 02 `get_coverage_gaps`): which months each account
 * has no ingested statement for. A month counts as covered when any batch's
 * period touches it — card statements straddle months, so "touches" is the
 * honest test.
 */
import { monthOf, monthsBetween } from '../ingest/dates.js';
import type { DB } from '../store/db.js';

export interface AccountGap {
  account_id: string;
  coverage: { from: string; to: string };
  missing_months: string[];
}

interface Period {
  account_id: string;
  period_from: string;
  period_to: string;
}

/**
 * Missing months per account. With no range, only gaps between an account's
 * first and last covered month count; a given `from`/`to` extends the window,
 * so months before the first statement are reported too. A month after
 * `today`'s has not happened, so it is never missing; nor is one before the
 * account opened or after it closed, when those dates are on file.
 */
export function findCoverageGaps(db: DB, opts: { today: string; from?: string | undefined; to?: string | undefined; accountIds?: readonly string[] | undefined }): AccountGap[] {
  const periods = db
    .prepare(
      `SELECT account_id, period_from, period_to FROM ingest_batches
       WHERE period_from IS NOT NULL AND period_to IS NOT NULL ORDER BY account_id, period_from`,
    )
    .all() as Period[];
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
    if (missing.length > 0) out.push({ account_id, coverage: { from: first, to: last }, missing_months: missing });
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
