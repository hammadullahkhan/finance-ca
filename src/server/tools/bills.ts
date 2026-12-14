import { DEFAULT_CATEGORIES } from '../../categorize/default-categories.js';
import { cleanDescription } from '../../categorize/merchants.js';
import { sha256 } from '../../ingest/natural-key.js';
import { prorate } from '../../money.js';
import type { AppContext } from '../context.js';
import { defineTool, ToolError } from '../tool.js';
import { addRange, coverageWarning, idInput, display, rangeInput, Where } from './shared.js';

/** Categories that hold obligations rather than discretionary spending (doc 02 `get_bills`). */
export const BILL_CATEGORIES = ['Mortgage/Rent', 'Property Tax', 'Utilities', 'Home Insurance', 'Condo Fees', 'Auto Insurance', 'Insurance', 'Loan Payment', 'Childcare'] as const;

/** The categories above, and the ones the user added under Housing (internet, a storage unit): the shipped ones are sorted already. */
function billCategories(ctx: AppContext): string[] {
  const shipped = new Set(DEFAULT_CATEGORIES.map((c) => c.name));
  const housing = ctx.db.prepare(`SELECT name FROM categories WHERE parent = 'Housing' ORDER BY name`).pluck().all() as string[];
  return [...BILL_CATEGORIES, ...housing.filter((n) => !shipped.has(n))];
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
    'Returns recurring obligations seen in transactions — utilities, phone and internet, property tax, insurance, ' +
    'rent or mortgage payments, loan payments, childcare — grouped by payee. Without bill_id: every bill with its latest amount and ' +
    'date, the previous amount, payment count and average. With bill_id: that bill’s full amount history. Transfers ' +
    'are excluded. Bills are found by category (categories_counted, which includes any you add under Housing), so an ' +
    'uncategorized bill appears once it is categorized, and one filed elsewhere is not here: get_recurring_charges finds it.',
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
          };
        })
        .sort((x, y) => (x.latest_amount_cents ?? 0) - (y.latest_amount_cents ?? 0) || (x.bill_id < y.bill_id ? -1 : x.bill_id > y.bill_id ? 1 : 0)),
      coverage_warning: coverageWarning(ctx, a.from, a.to),
    };
  },
});
