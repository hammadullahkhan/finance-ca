import { z } from 'zod';
import { listSlips } from '../../facts/income-slips.js';
import { DEFAULT_CATEGORIES } from '../../categorize/default-categories.js';
import { PROVINCES, provinceAssumed } from '../../config.js';
import { roundRatio } from '../../money.js';
import { rulesMeta } from '../../rules/loader.js';
import { estimate, payrollRelief, type TaxInput } from '../../rules/tax.js';
import { defineTool, ToolError } from '../tool.js';
import { centsInput, coverageWarning, display, redactor, sensitiveInput } from './shared.js';
import { paidBy, type StoredDocument } from '../../facts/documents.js';
import { addDays, localDate } from '../../ingest/dates.js';

/** The probe behind marginal_savings_per_1000_rrsp_cents: one thousand dollars, in cents. */
const RRSP_PROBE_CENTS = 100000; // not-a-figure: the unit the output field is named for, not a policy figure

const taxYearInput = z.number().int().min(2000).max(2999); // not-a-figure: plausible tax-year bounds
const cents = centsInput;

const UNSUPPORTED = ['capital_gains_cents', 'dividend_income_cents', 'self_employment_income_cents', 'foreign_income_cents', 'pension_income_cents'] as const;

export const estimateTaxTool = defineTool({
  name: 'estimate_tax',
  description:
    'Estimates federal and provincial income tax of one person for a year (a couple is two calls, never one with both ' +
    'incomes): taxable income (employment + other − enhanced CPP − other deductions − RRSP deduction), tax per level with credits, surtax and ' +
    'health premium, total, average and marginal rate, and marginal_savings_per_1000_rrsp_cents (tax that one thousand ' +
    'dollars more RRSP deduction would remove). Give the CPP, CPP2 and EI paid, and the slips\' pension contributions and ' +
    'union dues as other_deductions_cents (from the T4, or get_income_and_tax_summary): without them the estimate is too high. Capital gains, dividends, self-employment, foreign ' +
    'and pension income are not modelled: they are listed in `unsupported` and left out, as are provincial low-income ' +
    'reductions.',
  inputSchema: {
    tax_year: taxYearInput.optional().describe('Defaults to the current year.'),
    province: z.string().length(2).optional().describe('Defaults to the configured province.'),
    employment_income_cents: cents,
    other_income_cents: cents.default(0).describe('Interest and other fully taxable income.'),
    rrsp_deduction_cents: cents.default(0),
    other_deductions_cents: cents.default(0).describe('Pension plan contributions (T4 box 20) and union dues (box 44).'),
    cpp_contributions_cents: cents.default(0).describe("Employee's CPP paid, T4 box 16."),
    cpp2_contributions_cents: cents.default(0).describe('Second CPP contributions, T4 box 16A.'),
    ei_premiums_cents: cents.default(0).describe('EI premiums paid, T4 box 18.'),
    additional_credit_amounts_cents: cents.default(0).describe('Base amounts of other non-refundable credits (e.g. tuition, eligible medical expenses above the threshold).'),
    ...Object.fromEntries(UNSUPPORTED.map((k) => [k, cents.optional()])),
  },
  handler: (ctx, a) => {
    const year = a.tax_year ?? Number(localDate(ctx.clock()).slice(0, 4));
    const province = (a.province ?? ctx.config.settings.province).toUpperCase();
    if (!(PROVINCES as readonly string[]).includes(province)) throw new ToolError(`province ${province} is not a Canadian province or territory code; one of ${PROVINCES.join(', ')}`);
    const args = a as Record<string, unknown>;
    const unsupported = UNSUPPORTED.filter((k) => typeof args[k] === 'number' && args[k] !== 0);
    const meta = rulesMeta(ctx.rules, year);
    const tax = ctx.rules.get(year)?.tax;
    const federal = tax?.federal;
    const provincial = tax?.provincial[province];
    const missing = [...(federal ? [] : ['federal tax data']), ...(provincial ? [] : [`${province} tax data`])];
    const source = a.province !== undefined ? 'argument' : ctx.config.provinceSource;
    const base = { tax_year: year, province, province_source: source, ...(source === 'default' ? { province_note: provinceAssumed(province) } : {}), estimate_only: true, ...meta, unsupported };
    if (!federal || !provincial) return { ...base, requires_user_input: missing.map((m) => `rules data: ${m} for ${year}`) };

    const paid = a.cpp_contributions_cents + a.cpp2_contributions_cents + a.ei_premiums_cents;
    const relief = paid > 0 && tax?.payroll ? payrollRelief(tax.payroll, a.cpp_contributions_cents, a.cpp2_contributions_cents, a.ei_premiums_cents) : null;
    const input: TaxInput = {
      employment_income_cents: a.employment_income_cents,
      other_income_cents: a.other_income_cents,
      rrsp_deduction_cents: a.rrsp_deduction_cents,
      other_deductions_cents: a.other_deductions_cents,
      additional_credit_amounts_cents: a.additional_credit_amounts_cents,
      cpp_deduction_cents: relief?.deduction_cents ?? 0,
      cpp_ei_credit_base_cents: relief?.credit_base_cents ?? 0,
    };
    const r = estimate(federal, provincial, input);
    const less = estimate(federal, provincial, { ...input, rrsp_deduction_cents: input.rrsp_deduction_cents + Math.min(RRSP_PROBE_CENTS, r.taxable) });
    const more = estimate(federal, provincial, { ...input, other_income_cents: input.other_income_cents + RRSP_PROBE_CENTS });
    const gross = input.employment_income_cents + input.other_income_cents;
    const beforeRrsp = Math.max(0, gross - (relief?.deduction_cents ?? 0) - a.other_deductions_cents);
    return {
      ...base,
      cpp_ei_counted: relief !== null,
      cpp_deduction_cents: relief?.deduction_cents ?? 0,
      cpp_ei_credit_base_cents: relief?.credit_base_cents ?? 0,
      // Paid beyond the year's maximum (more than one employer): returned when filing, so not counted as either.
      cpp_ei_over_maximum_cents: relief?.over_maximum_cents ?? 0,
      taxable_income_cents: r.taxable,
      // The deduction cannot take taxable income below zero; CRA carries the rest forward.
      rrsp_deduction_applied_cents: Math.min(input.rrsp_deduction_cents, beforeRrsp),
      rrsp_deduction_unused_cents: Math.max(0, input.rrsp_deduction_cents - beforeRrsp),
      federal: r.federal,
      provincial: r.provincial,
      total_tax_cents: r.total,
      total_tax_display: display(r.total),
      average_rate_percent: gross > 0 ? roundRatio((r.total / gross) * 100, 2) : null,
      marginal_rate_percent: roundRatio(((more.total - r.total) / RRSP_PROBE_CENTS) * 100, 2),
      marginal_savings_per_1000_rrsp_cents: r.total - less.total,
      requires_user_input:
        relief !== null || input.employment_income_cents === 0
          ? []
          : paid > 0
            ? [`rules data: CPP and EI for ${year}`]
            : ['cpp_contributions_cents, cpp2_contributions_cents and ei_premiums_cents: without them the estimate is too high for an employee' + (listSlips(ctx.db, year).length > 0 ? '. get_income_and_tax_summary has the figures of the T4 or pay stub on file (a pay stub: to its date, not the full year)' : '')],
    };
  },
});

/**
 * A deduction that names every default sub-category of a group (medical: all of Health) covers the group, so rows filed
 * under the parent itself, or under a sub-category the user added, count too.
 */
function withWholeGroups(categories: readonly string[], stored: readonly { name: string; parent: string | null }[]): string[] {
  const out = new Set(categories);
  for (const parent of new Set(DEFAULT_CATEGORIES.map((c) => c.parent))) {
    if (parent === null) continue;
    const leaves = DEFAULT_CATEGORIES.filter((c) => c.parent === parent);
    if (leaves.length < 2 || !leaves.every((c) => categories.includes(c.name))) continue;
    out.add(parent);
    for (const c of stored) if (c.parent === parent) out.add(c.name);
  }
  return [...out];
}

export const listPotentialDeductionsTool = defineTool({
  name: 'list_potential_deductions',
  description:
    'Returns the year\'s spending in categories related to common deductions and credits (child care, medical, donations, ' +
    'tuition, union dues, home office, moving), each with its total, CRA line and CRA page. Medical is one total, less ' +
    'claims an insurer paid into the account. uncategorized is money out with no category: more may be in there. It says ' +
    'nothing about eligibility, which depends on facts the server does not have. Defaults to the previous calendar year. ' +
    'receipt_count, receipts_total_cents: receipts stored with ingest_statement document; include_receipts lists them.',
  inputSchema: {
    tax_year: taxYearInput.optional(),
    include_receipts: z.boolean().default(false).describe('Also list the receipts.'),
    ...sensitiveInput,
  },
  handler: (ctx, a) => {
    const year = a.tax_year ?? Number(localDate(ctx.clock()).slice(0, 4)) - 1;
    const redact = redactor(ctx, a.include_sensitive_detail);
    const receiptRows = ctx.db.prepare(
      `SELECT * FROM documents WHERE kind = 'receipt' AND doc_date BETWEEN ? AND ? AND category IN (SELECT value FROM json_each(?))
       ORDER BY doc_date, document_id`,
    );
    const data = ctx.rules.get(year);
    const from = `${year}-01-01`;
    const to = `${year}-12-31`;
    const sum = ctx.db.prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS total, COUNT(*) AS n FROM transactions
       WHERE txn_date BETWEEN ? AND ? AND is_transfer = 0 AND category IN (SELECT value FROM json_each(?))`,
    );
    const stored = ctx.db.prepare(`SELECT name, parent FROM categories`).all() as { name: string; parent: string | null }[];
    const receipts = ctx.db.prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS total, COUNT(*) AS n FROM documents
       WHERE kind = 'receipt' AND doc_date BETWEEN ? AND ? AND category IN (SELECT value FROM json_each(?))`,
    );
    const allCounted = new Set<string>();
    const shownReceipt = (doc: StoredDocument): Record<string, unknown> => {
      const r = redact(doc.category);
      return { document_id: doc.document_id, date: doc.doc_date, payee: r.hideText ? null : doc.payee, category: r.category, amount_cents: doc.amount_cents, paid_by: paidBy(ctx.db, doc, addDays) };
    };
    const items = (data?.deductions ?? [])
      .map((d) => {
        const counted = withWholeGroups(d.categories, stored);
        for (const c of counted) allCounted.add(c);
        const r = sum.get(from, to, JSON.stringify(counted)) as { total: number; n: number };
        const rc = receipts.get(from, to, JSON.stringify(counted)) as { total: number; n: number };
        return {
          key: d.key,
          description: d.description,
          // The group is named; a health sub-category the user added is counted but not named (it can say what for).
          categories: counted.filter((c) => d.categories.includes(c) || stored.some((s) => s.name === c && s.parent === null)),
          total_cents: -r.total,
          total_display: display(-r.total),
          txn_count: r.n,
          receipt_count: rc.n,
          receipts_total_cents: rc.total,
          ...(a.include_receipts
            ? {
                receipts: (receiptRows.all(from, to, JSON.stringify(counted)) as StoredDocument[]).map(shownReceipt),
              }
            : {}),
          cra_line: d.cra_line,
          url: d.url,
        };
      })
      .filter((d) => d.txn_count > 0 || d.receipt_count > 0);
    const unfiled = ctx.db
      .prepare(
        `SELECT COALESCE(SUM(amount_cents), 0) AS total, COUNT(*) AS n FROM transactions
         WHERE txn_date BETWEEN ? AND ? AND is_transfer = 0 AND amount_cents < 0 AND (category IS NULL OR category = 'Uncategorized')`,
      )
      .get(from, to) as { total: number; n: number };
    return {
      tax_year: year,
      ...rulesMeta(ctx.rules, year),
      potential_deductions: items,
      ...(a.include_receipts
        ? {
            other_receipts: (
              ctx.db
                .prepare(`SELECT * FROM documents WHERE kind = 'receipt' AND doc_date BETWEEN ? AND ? AND (category IS NULL OR category NOT IN (SELECT value FROM json_each(?))) ORDER BY doc_date, document_id`)
                .all(from, to, JSON.stringify([...allCounted])) as StoredDocument[]
            ).map(shownReceipt),
          }
        : {}),
      uncategorized: { total_cents: -unfiled.total, total_display: display(-unfiled.total), txn_count: unfiled.n },
      medical_expense_threshold: data?.medical_expense_threshold ?? null,
      requires_user_input: data && data.deductions.length > 0 ? [] : [`rules data: deductions for ${year}`],
      coverage_warning: coverageWarning(ctx, from, to),
      note: 'Totals are money out minus refunds in these categories. Whether any of it is claimable is not determined here.',
    };
  },
});
