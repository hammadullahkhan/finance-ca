import { z } from 'zod';
import { CARD_CREDIT_SQL, inflowClassifier, unsplitIncomeKind, wordedAs, type InflowKind } from '../../analysis/inflow.js';
import { deleteSlip, getSlip, listSlips, putSlip, slipId, type IncomeSlip } from '../../facts/income-slips.js';
import { localDate } from '../../ingest/dates.js';
import { maskLongNumbers } from '../../ingest/mask.js';
import { sumCents } from '../../money.js';
import { defineTool, ToolError } from '../tool.js';
import { forgetDocumentFiles } from '../../facts/documents.js';
import { markFileStored, readSourceFile, sourceFileInput } from './source-file.js';
import { centsInput, coverageWarning, display, isoDateSchema, redactor, sensitiveInput } from './shared.js';

const taxYearInput = z.number().int().min(2000).max(2999); // not-a-figure: plausible tax-year bounds
const payerInput = z.string().trim().min(1).max(60).describe('Employer name as a label, such as "Acme".'); // not-a-figure: character count
const personInput = z
  .string()
  .trim()
  .min(1)
  .max(40) // not-a-figure: character count
  .optional()
  .describe('Whose slip, when the household has two earners: a label such as "me" or "spouse", not a name.');
const MAX_PAYERS = 25;

const deductions = (s: IncomeSlip): number => sumCents([s.income_tax_deducted_cents, s.cpp_cents, s.cpp2_cents, s.ei_cents, s.ppip_cents, s.rpp_cents, s.union_dues_cents]);

const shapeSlip = (s: IncomeSlip): Record<string, unknown> => ({ ...s, total_deducted_cents: deductions(s), after_deductions_cents: s.employment_income_cents - deductions(s) });

export const recordIncomeSlipTool = defineTool({
  name: 'record_income_slip',
  writes: true,
  description:
    'Stores the figures of one T4, or the year-to-date figures of one pay stub: statements show pay after deductions only, ' +
    'so these come from the user. One record per payer, tax year and person: recording again replaces it, but a pay stub never ' +
    'replaces a T4 or a later pay stub. Amounts are positive, as printed. Never give a SIN or an employee number.',
  inputSchema: {
    tax_year: taxYearInput,
    payer: payerInput,
    person: personInput,
    kind: z.enum(['t4', 'pay_stub']),
    as_of_date: isoDateSchema.optional().describe('pay_stub only, required: the pay date its year-to-date figures run to.'),
    employment_income_cents: centsInput.describe('T4 box 14; on a pay stub, year-to-date gross pay.'),
    income_tax_deducted_cents: centsInput.describe('T4 box 22; on a pay stub, year-to-date income tax.'),
    cpp_cents: centsInput.default(0).describe("T4 box 16 (QPP: box 17), the employee's part."),
    cpp2_cents: centsInput.default(0).describe('Second CPP contributions, T4 box 16A (QPP: 17A).'),
    ei_cents: centsInput.default(0).describe('EI premiums, T4 box 18.'),
    ppip_cents: centsInput.default(0).describe('Quebec parental insurance premiums, T4 box 55.'),
    rpp_cents: centsInput.default(0).describe('Pension plan contributions, T4 box 20.'),
    union_dues_cents: centsInput.default(0).describe('Union dues, T4 box 44.'),
    source_file: sourceFileInput,
  },
  handler: (ctx, a) => {
    const file = a.source_file === undefined ? undefined : readSourceFile(ctx, a.source_file);
    const now = ctx.clock();
    const today = localDate(now);
    const year = String(a.tax_year);
    if (year > today.slice(0, 4)) throw new ToolError(`tax_year ${year} has not started; today is ${today}`);
    let coversTo = `${year}-12-31`;
    if (a.kind === 'pay_stub') {
      if (a.as_of_date === undefined) throw new ToolError('a pay_stub needs as_of_date: the pay date its year-to-date figures run to');
      if (a.as_of_date.slice(0, 4) !== year) throw new ToolError(`as_of_date ${a.as_of_date} is not in tax_year ${year}`);
      if (a.as_of_date > today) throw new ToolError(`as_of_date ${a.as_of_date} is after today (${today})`);
      coversTo = a.as_of_date;
    } else if (a.as_of_date !== undefined) {
      throw new ToolError('as_of_date applies to a pay_stub; a T4 covers the whole tax year');
    }
    const payer = maskLongNumbers(a.payer);
    const person = a.person === undefined ? null : maskLongNumbers(a.person);
    const slip: IncomeSlip = {
      slip_id: slipId(a.tax_year, payer, person),
      tax_year: a.tax_year,
      payer,
      person,
      kind: a.kind,
      covers_to: coversTo,
      employment_income_cents: a.employment_income_cents,
      income_tax_deducted_cents: a.income_tax_deducted_cents,
      cpp_cents: a.cpp_cents,
      cpp2_cents: a.cpp2_cents,
      ei_cents: a.ei_cents,
      ppip_cents: a.ppip_cents,
      rpp_cents: a.rpp_cents,
      union_dues_cents: a.union_dues_cents,
    };
    if (deductions(slip) > slip.employment_income_cents) {
      throw new ToolError(
        `the deductions (${display(deductions(slip))}) are more than the employment income (${display(slip.employment_income_cents)}); every amount is in cents. Nothing was stored.`,
      );
    }
    return ctx.db
      .transaction(() => {
        const old = getSlip(ctx.db, slip.slip_id);
        if (old && slip.kind === 'pay_stub' && (old.kind === 't4' || old.covers_to > slip.covers_to)) {
          const what = old.kind === 't4' ? 'a T4' : `a pay stub to ${old.covers_to}`;
          throw new ToolError(`${what} is already recorded for ${old.payer} in ${year}, and this pay stub would replace it with older figures. Nothing was stored; remove_income_slip removes it first.`);
        }
        // The same payer with and without a person: one slip recorded twice, or two people's. Only the user knows.
        const others = listSlips(ctx.db, a.tax_year).filter((s) => s.slip_id !== slip.slip_id && slipId(s.tax_year, s.payer) === slipId(a.tax_year, payer) && (s.person === null || person === null));
        putSlip(ctx.db, slip, now);
        if (file) markFileStored(ctx, file, `income_slip:${slip.slip_id}`);
        return {
          recorded: shapeSlip(slip),
          replaced: old ? shapeSlip(old) : null,
          ...(others.length > 0
            ? { same_payer_also_recorded: others.map(shapeSlip), note: 'The same payer is also recorded with no person, or for another one. If it is the same slip, it now counts twice: remove_income_slip removes one.' }
            : {}),
        };
      })
      .immediate();
  },
});

export const removeIncomeSlipTool = defineTool({
  name: 'remove_income_slip',
  writes: true,
  description: 'Removes the T4 or pay stub figures recorded for one payer and tax year, and returns what was removed (null if there was none).',
  inputSchema: { tax_year: taxYearInput, payer: payerInput, person: personInput },
  handler: (ctx, a) => {
    const id = slipId(a.tax_year, maskLongNumbers(a.payer), a.person === undefined ? null : maskLongNumbers(a.person));
    const old = getSlip(ctx.db, id);
    if (old) {
      deleteSlip(ctx.db, id);
      forgetDocumentFiles(ctx.db, `income_slip:${id}`);
    }
    return { removed: old ? shapeSlip(old) : null, remaining_payers: listSlips(ctx.db, a.tax_year).map((s) => (s.person === null ? s.payer : `${s.payer} (${s.person})`)) };
  },
});

interface Row {
  txn_date: string;
  amount_cents: number;
  category: string | null;
  payer: string;
  raw_description: string;
  is_transfer: number;
  card_credit: number;
}

interface PayerTotal {
  payer: string | null;
  category: string | null;
  total_cents: number;
  txn_count: number;
  first_date: string;
  last_date: string;
}

export const getIncomeAndTaxSummaryTool = defineTool({
  name: 'get_income_and_tax_summary',
  description:
    'Returns one calendar year of income and tax. `slips`: gross pay and the tax, CPP and EI deducted, from recorded T4s ' +
    'and pay stubs, also per person when two are recorded. `received`: money deposited, by kind and payer: pay (after ' +
    'deductions), benefits, other income, interest, income of no stated type; received_total_cents is their sum. Slips and ' +
    'deposited pay are the same money: never add them. `not_income`: refunds, rewards, transfers and deposits with no ' +
    'category, left out of that sum. `taxes`: deducted from pay, paid to and refunded by CRA, and property tax, as positive ' +
    'amounts. `worded_as_another_category`: rows whose bank wording says tax or rewards but which are filed, and counted, ' +
    'elsewhere. Dates are when money moved: a tax refund is usually for the year before.',
  inputSchema: {
    tax_year: taxYearInput.optional().describe('Defaults to the current year.'),
    ...sensitiveInput,
  },
  handler: (ctx, a) => {
    const today = localDate(ctx.clock());
    const year = a.tax_year ?? Number(today.slice(0, 4));
    const from = `${String(year)}-01-01`;
    const yearEnd = `${String(year)}-12-31`;
    if (from > today) throw new ToolError(`tax_year ${String(year)} has not started; today is ${today}`);
    const to = yearEnd < today ? yearEnd : today;

    const rows = ctx.db
      .prepare(
        `SELECT txn_date, amount_cents, category, COALESCE(merchant, raw_description) AS payer, raw_description, is_transfer, ${CARD_CREDIT_SQL} AS card_credit
         FROM transactions t WHERE txn_date BETWEEN ? AND ? ORDER BY txn_date, id`,
      )
      .all(from, yearEnd) as Row[];
    const byCategory = inflowClassifier(ctx.db);
    const kindOfRow = (r: Row): InflowKind => {
      const kind = byCategory(r.category, r.card_credit);
      return kind === 'income_unsplit' ? unsplitIncomeKind(r.raw_description) : kind;
    };
    const redact = redactor(ctx, a.include_sensitive_detail);

    const byPayer = (list: readonly Row[]): { total_cents: number; txn_count: number; payers: PayerTotal[]; payers_not_listed: number } => {
      const groups = new Map<string, PayerTotal>();
      for (const r of list) {
        const shown = redact(r.category);
        const payer = shown.hideText ? null : r.payer;
        const key = JSON.stringify([payer, shown.category]);
        const g = groups.get(key) ?? { payer, category: shown.category, total_cents: 0, txn_count: 0, first_date: r.txn_date, last_date: r.txn_date };
        g.total_cents += r.amount_cents;
        g.txn_count++;
        g.last_date = r.txn_date;
        groups.set(key, g);
      }
      const all = [...groups.values()].sort((x, y) => Math.abs(y.total_cents) - Math.abs(x.total_cents) || (x.first_date < y.first_date ? -1 : 1));
      return { total_cents: total(list), txn_count: list.length, payers: all.slice(0, MAX_PAYERS), payers_not_listed: Math.max(0, all.length - MAX_PAYERS) };
    };
    const total = (list: readonly Row[]): number => sumCents(list.map((r) => r.amount_cents));

    const own = rows.filter((r) => r.is_transfer === 0);
    const of = (kind: InflowKind): Row[] => own.filter((r) => kindOfRow(r) === kind);
    const moneyIn = (list: readonly Row[]): Row[] => list.filter((r) => r.amount_cents > 0);

    // A negative row in an income category reverses a deposit, so those net. Interest paid is a cost, not negative income.
    const received = { pay: of('pay'), benefits: of('benefits'), other_income: of('other_income'), interest: moneyIn(of('interest')), income_of_no_stated_type: of('income_unsplit') };
    const isPropertyTax = (r: Row): boolean => r.category === 'Property Tax';
    const tax = of('income_tax');
    const paidToCra = -total(tax.filter((r) => r.amount_cents < 0));
    const refundedByCra = total(moneyIn(tax));

    const slips = listSlips(ctx.db, year);
    const sum = (pick: (s: IncomeSlip) => number): number => sumCents(slips.map(pick));
    const totalsOf = (list: readonly IncomeSlip[]): Record<string, number> => {
      const add = (pick: (s: IncomeSlip) => number): number => sumCents(list.map(pick));
      return {
        employment_income_cents: add((s) => s.employment_income_cents),
        income_tax_deducted_cents: add((s) => s.income_tax_deducted_cents),
        cpp_cents: add((s) => s.cpp_cents + s.cpp2_cents),
        ei_cents: add((s) => s.ei_cents),
        ppip_cents: add((s) => s.ppip_cents),
        rpp_cents: add((s) => s.rpp_cents),
        union_dues_cents: add((s) => s.union_dues_cents),
        after_deductions_cents: add((s) => s.employment_income_cents - deductions(s)),
      };
    };
    const people = [...new Set(slips.map((s) => s.person?.toLowerCase() ?? null))];
    const slipTax = sum((s) => s.income_tax_deducted_cents);

    const missing: string[] = [];
    const payNames = new Set(received.pay.map((r) => r.payer)).size;
    const lastPay = received.pay.at(-1)?.txn_date;
    const slipsTo = slips.reduce((d, s) => (s.covers_to > d ? s.covers_to : d), '');
    if (slips.length === 0) missing.push(`T4 or year-to-date pay stub figures for ${String(year)} (record_income_slip): statements show pay after deductions only, so gross pay and the tax taken off it are unknown`);
    else {
      if (payNames > slips.length) missing.push(`pay was deposited under ${String(payNames)} payer names, and ${String(slips.length)} T4 or pay stub is recorded: the slip figures may not cover every employer`);
      if (lastPay !== undefined && lastPay > slipsTo) missing.push(`the pay stub figures run to ${slipsTo}, and pay was deposited up to ${lastPay}`);
    }

    const misfiled = rows.filter((r) => {
      const as = wordedAs(r.raw_description);
      if (as === null || r.category === as) return false;
      const shown = redact(r.category);
      if (shown.redacted && !redact.redactAll) return false; // a health row: its wording is withheld
      const kind = kindOfRow(r);
      return as === 'Income Tax' ? !isPropertyTax(r) : ['pay', 'benefits', 'other_income', 'income_unsplit'].includes(kind);
    });

    const receivedTotal = sumCents(Object.values(received).map(total));
    return {
      tax_year: year,
      period: { from, to },
      slips: slips.map(shapeSlip),
      slip_totals: slips.length === 0 ? null : totalsOf(slips),
      // Tax is worked out for each person alone, so estimate_tax needs these, not the household's total.
      ...(people.length > 1
        ? { slip_totals_by_person: people.map((p) => ({ person: slips.find((s) => (s.person?.toLowerCase() ?? null) === p)?.person ?? null, ...totalsOf(slips.filter((s) => (s.person?.toLowerCase() ?? null) === p)) })) }
        : {}),
      received: Object.fromEntries(Object.entries(received).map(([k, list]) => [k, byPayer(list)])),
      received_total_cents: receivedTotal,
      received_total_display: display(receivedTotal),
      not_income: {
        refunds_and_rewards: byPayer(of('refunds_and_rewards')),
        purchase_refunds_cents: total(moneyIn(of('spending').filter((r) => !isPropertyTax(r)))),
        deposits_with_no_category: byPayer(moneyIn(of('uncategorized'))),
        transfers_in_cents: total(moneyIn(rows.filter((r) => r.is_transfer === 1))),
      },
      taxes: {
        income_tax_deducted_from_pay_cents: slips.length === 0 ? null : slipTax,
        income_tax_paid_to_cra_cents: paidToCra,
        income_tax_refunded_cents: refundedByCra,
        // Cash basis: what left in the year, less what came back in it.
        income_tax_net_cents: slips.length === 0 ? null : slipTax + paidToCra - refundedByCra,
        property_tax_cents: -total(own.filter(isPropertyTax)),
      },
      worded_as_another_category: (['Income Tax', 'Refunds'] as const)
        .map((as) => ({ worded_as: as, ...byPayer(misfiled.filter((r) => wordedAs(r.raw_description) === as)) }))
        .filter((g) => g.txn_count !== 0),
      requires_user_input: missing,
      coverage_warning: coverageWarning(ctx, from, to),
    };
  },
});
