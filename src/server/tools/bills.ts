import { nextExpected, type Cadence } from '../../analysis/recurring.js';
import { DEFAULT_CATEGORIES } from '../../categorize/default-categories.js';
import { cleanDescription } from '../../categorize/merchants.js';
import { sha256 } from '../../ingest/natural-key.js';
import { prorate } from '../../money.js';
import type { AppContext } from '../context.js';
import { defineTool, ToolError } from '../tool.js';
import { addRange, coverageWarning, idInput, display, rangeInput, redactor, Where } from './shared.js';
import { listDocuments, paidBy } from '../../facts/documents.js';
import { addDays, localDate } from '../../ingest/dates.js';

/** Categories that hold obligations rather than discretionary spending (doc 02 `get_bills`). */
export const BILL_CATEGORIES = ['Mortgage/Rent', 'Property Tax', 'Utilities', 'Home Insurance', 'Condo Fees', 'Auto Insurance', 'Insurance', 'Loan Payment', 'Childcare'] as const;

/** The categories above, and the ones the user added under Housing (internet, a storage unit): the shipped ones are sorted already. */
function billCategories(ctx: AppContext): string[] {
  const shipped = new Set(DEFAULT_CATEGORIES.map((c) => c.name));
  const housing = ctx.db.prepare(`SELECT name FROM categories WHERE parent = 'Housing' ORDER BY name`).pluck().all() as string[];
  return [...BILL_CATEGORIES, ...housing.filter((n) => !shipped.has(n))];
}

/** The stored recurring series a payment belongs to: its cadence and, while it is active, the next date it is expected. */
function seriesOf(ctx: AppContext, transactionId: string): { recurring_id: string; cadence: Cadence; next_expected_date: string | null } | null {
  const s = ctx.db
    .prepare(
      `SELECT c.recurring_id, c.cadence, c.last_seen, c.appears_active FROM recurring_members m JOIN recurring_charges c USING (recurring_id)
       WHERE m.transaction_id = ? ORDER BY c.recurring_id LIMIT 1`,
    )
    .get(transactionId) as { recurring_id: string; cadence: Cadence; last_seen: string; appears_active: number } | undefined;
  if (!s) return null;
  const dates = ctx.db
    .prepare(`SELECT t.txn_date FROM recurring_members m JOIN transactions t ON t.id = m.transaction_id WHERE m.recurring_id = ? ORDER BY t.txn_date`)
    .pluck()
    .all(s.recurring_id) as string[];
  return { recurring_id: s.recurring_id, cadence: s.cadence, next_expected_date: s.appears_active === 1 ? nextExpected(s.cadence, dates, s.last_seen) : null };
}

interface Row {
  id: string;
  account_id: string;
  txn_date: string;
  amount_cents: number;
  raw_description: string;
  merchant: string | null;
  category: string;
}

export const getBillsTool = defineTool({
  name: 'get_bills',
  description:
    'Returns bills seen in transactions (utilities, phone and internet, property tax, insurance, rent or mortgage, loan ' +
    'payments, childcare) by payee: latest and previous amount, count and average; cadence and next_expected_date if it recurs (get_recurring_charges). With bill_id: that bill\'s full history. ' +
    'Bills are found by category (categories_counted): an uncategorized one appears once categorized, and ' +
    'get_recurring_charges finds those filed elsewhere. bills_on_file: bills stored with ingest_statement document, each with paid_by (the payment found) or null.',
  inputSchema: {
    bill_id: idInput.optional(),
    ...rangeInput,
  },
  handler: (ctx, a) => {
    const w = new Where();
    addRange(w, a.from, a.to);
    const counted = billCategories(ctx);
    w.in('t.category', counted);
    w.add('t.is_transfer = 0');
    w.add('t.amount_cents < 0');
    const rows = ctx.db
      .prepare(`SELECT t.id, t.account_id, t.txn_date, t.amount_cents, t.raw_description, t.merchant, t.category FROM transactions t ${w.toSql()} ORDER BY t.txn_date, t.id`)
      .all(...w.params) as Row[];
    const redact = ctx.config.settings.redact_merchants;
    const groups = new Map<string, { bill_id: string; payee: string; category: string; rows: Row[] }>();
    for (const r of rows) {
      const payee = r.merchant ?? cleanDescription(r.raw_description);
      const bill_id = `bill_${sha256(`${payee}|${r.category}`).slice(0, 10)}`;
      const g = groups.get(bill_id) ?? { bill_id, payee, category: r.category, rows: [] };
      g.rows.push(r);
      groups.set(bill_id, g);
    }
    if (a.bill_id !== undefined) {
      const g = groups.get(a.bill_id);
      if (!g) throw new ToolError(`no bill ${a.bill_id} in this range; get_bills without bill_id lists them`);
      return {
        bill_id: g.bill_id,
        payee: redact ? null : g.payee,
        category: g.category,
        history: g.rows.map((r) => ({ date: r.txn_date, amount_cents: r.amount_cents, amount_display: display(r.amount_cents), account_id: r.account_id, transaction_id: r.id })),
        coverage_warning: coverageWarning(ctx, a.from, a.to),
      };
    }
    return {
      categories_counted: counted,
      bills: [...groups.values()]
        .map((g) => {
          const last = g.rows[g.rows.length - 1];
          const prev = g.rows[g.rows.length - 2];
          const total = g.rows.reduce((s, r) => s + r.amount_cents, 0);
          const series = last ? seriesOf(ctx, last.id) : null;
          return {
            bill_id: g.bill_id,
            payee: redact ? null : g.payee,
            category: g.category,
            payments: g.rows.length,
            first_date: g.rows[0]?.txn_date ?? null,
            latest_date: last?.txn_date ?? null,
            latest_amount_cents: last?.amount_cents ?? null,
            latest_amount_display: last ? display(last.amount_cents) : null,
            previous_amount_cents: prev?.amount_cents ?? null,
            average_amount_cents: prorate(total, 1, g.rows.length),
            recurring_id: series?.recurring_id ?? null,
            cadence: series?.cadence ?? null,
            next_expected_date: series?.next_expected_date ?? null,
          };
        })
        .sort((x, y) => (x.latest_amount_cents ?? 0) - (y.latest_amount_cents ?? 0) || (x.bill_id < y.bill_id ? -1 : x.bill_id > y.bill_id ? 1 : 0)),
      bills_on_file: billsOnFile(ctx, a.from, a.to),
      coverage_warning: coverageWarning(ctx, a.from, a.to),
    };
  },
});

/** Bills stored as documents, dated in the range (default: the last year and what is still due). */
function billsOnFile(ctx: AppContext, from: string | undefined, to: string | undefined): Record<string, unknown>[] {
  const today = localDate(ctx.clock());
  const redact = redactor(ctx, false);
  return listDocuments(ctx.db, 'bill', from ?? addDays(today, -366), to ?? today).map((d) => {
    const r = redact(d.category);
    return {
      document_id: d.document_id,
      payee: r.hideText ? null : d.payee,
      category: r.category,
      bill_date: d.doc_date,
      due_date: d.due_date,
      amount_cents: d.amount_cents,
      amount_display: display(d.amount_cents),
      paid_by: paidBy(ctx.db, d, addDays),
    };
  });
}
