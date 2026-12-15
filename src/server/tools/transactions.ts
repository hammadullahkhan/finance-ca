import { z } from 'zod';
import { defineTool, ToolError } from '../tool.js';
import { addCategories, addRange, categoryListInput, centsInput, idListInput, textInput, coverageWarning, display, excludedTransfers, rangeInput, sensitiveInput, SENSITIVE_SQL, TXN_FROM, whenSet, Where } from './shared.js';
import { foldText, squashText } from '../../categorize/merchants.js';
import { CARD_CREDIT_SQL, inflowClassifier, REFUND_KINDS } from '../../analysis/inflow.js';
import type { AppContext } from '../context.js';

interface Row {
  id: string;
  account_id: string;
  txn_date: string;
  posted_date: string | null;
  amount_cents: number;
  raw_description: string;
  merchant: string | null;
  category: string | null;
  parent: string | null;
  own_rule: string | null;
  is_transfer: number;
  transfer_pair_id: string | null;
  is_recurring: number;
  sensitive: number;
}

interface Cursor {
  o: 'date' | 'amount';
  date: string;
  id: string;
  abs?: number;
}

/** Letters and digits a search needs before it is also tried without punctuation and spaces. */
const MIN_SQUASHED = 6;

function encodeCursor(order: 'date' | 'amount', r: { txn_date: string; id: string; amount_cents: number }): string {
  const c: Cursor = { o: order, date: r.txn_date, id: r.id, ...(order === 'amount' ? { abs: Math.abs(r.amount_cents) } : {}) };
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

function decodeCursor(text: string, order: 'date' | 'amount'): Cursor {
  let c: unknown;
  try {
    c = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw new ToolError('cursor is not one this tool returned; pass next_cursor unchanged, or leave it out for the first page');
  }
  const ok =
    typeof c === 'object' && c !== null &&
    'o' in c && 'date' in c && 'id' in c &&
    typeof c.date === 'string' && typeof c.id === 'string' &&
    (c.o === 'date' || (c.o === 'amount' && 'abs' in c && typeof c.abs === 'number'));
  if (!ok) throw new ToolError('cursor is not one this tool returned; pass next_cursor unchanged, or leave it out for the first page');
  const cur = c as Cursor;
  if (cur.o !== order) throw new ToolError(`this cursor is for order_by ${cur.o}; call again with order_by: ${cur.o}, or without the cursor`);
  return cur;
}

const merchantTextInput = textInput
  .optional()
  .describe('Case-insensitive substring of the merchant or of the bank description (a store number, a city). Punctuation and spaces may differ: "mcdonalds" finds McDonald\'s.');

/**
 * Narrows `w` to rows whose merchant or bank description contains `text`, and returns how many rows the search did
 * not look at because their merchant is redacted. That count is taken over the other filters only (never the search
 * text, so it cannot probe for one merchant) plus `countOnly`, filters the caller applies later: without it, "no
 * Rexall purchases" would be the model's reading of 0.
 * A text filter never matches a redacted row, or it could be used to probe for one (doc 06 §3.1).
 */
function addMerchantText(ctx: AppContext, w: Where, text: string | undefined, includeSensitive: boolean, countOnly: string[] = []): number {
  if (text === undefined) return 0;
  const redactAll = ctx.config.settings.redact_merchants && !includeSensitive;
  let notSearched = 0;
  if (!includeSensitive) {
    const hidden = new Where();
    hidden.clauses.push(...w.clauses);
    hidden.params.push(...w.params);
    hidden.clauses.push(...countOnly);
    if (!redactAll) hidden.add(`${SENSITIVE_SQL} = 1`);
    notSearched = (ctx.db.prepare(`SELECT COUNT(*) AS n ${TXN_FROM} ${hidden.toSql()}`).get(...hidden.params) as { n: number }).n;
  }
  if (redactAll) {
    w.add('0 = 1');
    return notSearched;
  }
  // Both sides folded (case, accents). The two texts are joined by a line break, so no match spans them.
  const literal = `INSTR(fold(COALESCE(t.merchant, '') || char(10) || t.raw_description), ?) > 0`; // not-a-figure: a line break
  const squashed = squashText(text);
  // Then without punctuation and spaces, which people leave out and banks drop. Not for a short text: "esso" is inside "PRINCESS OAKDALE".
  if (squashed.length < MIN_SQUASHED) w.add(literal, foldText(text));
  else w.add(`(${literal} OR INSTR(squash(t.merchant), ?) > 0 OR INSTR(squash(t.raw_description), ?) > 0)`, foldText(text), squashed, squashed);
  if (!includeSensitive) w.add(`${SENSITIVE_SQL} = 0`);
  return notSearched;
}

function rowsNotSearched(count: number, redactAll: boolean): { rows_not_searched?: { count: number; reason: string } } {
  if (count === 0) return {};
  return {
    rows_not_searched: {
      count,
      reason: redactAll
        ? 'merchant names are redacted (redact_merchants), so merchant_contains matched none of these rows; include_sensitive_detail: true searches them'
        : 'rows in health categories have their merchant redacted, so merchant_contains did not search them; include_sensitive_detail: true does',
    },
  };
}

/** The row filters query_transactions and export_transactions share. */
export const transactionFilterInput = {
  ...rangeInput,
  account_ids: idListInput.optional().describe('Omit for all accounts.'),
  categories: categoryListInput.optional().describe('Category or parent-category names. Omit for all.'),
  merchant_contains: merchantTextInput,
  min_amount_cents: centsInput.optional().describe('On the absolute amount.'),
  max_amount_cents: centsInput.optional().describe('On the absolute amount.'),
  direction: z.enum(['in', 'out', 'both']).default('both'),
  include_transfers: z.boolean().default(true).describe('Transfers between your own accounts; marked with is_transfer.'),
  ...sensitiveInput,
};

type FilterArgs = z.infer<z.ZodObject<typeof transactionFilterInput>>;

/** The rows a filter selects (aliases t and c), with how many redacted rows its text search skipped. */
export function transactionWhere(ctx: AppContext, a: FilterArgs): { w: Where; notSearched: number; redactAll: boolean } {
  const w = new Where();
  addRange(w, a.from, a.to);
  w.in('t.account_id', a.account_ids);
  addCategories(ctx, w, a.categories, a.include_sensitive_detail);
  if (a.min_amount_cents !== undefined) w.add('ABS(t.amount_cents) >= ?', a.min_amount_cents);
  if (a.max_amount_cents !== undefined) w.add('ABS(t.amount_cents) <= ?', a.max_amount_cents);
  if (a.direction === 'in') w.add('t.amount_cents > 0');
  if (a.direction === 'out') w.add('t.amount_cents < 0');
  if (!a.include_transfers) w.add('t.is_transfer = 0');
  const redactAll = ctx.config.settings.redact_merchants && !a.include_sensitive_detail;
  const notSearched = addMerchantText(ctx, w, a.merchant_contains, a.include_sensitive_detail);
  return { w, notSearched, redactAll };
}

export { rowsNotSearched };

export const queryTransactionsTool = defineTool({
  name: 'query_transactions',
  description:
    'Returns individual transactions, newest first, at most limit per page. `truncated: true` means more matched ' +
    '(next_cursor fetches them), so the list must not be summed as if complete; for totals get_spending_summary is cheaper. ' +
    'Health rows have merchant and description null unless include_sensitive_detail is true, and merchant_contains does not ' +
    'search them: rows_not_searched counts them, so 0 matches with it is not "no such purchases". is_transfer, ' +
    'transfer_pair_id, is_recurring, redacted, posted_date (when another day) and user_rule_id (the set_category_rule that ' +
    'filed the row) appear only when they apply.',
  inputSchema: {
    ...transactionFilterInput,
    limit: z.number().int().min(1).max(1000).default(100), // not-a-figure: row cap per page
    order_by: z.enum(['date', 'amount']).default('date').describe('date: newest first. amount: largest absolute amount first.'),
    cursor: z.string().max(300).optional().describe('next_cursor from the previous page, with the same filters and order_by.'),
  },
  handler: (ctx, a) => {
    const { w, notSearched, redactAll } = transactionWhere(ctx, a);

    const order = a.order_by === 'amount' ? 'ABS(t.amount_cents) DESC, t.txn_date DESC, t.id' : 't.txn_date DESC, t.id';
    const total = (ctx.db.prepare(`SELECT COUNT(*) AS n ${TXN_FROM} ${w.toSql()}`).get(...w.params) as { n: number }).n;
    // Keyset paging: the cursor holds the sort key of the last row returned, so a statement ingested between pages
    // neither shifts nor repeats rows (an offset would). Added after the count: total_matching covers every page.
    if (a.cursor !== undefined) {
      const c = decodeCursor(a.cursor, a.order_by);
      if (a.order_by === 'amount') {
        w.add(
          '(ABS(t.amount_cents) < ? OR (ABS(t.amount_cents) = ? AND (t.txn_date < ? OR (t.txn_date = ? AND t.id > ?))))',
          c.abs ?? 0,
          c.abs ?? 0,
          c.date,
          c.date,
          c.id,
        );
      } else {
        w.add('(t.txn_date < ? OR (t.txn_date = ? AND t.id > ?))', c.date, c.date, c.id);
      }
    }
    const rows = ctx.db
      .prepare(
        `SELECT t.id, t.account_id, t.txn_date, t.posted_date, t.amount_cents, t.raw_description, t.merchant,
                t.category, c.parent, t.is_transfer, t.transfer_pair_id,
                (SELECT r.rule_id FROM category_rules r WHERE r.is_user_defined = 1 AND t.category_source = 'rule:' || r.rule_id) AS own_rule,
                EXISTS (SELECT 1 FROM recurring_members m WHERE m.transaction_id = t.id) AS is_recurring,
                ${SENSITIVE_SQL} AS sensitive
         ${TXN_FROM} ${w.toSql()} ORDER BY ${order} LIMIT ?`,
      )
      .all(...w.params, a.limit + 1) as Row[];
    const more = rows.length > a.limit;
    if (more) rows.pop();
    const last = rows[rows.length - 1];

    return {
      transactions: rows.map((r) => {
        const hideSensitive = r.sensitive === 1 && !a.include_sensitive_detail;
        const redacted = hideSensitive || redactAll;
        return {
          id: r.id,
          account_id: r.account_id,
          date: r.txn_date,
          amount_cents: r.amount_cents,
          amount_display: display(r.amount_cents),
          raw_description: redacted ? null : r.raw_description,
          merchant: redacted ? null : r.merchant,
          category: hideSensitive ? (r.parent ?? r.category) : r.category,
          ...whenSet({
            posted_date: r.posted_date === r.txn_date ? null : r.posted_date,
            user_rule_id: hideSensitive ? null : r.own_rule,
            is_recurring: r.is_recurring === 1,
            is_transfer: r.is_transfer === 1,
            transfer_pair_id: r.transfer_pair_id,
            redacted,
          }),
        };
      }),
      total_matching: total,
      returned: rows.length,
      // More rows after this page: pass next_cursor to get them.
      truncated: more,
      next_cursor: more && last ? encodeCursor(a.order_by, last) : null,
      ...rowsNotSearched(notSearched, redactAll),
      coverage_warning: coverageWarning(ctx, a.from, a.to, a.account_ids),
    };
  },
});

/** Money in that gives back money spent (cash flow's refunds_cents), which a money-out total leaves out. */
function refundsNotCounted(ctx: AppContext, w: Where): { total_cents: number; total_display: string; txn_count: number } {
  const r = new Where();
  r.clauses.push(...w.clauses, 't.amount_cents > 0', 't.is_transfer = 0');
  r.params.push(...w.params);
  const kindOf = inflowClassifier(ctx.db);
  const rows = (ctx.db.prepare(`SELECT t.category, ${CARD_CREDIT_SQL} AS card_credit, SUM(t.amount_cents) AS cents, COUNT(*) AS n ${TXN_FROM} ${r.toSql()} GROUP BY t.category, card_credit`).all(...r.params) as { category: string | null; card_credit: number; cents: number; n: number }[]).filter((x) =>
    REFUND_KINDS.has(kindOf(x.category, x.card_credit)),
  );
  const total = rows.reduce((s, x) => s + x.cents, 0);
  return { total_cents: total, total_display: display(total), txn_count: rows.reduce((s, x) => s + x.n, 0) };
}

/** Rows listed when no limit is given: a year has hundreds of merchants, most of them a few dollars, and `other` sums the rest. */
const MERCHANT_ROWS = 75;
const OTHER_ROWS = 200; // not-a-figure: rows per call

export const GROUP_BY = ['month', 'quarter', 'year', 'category', 'merchant', 'account', 'month_category', 'year_category'] as const;
/** Groupings whose first column is a period, listed in date order rather than by size. */
const BY_PERIOD: ReadonlySet<string> = new Set(['month', 'quarter', 'year', 'month_category', 'year_category']);

export const getSpendingSummaryTool = defineTool({
  name: 'get_spending_summary',
  description:
    'Returns totals grouped by month, quarter (2026-Q1), year, category, merchant, account, or month or year and category. By default money out only ' +
    '(negative), before refunds (refunds_not_counted; direction both nets them) and without transfers (transfers_excluded; ' +
    'its other_side_not_stored part, such as e-transfers to people, may be spending no category shows). Health categories ' +
    'are one row under their parent unless include_sensitive_detail is true. At most `limit` rows (default 200, merchants ' +
    '75), the largest totals; `other` sums the rest, so grand_total covers everything. merchant_contains totals one ' +
    'merchant ("how much at Costco"), with the same matching and rows_not_searched as query_transactions.',
  inputSchema: {
    ...rangeInput,
    group_by: z.enum(GROUP_BY),
    limit: z.number().int().min(1).max(2000).optional(), // not-a-figure: rows per call
    categories: categoryListInput.optional().describe('Category or parent-category names. Omit for all.'),
    account_ids: idListInput.optional(),
    merchant_contains: merchantTextInput,
    direction: z.enum(['in', 'out', 'both']).default('out'),
    include_transfers: z.boolean().default(false),
    ...sensitiveInput,
  },
  handler: (ctx, a) => {
    const w = new Where();
    addRange(w, a.from, a.to);
    w.in('t.account_id', a.account_ids);
    addCategories(ctx, w, a.categories, a.include_sensitive_detail);
    const counted = [...(a.direction === 'both' ? [] : [a.direction === 'in' ? 't.amount_cents > 0' : 't.amount_cents < 0']), ...(a.include_transfers ? [] : ['t.is_transfer = 0'])];
    const notSearched = addMerchantText(ctx, w, a.merchant_contains, a.include_sensitive_detail, counted);
    const limit = a.limit ?? (a.group_by === 'merchant' ? MERCHANT_ROWS : OTHER_ROWS);
    const refunds = a.direction === 'out' ? refundsNotCounted(ctx, w) : null;
    if (a.direction === 'in') w.add('t.amount_cents > 0');
    if (a.direction === 'out') w.add('t.amount_cents < 0');

    const hide = a.include_sensitive_detail ? '0' : SENSITIVE_SQL;
    const redactAll = ctx.config.settings.redact_merchants && !a.include_sensitive_detail;
    const categoryExpr = `CASE WHEN ${hide} = 1 THEN COALESCE(c.parent, t.category) ELSE COALESCE(t.category, 'Uncategorized') END`;
    const merchantExpr = redactAll
      ? categoryExpr
      : `CASE WHEN ${hide} = 1 THEN COALESCE(c.parent, t.category) ELSE COALESCE(t.merchant, t.raw_description) END`;
    const month = `substr(t.txn_date, 1, 7)`;
    const year = `substr(t.txn_date, 1, 4)`;
    const quarter = `${year} || '-Q' || ((CAST(substr(t.txn_date, 6, 2) AS INTEGER) + 2) / 3)`;

    const keys: Record<(typeof GROUP_BY)[number], [string, string][]> = {
      month: [['month', month]],
      quarter: [['quarter', quarter]],
      year: [['year', year]],
      category: [['category', categoryExpr]],
      merchant: [['merchant', merchantExpr]],
      account: [['account_id', 't.account_id']],
      month_category: [
        ['month', month],
        ['category', categoryExpr],
      ],
      year_category: [
        ['year', year],
        ['category', categoryExpr],
      ],
    };
    const cols = keys[a.group_by];
    const select = cols.map(([name, expr]) => `${expr} AS ${name}`).join(', ');
    // By position: a name such as `category` would mean the column t.category, not the shown (redacted) category, so
    // each hidden health sub-category would come back as its own "Health" row.
    const groupBy = cols.map((_c, i) => String(i + 1)).join(', ');

    const spendWhere = new Where();
    spendWhere.clauses.push(...w.clauses);
    spendWhere.params.push(...w.params);
    if (!a.include_transfers) spendWhere.add('t.is_transfer = 0');

    const rows = ctx.db
      .prepare(
        `SELECT ${select}, SUM(t.amount_cents) AS total_cents, COUNT(*) AS txn_count
         ${TXN_FROM} ${spendWhere.toSql()}
         GROUP BY ${groupBy}
         ORDER BY ${BY_PERIOD.has(a.group_by) ? '1, ' : ''}ABS(SUM(t.amount_cents)) DESC, ${groupBy}`,
      )
      .all(...spendWhere.params) as (Record<string, string> & { total_cents: number; txn_count: number })[];


    const grand = rows.reduce((s, r) => s + r.total_cents, 0);
    // Keep the largest groups (by absolute total), in the query's order; sum the rest.
    const kept = new Set([...rows].sort((x, y) => Math.abs(y.total_cents) - Math.abs(x.total_cents)).slice(0, limit));
    const shown = rows.filter((r) => kept.has(r));
    const rest = rows.filter((r) => !kept.has(r));
    const restCents = rest.reduce((s, r) => s + r.total_cents, 0);
    return {
      group_by: a.group_by,
      direction: a.direction,
      period: { from: a.from ?? null, to: a.to ?? null },
      rows: shown.map((r) => ({ ...r, total_display: display(r.total_cents) })),
      rows_total: rows.length,
      truncated: rest.length > 0,
      other:
        rest.length > 0
          ? { group_count: rest.length, txn_count: rest.reduce((s, r) => s + r.txn_count, 0), total_cents: restCents, total_display: display(restCents) }
          : null,
      grand_total_cents: grand,
      grand_total_display: display(grand),
      refunds_not_counted: refunds,
      transfers_excluded: a.include_transfers ? null : excludedTransfers(ctx, w),
      ...rowsNotSearched(notSearched, redactAll),
      coverage_warning: coverageWarning(ctx, a.from, a.to, a.account_ids),
    };
  },
});
