/**
 * Conventions shared by every query tool (doc 02 "Conventions"):
 * date ranges, transfer exclusion, sensitive-category redaction, and the
 * coverage_warning for unreconciled batches.
 */
import { z } from 'zod';
import { addDays, isIsoDate, localDate } from '../../ingest/dates.js';
import { formatCents, MAX_INPUT_CENTS, sumCents } from '../../money.js';
import { findCoverageGaps, type AccountGap } from '../../analysis/coverage.js';
import { findBatchesWithFailedRows, findUnreconciledBatches, type BatchRow } from '../../store/repositories/batches.js';
import type { AppContext } from '../context.js';
import { ToolError } from '../tool.js';
import { findBalanceBreaks, type BalanceBreak } from '../../analysis/balance-breaks.js';
import { E_TRANSFER } from '../../analysis/accounts-not-on-file.js';

export const isoDateSchema = z.string().refine(isIsoDate, { message: 'expected a real date as YYYY-MM-DD' });
/** A non-negative money input in integer cents, bounded so sums stay exact. */
export const centsInput = z.number().int().nonnegative().max(MAX_INPUT_CENTS);

/**
 * Bounds on identifiers, names and text the model passes in. Without them a
 * 40,000-item id list fails inside SQLite ("too many SQL variables") and a
 * megabyte category name is stored and returned by every list_categories.
 */
export const idInput = z.string().min(1).max(100); // not-a-figure: character count
export const idListInput = z.array(idInput).max(200); // not-a-figure: list length
export const categoryNameInput = z.string().min(1).max(60); // not-a-figure: character count
export const categoryListInput = z.array(categoryNameInput).max(200); // not-a-figure: list length
/** Free text matched against descriptions, which are at most 200 characters (src/ingest/bounds.ts). */
export const textInput = z.string().min(1).max(200); // not-a-figure: character count

/**
 * A range end may be a whole month or year: "2026-11" is the month a person names, and refusing it cost a call. `from`
 * takes its first day and `to` its last; answers echo the dates used.
 */
export function rangeEnd(edge: 'first' | 'last') {
  return z
    .string()
    .transform((v) => {
      if (/^\d{4}$/.test(v)) return edge === 'first' ? `${v}-01-01` : `${v}-12-31`;
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) return v;
      if (edge === 'first') return `${v}-01`;
      const [y, m] = [Number(v.slice(0, 4)), Number(v.slice(5, 7))];
      const next = m === 12 ? `${String(y + 1)}-01-01` : `${String(y)}-${String(m + 1).padStart(2, '0')}-01`; // not-a-figure: months in a year
      return addDays(next, -1);
    })
    .refine(isIsoDate, { message: 'expected a real date as YYYY-MM-DD, or YYYY-MM or YYYY for a whole month or year' });
}

export const rangeInput = {
  from: rangeEnd('first').optional().describe('First date, inclusive (YYYY-MM-DD, or YYYY-MM / YYYY from its start). Omit for open-ended.'),
  to: rangeEnd('last').optional().describe('Last date, inclusive (YYYY-MM-DD, or YYYY-MM / YYYY to its end). Omit for open-ended.'),
};

export const sensitiveInput = {
  include_sensitive_detail: z
    .boolean()
    .default(false)
    .describe('Include merchant names for sensitive (health) categories. Off by default; see list_categories for which are sensitive.'),
};

/** money → { cents, display } helper for output objects. */
export const display = (cents: number): string => formatCents(cents);

/**
 * SQL fragments for a transactions query aliased `t`, joined to categories `c`
 * (leaf) and `p` (its parent). Callers add their own WHERE clauses.
 */
export const TXN_FROM = `
  FROM transactions t
  LEFT JOIN categories c ON c.name = t.category
  LEFT JOIN categories p ON p.name = c.parent`;

/** 1 when the row's category (or its parent) is sensitive. */
export const SENSITIVE_SQL = `MAX(COALESCE(c.is_sensitive, 0), COALESCE(p.is_sensitive, 0))`;

export class Where {
  readonly clauses: string[] = [];
  readonly params: (string | number)[] = [];
  add(clause: string, ...params: (string | number)[]): this {
    this.clauses.push(clause);
    this.params.push(...params);
    return this;
  }
  in(column: string, values: readonly string[] | undefined): this {
    if (values && values.length > 0) this.add(`${column} IN (${values.map(() => '?').join(',')})`, ...values);
    return this;
  }
  toSql(): string {
    return this.clauses.length > 0 ? `WHERE ${this.clauses.join(' AND ')}` : '';
  }
}

export function addRange(w: Where, from: string | undefined, to: string | undefined): void {
  if (from) w.add('t.txn_date >= ?', from);
  if (to) w.add('t.txn_date <= ?', to);
}

/**
 * Limits `w` to these categories and their sub-categories. A row no rule has
 * categorized holds no category at all; it is shown as Uncategorized, so that
 * name (and its parent) means those rows too.
 */
export function addCategories(ctx: AppContext, w: Where, names: readonly string[] | undefined, includeSensitive: boolean): void {
  const all = expandCategories(ctx, names, includeSensitive);
  if (!all) return;
  const marks = all.map(() => '?').join(',');
  w.add(all.includes('Uncategorized') ? `(t.category IN (${marks}) OR t.category IS NULL)` : `t.category IN (${marks})`, ...all);
}

/** Expands parent category names to their leaves, so "Food" means all food. */
function expandCategories(ctx: AppContext, names: readonly string[] | undefined, includeSensitive: boolean): string[] | undefined {
  if (!names || names.length === 0) return undefined;
  const rows = ctx.db.prepare(`SELECT name, parent, is_sensitive FROM categories`).all() as { name: string; parent: string | null; is_sensitive: number }[];
  const info = new Map(rows.map((r) => [r.name, r]));
  const out = new Set<string>();
  for (const n of names) {
    // A sensitive sub-category is shown under its parent (doc 06 §3.1); a filter naming it would reveal by what it
    // matches which rows are, say, Pharmacy. The parent may be named; the sub-category needs include_sensitive_detail.
    const c = info.get(n);
    if (!includeSensitive && c?.parent != null && (c.is_sensitive === 1 || info.get(c.parent)?.is_sensitive === 1)) {
      throw new ToolError(`${n} is a sensitive category, reported as ${c.parent} unless include_sensitive_detail is true; filter by ${c.parent}, or pass include_sensitive_detail: true`);
    }
    out.add(n);
    for (const r of rows) if (r.parent === n) out.add(r.name);
  }
  return [...out];
}

export interface CoverageWarning {
  codes: ('no_coverage' | 'unreconciled_batches' | 'failed_rows' | 'missing_months' | 'partial_months' | 'balance_breaks' | 'balances_left_out')[];
  message: string;
  /** Batches in range that did not reconcile (opening + transactions ≠ closing). */
  batches: { batch_id: string; account_id: string; period: { from: string | null; to: string | null } }[];
  /** Batches in range stored with rows that could not be read (not stored): totals are missing those rows. */
  failed_rows: { batch_id: string; account_id: string; rows_failed: number }[];
  /** Months in range with no ingested statement, per account; consecutive months as one "YYYY-MM..YYYY-MM" run. */
  missing_months: { account_id: string; months: string[] }[];
  /** More than a week of a month no statement covers, in a month one does touch. */
  uncovered_days: { account_id: string; days: { from: string; to: string }[] }[];
  /** Consecutive batches of one account whose balances do not chain: rows missing between them, or another account. */
  balance_breaks: BalanceBreak[];
}

/**
 * Non-null when any batch in range failed reconciliation (doc 04 §2), or when
 * an account has months in range with no statement (doc 02 get_coverage_gaps),
 * so a total over the range would silently be too low.
 */
export function coverageWarning(
  ctx: AppContext,
  from: string | undefined,
  to: string | undefined,
  accountIds?: readonly string[],
): CoverageWarning | null {
  return buildWarning(
    findUnreconciledBatches(ctx.db, from ?? null, to ?? null, accountIds),
    findCoverageGaps(ctx.db, { today: localDate(ctx.clock()), from, to, accountIds }),
    findBalanceBreaks(ctx.db, { from, to, accountIds }),
    anyBatchOverlaps(ctx, from, to, accountIds) ? false : nothingStored(ctx) ? 'nothing_stored' : true,
    findBatchesWithFailedRows(ctx.db, from ?? null, to ?? null, accountIds),
  );
}

export interface ExcludedTransfers {
  total_cents: number;
  total_display: string;
  txn_count: number;
  /**
   * The part with no matching row in another stored account: money that went to, or came from, somewhere no
   * statement on file shows (another person, a loan, an account not added). `e_transfers` is the part of those
   * worded as an e-transfer, usually to or from another person.
   */
  other_side_not_stored: { money_out_cents: number; money_in_cents: number; txn_count: number; e_transfers: { money_out_cents: number; money_in_cents: number; txn_count: number } };
}

/** What a spending or cash-flow total left out as transfers. `w` holds the total's other filters, aliased `t` and `c`. */
export function excludedTransfers(ctx: AppContext, w: Where): ExcludedTransfers {
  const tw = new Where();
  tw.clauses.push(...w.clauses, 't.is_transfer = 1');
  tw.params.push(...w.params);
  const rows = ctx.db.prepare(`SELECT t.amount_cents AS cents, t.raw_description AS raw, t.transfer_pair_id AS pair ${TXN_FROM} ${tw.toSql()}`).all(...tw.params) as {
    cents: number;
    raw: string;
    pair: string | null;
  }[];
  const part = (rs: typeof rows): { money_out_cents: number; money_in_cents: number; txn_count: number } => ({
    money_out_cents: sumCents(rs.filter((r) => r.cents < 0).map((r) => r.cents)),
    money_in_cents: sumCents(rs.filter((r) => r.cents > 0).map((r) => r.cents)),
    txn_count: rs.length,
  });
  const unmatched = rows.filter((r) => r.pair === null);
  const total = sumCents(rows.map((r) => r.cents));
  return {
    total_cents: total,
    total_display: display(total),
    txn_count: rows.length,
    other_side_not_stored: { ...part(unmatched), e_transfers: part(unmatched.filter((r) => E_TRANSFER.test(r.raw))) },
  };
}

/** Whether any stored statement (of the given accounts) covers some day of the range. */
function anyBatchOverlaps(ctx: AppContext, from: string | undefined, to: string | undefined, accountIds?: readonly string[]): boolean {
  const ids = accountIds && accountIds.length > 0 ? accountIds : null;
  return (
    ctx.db
      .prepare(
        `SELECT 1 FROM ingest_batches WHERE period_from IS NOT NULL AND period_to IS NOT NULL
           AND (? IS NULL OR period_to >= ?) AND (? IS NULL OR period_from <= ?)
           ${ids ? `AND account_id IN (${ids.map(() => '?').join(',')})` : ''} LIMIT 1`,
      )
      .get(from ?? null, from ?? null, to ?? null, to ?? null, ...(ids ?? [])) !== undefined
  );
}

/**
 * coverage_warning for tools that show stored balances rather than sum
 * transactions: names every batch whose balance is shown but which did not
 * reconcile, since its closing balance may be the misread figure.
 */
export function balanceWarning(ctx: AppContext, batchIds: Iterable<string | null>): CoverageWarning | null {
  const ids = [...new Set([...batchIds].filter((b): b is string => b !== null))];
  if (ids.length === 0) return null;
  const bad = ctx.db
    .prepare(`SELECT * FROM ingest_batches WHERE balance_reconciles = 0 AND batch_id IN (${ids.map(() => '?').join(',')})`)
    .all(...ids) as BatchRow[];
  return buildWarning(bad, []);
}

/** Rule 8: an account_id is an identifier the model chooses; one carrying a long number (an account number) is refused. */
export function checkAccountIdHasNoNumber(accountId: string): void {
  if (/\d{7,}/.test(accountId.replace(/-/g, ''))) {
    throw new ToolError(`account_id ${accountId} holds a long number; an account_id must not carry an account number (the last 4 digits at most)`);
  }
}

/**
 * Stored names close to `name` (case ignored): one contains the other, or they share a start of at least 4 letters
 * and within 2 of the shorter's length ("grocery" / "Groceries"). At most `max`.
 */
export function similarNames(stored: readonly string[], name: string, max = 3): string[] {
  const b = name.toLowerCase();
  const close = (a: string): boolean => {
    if (a.includes(b) || b.includes(a)) return true;
    let n = 0;
    while (n < a.length && a[n] === b[n]) n++;
    return n >= 4 && n >= Math.min(a.length, b.length) - 2; // not-a-figure: letters of a shared start
  };
  return stored.filter((s) => close(s.toLowerCase())).slice(0, max);
}

/** No statement has been ingested at all: a new data folder, before its first file. */
export function nothingStored(ctx: AppContext): boolean {
  return ctx.db.prepare('SELECT 1 FROM ingest_batches LIMIT 1').get() === undefined;
}

/** What to do in a data folder with nothing in it yet, for answers that would otherwise be only empty. */
export const NOTHING_STORED_NEXT =
  'list_pending_statements shows the files waiting in the inbox and the folder they go in (inbox_folder)';

/** coverage_warning for an answer built from no stored data at all: empty or zero there means unknown. */
export function noCoverageWarning(ctx: AppContext): CoverageWarning {
  const w = buildWarning([], [], [], nothingStored(ctx) ? 'nothing_stored' : true);
  if (!w) throw new Error('unreachable: a no_coverage warning is never null');
  return w;
}

/** Last day of the month before `today`: the latest month a statement can already exist for. */
export const lastClosedMonthEnd = (today: string): string => addDays(`${today.slice(0, 7)}-01`, -1);

/** Sorted "YYYY-MM" months → single months and "YYYY-MM..YYYY-MM" runs of consecutive ones. */
export function monthRuns(months: readonly string[]): string[] {
  const next = (m: string): string => {
    const y = Number(m.slice(0, 4));
    const mo = Number(m.slice(5, 7));
    return mo === 12 ? `${String(y + 1)}-01` : `${String(y)}-${String(mo + 1).padStart(2, '0')}`; // not-a-figure: months in a year
  };
  const out: string[] = [];
  let start: string | undefined;
  let prev: string | undefined;
  for (const m of months) {
    if (start !== undefined && prev !== undefined && m === next(prev)) {
      prev = m;
      continue;
    }
    if (start !== undefined && prev !== undefined) out.push(start === prev ? start : `${start}..${prev}`);
    start = m;
    prev = m;
  }
  if (start !== undefined && prev !== undefined) out.push(start === prev ? start : `${start}..${prev}`);
  return out;
}

function buildWarning(
  bad: readonly BatchRow[],
  allGaps: readonly AccountGap[],
  breaks: readonly BalanceBreak[] = [],
  noCoverage: boolean | 'nothing_stored' = false,
  failed: readonly BatchRow[] = [],
): CoverageWarning | null {
  const gaps = allGaps.filter((g) => g.missing_months.length > 0);
  const partial = allGaps.filter((g) => g.uncovered_days.length > 0);
  if (!noCoverage && bad.length === 0 && allGaps.length === 0 && breaks.length === 0 && failed.length === 0) return null;
  const parts: string[] = [];
  // First: with no statement in range, an empty answer is unknown, not zero.
  if (noCoverage === 'nothing_stored') parts.push(`no statement has been ingested yet, so an empty result or a zero total here means unknown, not zero; ${NOTHING_STORED_NEXT}`);
  else if (noCoverage) parts.push('no stored statement covers any part of this range, so an empty result or a zero total here means unknown, not zero; get_coverage_gaps and list_accounts show what is stored');
  if (bad.length > 0) parts.push('some statements in this range did not reconcile (opening + transactions ≠ closing), so totals may be wrong; get_ingest_report shows the details');
  if (failed.length > 0)
    parts.push('some statements in this range had rows that could not be read and were not stored, so totals may be missing them; get_ingest_report lists the rows');
  if (gaps.length > 0) parts.push('some accounts have months in this range with no statement ingested, so totals cover less than the full range');
  if (partial.length > 0) {
    const named = partial.slice(0, 3).map((g) => `${g.account_id}: ${g.uncovered_days.map((d) => `${d.from} to ${d.to}`).join(', ')}`); // not-a-figure: accounts named in the message
    parts.push(`some accounts have no statement for part of a month in this range (${named.join('; ')}${partial.length > named.length ? '; …' : ''}), so that month's total is not complete`);
  }
  if (breaks.length > 0)
    parts.push("in some accounts a statement's opening balance does not continue from the previous one's closing balance, so transactions between them are missing (or a file belongs to another account)");
  return {
    codes: [
      ...(noCoverage ? (['no_coverage'] as const) : []),
      ...(bad.length > 0 ? (['unreconciled_batches'] as const) : []),
      ...(failed.length > 0 ? (['failed_rows'] as const) : []),
      ...(gaps.length > 0 ? (['missing_months'] as const) : []),
      ...(partial.length > 0 ? (['partial_months'] as const) : []),
      ...(breaks.length > 0 ? (['balance_breaks'] as const) : []),
    ],
    message: parts.join('; ') + '.',
    batches: bad.map((b) => ({ batch_id: b.batch_id, account_id: b.account_id, period: { from: b.period_from, to: b.period_to } })),
    failed_rows: failed.map((b) => ({ batch_id: b.batch_id, account_id: b.account_id, rows_failed: b.rows_failed })),
    // Runs, not every month: this warning rides on most responses, and a wide range listed month by month cost
    // ~4 KB per account. get_coverage_gaps keeps the full list.
    missing_months: gaps.map((g) => ({ account_id: g.account_id, months: monthRuns(g.missing_months) })),
    uncovered_days: partial.map((g) => ({ account_id: g.account_id, days: g.uncovered_days })),
    balance_breaks: [...breaks],
  };
}

/**
 * Redaction for one row (doc 02 Conventions): a sensitive category hides the
 * merchant and shows the parent category; `redact_merchants` hides every
 * merchant but keeps the category.
 */
export interface Redactor {
  (category: string | null): { hideText: boolean; category: string | null; redacted: boolean };
  /** True when no text filter may match anything (redact_merchants on). */
  readonly redactAll: boolean;
}

export function redactor(ctx: AppContext, includeSensitive: boolean): Redactor {
  const rows = ctx.db.prepare(`SELECT name, parent, is_sensitive FROM categories`).all() as { name: string; parent: string | null; is_sensitive: number }[];
  const info = new Map(rows.map((r) => [r.name, r]));
  const sensitive = (name: string | null): boolean => {
    const c = name === null ? undefined : info.get(name);
    return c !== undefined && (c.is_sensitive === 1 || (c.parent !== null && info.get(c.parent)?.is_sensitive === 1));
  };
  const redactAll = ctx.config.settings.redact_merchants && !includeSensitive;
  const fn = (category: string | null): { hideText: boolean; category: string | null; redacted: boolean } => {
    const hide = !includeSensitive && sensitive(category);
    const shown = hide && category !== null ? (info.get(category)?.parent ?? category) : category;
    return { hideText: hide || redactAll, category: shown, redacted: hide || redactAll };
  };
  return Object.assign(fn, { redactAll });
}

/**
 * The fields of a list row that say something: null, false and empty lists are left out. A page of 100 rows repeating
 * "transfer_pair_id":null costs the conversation a third more for nothing. Only for fields whose absence the tool's
 * description explains; a null that means "unknown" (an uncategorized row, a missing figure) stays in the row.
 */
export function whenSet(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined && v !== false && !(Array.isArray(v) && v.length === 0)));
}
