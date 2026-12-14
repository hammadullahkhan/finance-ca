import { z } from 'zod';
import { getFacts } from '../../facts/repository.js';
import { periodicRate, principalFromPayment, project, remainingFrom, scheduledPayment, yearlySummary, PAYMENTS_PER_YEAR, type Compounding, type Frequency, type MortgageTerms, type Projection } from '../../mortgage/engine.js';
import { applyPercent, applyRate } from '../../money.js';
import { latestBalance } from '../../store/repositories/balances.js';
import type { AppContext } from '../context.js';
import { defineTool, ToolError } from '../tool.js';
import { centsInput, display, idInput, isoDateSchema } from './shared.js';
import { localDate } from '../../ingest/dates.js';

interface Loaded {
  account_id: string;
  kind: 'mortgage' | 'loan' | 'line_of_credit';
  terms: MortgageTerms | null;
  facts: Record<string, number | string | boolean>;
  requires_user_input: string[];
  notes: string[];
  balance_source: string | null;
  /** Amount owed (positive) and its date, known even when other terms are missing. */
  owed: number | null;
  owed_as_of: string | null;
}

function loadMortgage(ctx: AppContext, accountId: string | undefined): Loaded {
  const ids = (ctx.db.prepare(`SELECT account_id FROM accounts WHERE kind = 'mortgage' ORDER BY account_id`).all() as { account_id: string }[]).map((r) => r.account_id);
  const today = localDate(ctx.clock());
  // A mortgage paid off or replaced is still on file; it is only meant when named.
  const open = (ctx.db.prepare(`SELECT account_id FROM accounts WHERE kind = 'mortgage' AND (closed_date IS NULL OR closed_date > ?) ORDER BY account_id`).all(today) as { account_id: string }[]).map((r) => r.account_id);
  const loans = ctx.db.prepare(`SELECT account_id FROM accounts WHERE kind = 'loan' ORDER BY account_id`).pluck().all() as string[];
  const lines = ctx.db.prepare(`SELECT account_id FROM accounts WHERE kind = 'line_of_credit' ORDER BY account_id`).pluck().all() as string[];
  const named = [...loans, ...lines];
  const id = accountId ?? (ids.length === 1 ? ids[0] : open.length === 1 ? open[0] : undefined);
  if (id === undefined) {
    throw new ToolError(
      (ids.length === 0
        ? 'no mortgage account; create one with upsert_account_facts (create_account.kind = mortgage) and its terms'
        : `several mortgage accounts (${ids.join(', ')}); give account_id`) + (named.length > 0 ? `. Loans and lines of credit are reported when account_id names one: ${named.join(', ')}` : ''),
    );
  }
  const loan = loans.includes(id);
  const line = lines.includes(id);
  if (!loan && !line && !ids.includes(id)) throw new ToolError(`${id} is not a mortgage, loan or line of credit account`);
  const facts = Object.fromEntries(getFacts(ctx.db, id, today).map((f) => [f.key, f.value]));
  const num = (k: string): number | undefined => (typeof facts[k] === 'number' ? facts[k] : undefined);
  const str = (k: string): string | undefined => (typeof facts[k] === 'string' ? facts[k] : undefined);
  const requires: string[] = [];
  const notes: string[] = [];

  const rate = num('rate_percent');
  const frequency = line ? 'monthly' : (str('payment_frequency') as Frequency | undefined);
  if (rate === undefined) requires.push('rate_percent');
  if (frequency === undefined) requires.push('payment_frequency');
  let compounding = str('compounding') as Compounding | undefined;
  if (loan) {
    compounding = 'monthly';
    notes.push('A loan is taken to compound monthly, as car and personal loans usually do; the loan agreement states it.');
  } else if (line) {
    compounding = 'monthly';
    notes.push('Interest is worked out once a month on the balance on file; the lender uses the balance of each day, and later borrowing is not counted.');
  } else if (compounding === undefined) {
    compounding = 'semi_annual';
    notes.push(
      str('rate_type') === 'variable'
        ? 'compounding not on file: semi-annual assumed, but variable-rate mortgages often compound monthly; the mortgage contract states it.'
        : 'compounding not on file: semi-annual assumed (the legal convention for Canadian fixed-rate mortgages).',
    );
  }

  // Current balance: the latest statement or stated balance, else the principal at the start of the term.
  const bal = latestBalance(ctx.db, id, today);
  let owed: number | undefined;
  let asOf: string | undefined;
  let balanceSource: string | null = null;
  const start = str('term_start_date');
  const end = str('term_end_date');
  // A loan's length is often known only as its first and last day.
  const months = num('amortization_months') ?? (loan && start !== undefined && end !== undefined ? monthsBetween(start, end) : undefined);
  const statedPayment = num('payment_cents');
  const borrowed =
    loan && num('original_principal_cents') === undefined && statedPayment !== undefined && rate !== undefined && frequency !== undefined && months !== undefined
      ? principalFromPayment(statedPayment, rate, compounding, frequency, months)
      : null;
  if (bal) {
    owed = -bal.balance_cents;
    asOf = bal.as_of_date;
    balanceSource = bal.source;
  } else if (num('original_principal_cents') !== undefined && str('term_start_date') !== undefined) {
    owed = num('original_principal_cents');
    asOf = str('term_start_date');
    balanceSource = 'original_principal_at_term_start';
  } else if (borrowed !== null && start !== undefined) {
    owed = borrowed;
    asOf = start;
    balanceSource = 'computed_from_payment_rate_and_length';
    notes.push('Neither the balance nor the amount borrowed is on file: the amount borrowed is computed from the payment, rate and length. A payment that also covers insurance, or a different first payment, makes it wrong; the lender states the balance.');
  } else {
    requires.push(
      line
        ? 'balance_cents'
        : loan
        ? 'balance_cents (or term_start_date with either original_principal_cents, or payment_cents and amortization_months)'
        : 'balance_cents (or original_principal_cents and term_start_date)',
    );
  }

  let payment = statedPayment;
  const interestOnly = line && payment === undefined;
  if (interestOnly) {
    if (rate !== undefined && owed !== undefined) payment = applyRate(Math.max(0, owed), periodicRate(rate, compounding, PAYMENTS_PER_YEAR.monthly));
    notes.push('No payment_cents on file: each payment is taken to be the interest of that month alone, which never pays the balance off.');
  } else if (payment === undefined && rate !== undefined && frequency !== undefined) {
    const principal = num('original_principal_cents');
    if (principal !== undefined && months !== undefined) {
      payment = scheduledPayment(principal, rate, compounding, frequency, months);
      notes.push('payment_cents not on file: computed from original principal, rate and amortization. Lenders round differently; the stated payment is more exact.');
    } else {
      requires.push('payment_cents (or original_principal_cents and amortization_months)');
    }
  }

  // Counted from the start of the loan, so only when the projection starts there.
  const lastPayment = loan && !bal && months !== undefined && frequency !== undefined ? { final_payment_number: Math.round((months * PAYMENTS_PER_YEAR[frequency]) / 12) } : {};
  const terms =
    rate !== undefined && frequency !== undefined && owed !== undefined && asOf !== undefined && payment !== undefined
      ? { balance_cents: owed, balance_as_of: asOf, rate_percent: rate, compounding, frequency, payment_cents: payment, term_end_date: str('term_end_date') ?? null, ...(interestOnly ? { interest_only: true } : {}), ...lastPayment }
      : null;
  if (!loan && !line && terms && terms.term_end_date === null) notes.push('term_end_date not on file: no term-end figures.');
  if (terms?.term_end_date && terms.term_end_date < today) {
    notes.push(
      loan
        ? `The loan's last payment on file was due ${terms.term_end_date}.`
        : `The term on file ended ${terms.term_end_date}: the rate and payment stored here may be from before the renewal.`,
    );
  }
  if (num('prepayment_privilege_percent') !== undefined && num('original_principal_cents') === undefined) {
    notes.push('The prepayment privilege is a share of the original principal, and original_principal_cents is not on file: its yearly amount is unknown.');
  }
  return { account_id: id, kind: loan ? 'loan' : line ? 'line_of_credit' : 'mortgage', terms, facts, requires_user_input: requires, notes, balance_source: balanceSource, owed: owed ?? null, owed_as_of: asOf ?? null };
}

/** Whole months from one date to another, to the nearest: "2026-05-02" to "2033-05-01" is 84. */
const monthsBetween = (from: string, to: string): number | undefined => {
  const part = (d: string, a: number, b: number): number => Number(d.slice(a, b));
  const n = (part(to, 0, 4) - part(from, 0, 4)) * 12 + part(to, 5, 7) - part(from, 5, 7) + Math.round((part(to, 8, 10) - part(from, 8, 10)) / 30); // not-a-figure: days in a month
  return n > 0 ? n : undefined;
};

/** Counted from today, like get_mortgage_summary: the balance a projection starts from may be months old. */
const summaryOf = (p: Projection, terms: MortgageTerms, today: string): Record<string, unknown> => {
  const left = remainingFrom(p, terms, today);
  return {
    payoff_date: p.payoff_date,
    months_to_payoff: left.months,
    payments: p.payoff_date === null ? null : left.payments,
    balance_at_term_end_cents: p.balance_at_term_end_cents,
    total_interest_to_term_cents: left.interest_to_term_cents,
    total_interest_cents: left.interest_cents,
    total_interest_display: left.interest_cents === null ? null : display(left.interest_cents),
    payment_after_renewal_cents: p.payment_after_renewal_cents,
    negative_amortization: p.negative_amortization,
  };
};

export const getMortgageSummaryTool = defineTool({
  name: 'get_mortgage_summary',
  description:
    'Returns the stored mortgage terms (entered with upsert_account_facts), the latest balance on file and its date, ' +
    'scheduled_balance_today_cents (that balance after the payments scheduled since, assuming each was made), the payment, how the next one splits into interest and principal, and what the current payment implies if nothing changes: payoff date and, counted from today, months remaining and interest still to pay to the ' +
    'end of the term and in total, and the annual prepayment privilege in cents. Missing terms are listed in ' +
    'requires_user_input. Canadian fixed-rate mortgages compound semi-annually; that is the default. account_id may also name a ' +
    'loan (car, personal): its balance can be worked out from the payment, rate, length and start date when nothing else is known; or a line of credit, such as a HELOC: ' +
    'with no payment_cents on file its payment is the interest alone.',
  inputSchema: { account_id: idInput.optional().describe('Needed for a loan or a line of credit, or when there is more than one mortgage.') },
  handler: (ctx, a) => {
    const m = loadMortgage(ctx, a.account_id);
    const p = m.terms ? project(m.terms) : null;
    // What is left counts from the last payment scheduled up to today, not from the date of the balance on file.
    const left = p && m.terms ? remainingFrom(p, m.terms, localDate(ctx.clock())) : null;
    const principal = typeof m.facts.original_principal_cents === 'number' ? m.facts.original_principal_cents : null;
    const privilege = typeof m.facts.prepayment_privilege_percent === 'number' ? m.facts.prepayment_privilege_percent : null;
    const nextInterest = left && m.terms ? applyRate(Math.max(0, left.balance_cents), periodicRate(m.terms.rate_percent, m.terms.compounding, PAYMENTS_PER_YEAR[m.terms.frequency])) : null;
    return {
      account_id: m.account_id,
      kind: m.kind,
      lender: m.facts.lender ?? null,
      rate_type: m.facts.rate_type ?? null,
      rate_percent: m.terms?.rate_percent ?? null,
      compounding: m.terms?.compounding ?? null,
      original_principal_cents: principal,
      current_balance_cents: m.owed === null ? null : -m.owed,
      balance_as_of: m.owed_as_of,
      // Where the schedule puts the balance now, when the one on file is older: arithmetic, not a lender's figure.
      scheduled_balance_today_cents: left ? 0 - left.balance_cents : null,
      balance_source: m.balance_source,
      payment_cents: m.terms ? -m.terms.payment_cents : null,
      next_payment_interest_cents: nextInterest,
      next_payment_principal_cents: nextInterest === null || !left || !m.terms ? null : Math.min(Math.max(0, left.balance_cents), m.terms.payment_cents - nextInterest),
      payment_frequency: m.terms?.frequency ?? null,
      payments_per_year: m.terms ? PAYMENTS_PER_YEAR[m.terms.frequency] : null,
      term_end_date: m.terms?.term_end_date ?? null,
      amortization_months_remaining: left?.months ?? null,
      payoff_date: p?.payoff_date ?? null,
      interest_to_term_end_cents: left?.interest_to_term_cents ?? null,
      balance_at_term_end_cents: p?.balance_at_term_end_cents ?? null,
      total_interest_remaining_cents: left?.interest_cents ?? null,
      prepayment_privilege_percent: privilege,
      prepayment_privilege_annual_cents: principal !== null && privilege !== null ? applyPercent(principal, privilege) : null,
      negative_amortization: p?.negative_amortization ?? null,
      requires_user_input: m.requires_user_input,
      notes: m.notes,
    };
  },
});

/** Payments listed per projection with schedule: 'full' (ten years weekly, over 40 years monthly). */
const MAX_FULL_ROWS = 520; // not-a-figure: row cap

export const projectMortgageTool = defineTool({
  name: 'project_mortgage',
  description:
    'Deterministic amortization of the stored mortgage, or of the loan or line of credit account_id names: a baseline and a scenario side by side. The scenario may add ' +
    'extra_monthly_cents (spread over each payment after today), another regular payment (payment_cents), a lump sum on a date, and a rate at renewal (the caller supplies ' +
    'the rate; the server never predicts one). At renewal both baseline and scenario re-amortize over the baseline ' +
    'remaining amortization; amortization_months_at_renewal gives the scenario a fresh one instead. Returns balance at term end, payoff date and, counted from today, months to payoff, payments left and interest to term end and in total; months ' +
    'saved and interest saved vs baseline, whether the lump sum exceeds the annual prepayment privilege, and a ' +
    'schedule from the balance on file (yearly by default; full per-payment on request, at most 520 rows each). Amounts owed are positive in this tool’s ' +
    'schedule. lump_sum_applied_cents says how much of the lump sum applied (0 if dated after payoff). Under ' +
    'negative_amortization total interest is null: the loan never ends.',
  inputSchema: {
    account_id: idInput.optional(),
    extra_monthly_cents: centsInput.optional(),
    payment_cents: centsInput
      .positive()
      .optional()
      .describe('A regular payment in place of the one on file, per payment (not per month), from today until a renewal sets a new one. For a line of credit, the amount paid each month.'),
    lump_sum_cents: centsInput.positive().optional(),
    lump_sum_date: isoDateSchema.optional(),
    rate_at_renewal_percent: z.number().min(0).max(100).optional().describe('Used in both the baseline and the scenario.'),
    amortization_months_at_renewal: z.number().int().min(12).max(480).optional().describe('Scenario only: the length chosen at renewal, e.g. 300 for 25 years. The rate stays as it is unless rate_at_renewal_percent is given.'), // not-a-figure: months
    schedule: z.enum(['none', 'yearly', 'full']).default('yearly'),
  },
  handler: (ctx, a) => {
    if ((a.lump_sum_cents === undefined) !== (a.lump_sum_date === undefined)) throw new ToolError('lump_sum_cents and lump_sum_date go together');
    const m = loadMortgage(ctx, a.account_id);
    if (!m.terms) return { account_id: m.account_id, requires_user_input: m.requires_user_input, notes: m.notes };
    if (a.lump_sum_date !== undefined && a.lump_sum_date < m.terms.balance_as_of) {
      throw new ToolError(`lump_sum_date ${a.lump_sum_date} is before the balance this projection starts from (${m.terms.balance_as_of})`);
    }
    if (a.rate_at_renewal_percent !== undefined || a.amortization_months_at_renewal !== undefined) {
      if (m.kind !== 'mortgage') throw new ToolError(`${m.account_id} is a ${m.kind === 'loan' ? 'loan' : 'line of credit'}: it has no renewal, so rate_at_renewal_percent and amortization_months_at_renewal do not apply`);
      if (m.terms.term_end_date === null) throw new ToolError('term_end_date (the renewal date) is not on file, so a renewal cannot be worked out; store it with upsert_account_facts');
    }
    const today = localDate(ctx.clock());
    const noRenewal = project(m.terms);
    const renewal = { rate_at_renewal_percent: a.rate_at_renewal_percent, renewal_amortization_end: noRenewal.payoff_date ?? undefined };
    const baseline = project(m.terms, renewal);
    const scenario = project(
      m.terms,
      { ...renewal, renewal_amortization_months: a.amortization_months_at_renewal, payment_cents: a.payment_cents, extra_monthly_cents: a.extra_monthly_cents, extra_after: today, lump_sum_cents: a.lump_sum_cents, lump_sum_date: a.lump_sum_date },
    );
    const principal = typeof m.facts.original_principal_cents === 'number' ? m.facts.original_principal_cents : null;
    const privilege = typeof m.facts.prepayment_privilege_percent === 'number' ? m.facts.prepayment_privilege_percent : null;
    const privilegeCents = principal !== null && privilege !== null ? applyPercent(principal, privilege) : null;
    // A weekly schedule over 30 years is ~1,560 rows per projection (~400 KB for both): the full schedule stops at
    // MAX_FULL_ROWS and says how many rows there are.
    const sched = (p: Projection): unknown =>
      a.schedule === 'none' ? undefined : a.schedule === 'yearly' ? yearlySummary(p.schedule) : p.schedule.slice(0, MAX_FULL_ROWS);
    const full = (p: Projection): Record<string, unknown> =>
      a.schedule === 'full' ? { schedule_rows_total: p.schedule.length, schedule_truncated: p.schedule.length > MAX_FULL_ROWS } : {};
    return {
      account_id: m.account_id,
      counted_from: today,
      inputs: { balance_cents: m.terms.balance_cents, balance_as_of: m.terms.balance_as_of, rate_percent: m.terms.rate_percent, payment_cents: m.terms.payment_cents, payment_frequency: m.terms.frequency, compounding: m.terms.compounding, term_end_date: m.terms.term_end_date },
      baseline: { ...summaryOf(baseline, m.terms, today), schedule: sched(baseline), ...full(baseline) },
      scenario: { ...summaryOf(scenario, m.terms, today), lump_sum_applied_cents: scenario.lump_sum_applied_cents, schedule: sched(scenario), ...full(scenario) },
      months_saved_vs_baseline: baseline.months_to_payoff !== null && scenario.months_to_payoff !== null ? baseline.months_to_payoff - scenario.months_to_payoff : null,
      interest_saved_vs_baseline_cents:
        baseline.total_interest_cents === null || scenario.total_interest_cents === null ? null : baseline.total_interest_cents - scenario.total_interest_cents,
      prepayment_privilege_annual_cents: privilegeCents,
      lump_sum_exceeds_annual_privilege: a.lump_sum_cents === undefined || privilegeCents === null ? null : a.lump_sum_cents > privilegeCents,
      notes: [
        ...m.notes,
        ...(a.rate_at_renewal_percent === undefined && m.terms.term_end_date && m.kind === 'mortgage' ? ['No renewal rate given: the current rate is assumed to continue after the term.'] : []),
        ...(a.lump_sum_cents !== undefined ? ['Prepayments already made this year are not known; the privilege check compares this lump sum alone.'] : []),
      ],
    };
  },
});
