import { z } from 'zod';
import { CARD_CREDIT_SQL, inflowClassifier, unsplitIncomeKind, wordedAs, type InflowKind } from '../../analysis/inflow.js';
import { deleteSlip, getSlip, listSlips, putSlip, slipId, type IncomeSlip } from '../../facts/income-slips.js';
import { localDate } from '../../ingest/dates.js';
import { maskLongNumbers } from '../../ingest/mask.js';
import { sumCents } from '../../money.js';
import { defineTool, ToolError } from '../tool.js';
import { centsInput, coverageWarning, display, isoDateSchema, redactor, sensitiveInput } from './shared.js';

const taxYearInput = z.number().int().min(2000).max(2999); // not-a-figure: plausible tax-year bounds
const payerInput = z.string().trim().min(1).max(60).describe('Employer name as a label, such as "Acme".'); // not-a-figure: character count
const MAX_PAYERS = 25;

const deductions = (s: IncomeSlip): number => sumCents([s.income_tax_deducted_cents, s.cpp_cents, s.cpp2_cents, s.ei_cents, s.ppip_cents]);

const shapeSlip = (s: IncomeSlip): Record<string, unknown> => ({ ...s, total_deducted_cents: deductions(s), after_deductions_cents: s.employment_income_cents - deductions(s) });

export const recordIncomeSlipTool = defineTool({
  name: 'record_income_slip',
  writes: true,
  description:
    'Stores the figures of one T4 slip, or the year-to-date figures of one pay stub: gross employment income and the income ' +
    'tax, CPP and EI deducted. Bank statements show pay after deductions only, so these come from you. One record per payer ' +
    'and tax year: recording again replaces it (`replaced` returns the old figures). A T4 replaces a pay stub; a pay stub ' +
    'does not replace a T4 or a later pay stub. Amounts are positive, as printed. Never give a SIN or an employee number.',
  inputSchema: {
    tax_year: taxYearInput,
    payer: payerInput,
    kind: z.enum(['t4', 'pay_stub']),
    as_of_date: isoDateSchema.optional().describe('pay_stub only, required: the pay date its year-to-date figures run to.'),
    employment_income_cents: centsInput.describe('T4 box 14; on a pay stub, year-to-date gross pay.'),
    income_tax_deducted_cents: centsInput.describe('T4 box 22; on a pay stub, year-to-date income tax.'),
    cpp_cents: centsInput.default(0).describe("T4 box 16 (QPP: box 17), the employee's part."),
    cpp2_cents: centsInput.default(0).describe('Second CPP contributions, T4 box 16A (QPP: 17A).'),
    ei_cents: centsInput.default(0).describe('EI premiums, T4 box 18.'),
    ppip_cents: centsInput.default(0).describe('Quebec parental insurance premiums, T4 box 55.'),
  },
  handler: (ctx, a) => {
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
    const slip: IncomeSlip = {
      slip_id: slipId(a.tax_year, payer),
      tax_year: a.tax_year,
      payer,
      kind: a.kind,
      covers_to: coversTo,
      employment_income_cents: a.employment_income_cents,
      income_tax_deducted_cents: a.income_tax_deducted_cents,
      cpp_cents: a.cpp_cents,
      cpp2_cents: a.cpp2_cents,
      ei_cents: a.ei_cents,
      ppip_cents: a.ppip_cents,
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
        putSlip(ctx.db, slip, now);
        return { recorded: shapeSlip(slip), replaced: old ? shapeSlip(old) : null };
      })
      .immediate();
  },
});

export const removeIncomeSlipTool = defineTool({
  name: 'remove_income_slip',
  writes: true,
  description: 'Removes the T4 or pay stub figures recorded for one payer and tax year, and returns what was removed (null if there was none).',
  inputSchema: { tax_year: taxYearInput, payer: payerInput },
  handler: (ctx, a) => {
    const id = slipId(a.tax_year, maskLongNumbers(a.payer));
    const old = getSlip(ctx.db, id);
    if (old) deleteSlip(ctx.db, id);
    return { removed: old ? shapeSlip(old) : null, remaining_payers: listSlips(ctx.db, a.tax_year).map((s) => s.payer) };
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
    'Returns one calendar year of income and tax. `slips`: gross pay and the tax, CPP and EI deducted, from recorded T4s and ' +
    'pay stubs. `received`: money deposited, by kind and payer: pay (after deductions), benefits, other income, interest, ' +
    'and income of no stated type (filed under Income itself, with bank wording that does not say pay or benefits); `received_total_cents` is their sum. `not_income`: money in left out of that sum ' +
    '(refunds, rewards, transfers, deposits with no category). `taxes`: deducted from pay, paid to and refunded by CRA ' +
    'through the bank, and property tax, all as positive amounts. Gross pay and deposited pay are the same money: never add ' +
    'them. `worded_as_another_category` lists rows whose bank wording says tax or rewards but which are filed elsewhere, so ' +
    'they count where they are filed. `requires_user_input` says which figures are missing. Dates are when money moved: a ' +
    'refund received in one year is usually for the year before.',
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
      slip_totals:
        slips.length === 0
          ? null
          : {
              employment_income_cents: sum((s) => s.employment_income_cents),
              income_tax_deducted_cents: slipTax,
              cpp_cents: sum((s) => s.cpp_cents + s.cpp2_cents),
              ei_cents: sum((s) => s.ei_cents),
              ppip_cents: sum((s) => s.ppip_cents),
              after_deductions_cents: sum((s) => s.employment_income_cents - deductions(s)),
            },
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
