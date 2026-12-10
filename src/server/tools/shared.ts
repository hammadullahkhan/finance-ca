/**
 * Conventions shared by every query tool (doc 02 "Conventions"):
 * date ranges, transfer exclusion, sensitive-category redaction, and the
 * coverage_warning for unreconciled batches.
 */
import { z } from 'zod';
import { isIsoDate } from '../../ingest/dates.js';
import { formatCents } from '../../money.js';
import { findUnreconciledBatches } from '../../store/repositories/batches.js';
import type { AppContext } from '../context.js';

export const isoDateSchema = z.string().refine(isIsoDate, { message: 'expected a real date as YYYY-MM-DD' });

export const rangeInput = {
  from: isoDateSchema.optional().describe('First date, inclusive (YYYY-MM-DD). Omit for open-ended.'),
  to: isoDateSchema.optional().describe('Last date, inclusive (YYYY-MM-DD). Omit for open-ended.'),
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

/** Expands parent category names to their leaves, so "Food" means all food. */
export function expandCategories(ctx: AppContext, names: readonly string[] | undefined): string[] | undefined {
  if (!names || names.length === 0) return undefined;
  const rows = ctx.db.prepare(`SELECT name, parent FROM categories`).all() as { name: string; parent: string | null }[];
  const out = new Set<string>();
  for (const n of names) {
    out.add(n);
    for (const r of rows) if (r.parent === n) out.add(r.name);
  }
  return [...out];
}

export interface CoverageWarning {
  code: 'unreconciled_batches';
  message: string;
  batches: { batch_id: string; account_id: string; period: { from: string | null; to: string | null } }[];
}

/** Non-null when any batch in range failed reconciliation (doc 04 §2). */
export function coverageWarning(
  ctx: AppContext,
  from: string | undefined,
  to: string | undefined,
  accountIds?: readonly string[],
): CoverageWarning | null {
  const bad = findUnreconciledBatches(ctx.db, from ?? null, to ?? null, accountIds);
  if (bad.length === 0) return null;
  return {
    code: 'unreconciled_batches',
    message:
      'Some statements in this range did not reconcile (opening + transactions ≠ closing), so these totals may be wrong. ' +
      'get_ingest_report shows the details.',
    batches: bad.map((b) => ({ batch_id: b.batch_id, account_id: b.account_id, period: { from: b.period_from, to: b.period_to } })),
  };
}
