import { z } from 'zod';
import { getFacts } from '../../facts/repository.js';
import { project, scheduledPayment, yearlySummary, PAYMENTS_PER_YEAR, type Compounding, type Frequency, type MortgageTerms, type Projection } from '../../mortgage/engine.js';
import { applyPercent } from '../../money.js';
import { latestBalance } from '../../store/repositories/balances.js';
import type { AppContext } from '../context.js';
import { defineTool, ToolError } from '../tool.js';
import { centsInput, display, idInput, isoDateSchema } from './shared.js';
import { localDate } from '../../ingest/dates.js';

interface Loaded {
  account_id: string;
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
  const id = accountId ?? (ids.length === 1 ? ids[0] : undefined);
  if (id === undefined) {
    throw new ToolError(
      ids.length === 0
        ? 'no mortgage account; create one with upsert_account_facts (create_account.kind = mortgage) and its terms'
        : `several mortgage accounts (${ids.join(', ')}); give account_id`,
    );
  }
  if (!ids.includes(id)) throw new ToolError(`${id} is not a mortgage account`);
  const today = localDate(ctx.clock());
  const facts = Object.fromEntries(getFacts(ctx.db, id, today).map((f) => [f.key, f.value]));
  const num = (k: string): number | undefined => (typeof facts[k] === 'number' ? facts[k] : undefined);
  const str = (k: string): string | undefined => (typeof facts[k] === 'string' ? facts[k] : undefined);
  const requires: string[] = [];
  const notes: string[] = [];

  const rate = num('rate_percent');
  const frequency = str('payment_frequency') as Frequency | undefined;
  if (rate === undefined) requires.push('rate_percent');
  if (frequency === undefined) requires.push('payment_frequency');
  let compounding = str('compounding') as Compounding | undefined;
  if (compounding === undefined) {
    compounding = 'semi_annual';
    notes.push('compounding not on file: semi-annual assumed (the legal convention for Canadian fixed-rate mortgages).');
  }

  // Current balance: the latest statement or stated balance, else the principal at the start of the term.
  const bal = latestBalance(ctx.db, id, today);
  let owed: number | undefined;
  let asOf: string | undefined;
  let balanceSource: string | null = null;
  if (bal) {
    owed = -bal.balance_cents;
    asOf = bal.as_of_date;
    balanceSource = bal.source;
  } else if (num('original_principal_cents') !== undefined && str('term_start_date') !== undefined) {
    owed = num('original_principal_cents');
    asOf = str('term_start_date');
    balanceSource = 'original_principal_at_term_start';
  } else {
    requires.push('balance_cents (or original_principal_cents and term_start_date)');
  }

  let payment = num('payment_cents');
  if (payment === undefined && rate !== undefined && frequency !== undefined) {
    const principal = num('original_principal_cents');
    const months = num('amortization_months');
    if (principal !== undefined && months !== undefined) {
      payment = scheduledPayment(principal, rate, compounding, frequency, months);
      notes.push('payment_cents not on file: computed from original principal, rate and amortization. Lenders round differently; the stated payment is more exact.');
    } else {
      requires.push('payment_cents (or original_principal_cents and amortization_months)');
    }
  }

  const terms =
    rate !== undefined && frequency !== undefined && owed !== undefined && asOf !== undefined && payment !== undefined
      ? { balance_cents: owed, balance_as_of: asOf, rate_percent: rate, compounding, frequency, payment_cents: payment, term_end_date: str('term_end_date') ?? null }
      : null;
  if (terms && terms.term_end_date === null) notes.push('term_end_date not on file: no term-end figures.');
  return { account_id: id, terms, facts, requires_user_input: requires, notes, balance_source: balanceSource, owed: owed ?? null, owed_as_of: asOf ?? null };
}

const summaryOf = (p: Projection): Record<string, unknown> => ({
  payoff_date: p.payoff_date,
  months_to_payoff: p.months_to_payoff,
  payments: p.payments,
  balance_at_term_end_cents: p.balance_at_term_end_cents,
  total_interest_to_term_cents: p.total_interest_to_term_cents,
  total_interest_cents: p.total_interest_cents,
  total_interest_display: display(p.total_interest_cents),
  payment_after_renewal_cents: p.payment_after_renewal_cents,
  negative_amortization: p.negative_amortization,
});

export const getMortgageSummaryTool = defineTool({
  name: 'get_mortgage_summary',
  description:
    'Returns the stored mortgage terms (entered with upsert_account_facts), the current balance and its date, the ' +
    'payment, and what the current payment implies if nothing changes: payoff date, months remaining, interest to the ' +
    'end of the term and in total, and the annual prepayment privilege in cents. Missing terms are listed in ' +
    'requires_user_input. Canadian fixed-rate mortgages compound semi-annually; that is the default.',
  inputSchema: { account_id: idInput.optional().describe('Needed only when there is more than one mortgage.') },
  handler: (ctx, a) => {
    const m = loadMortgage(ctx, a.account_id);
    const p = m.terms ? project(m.terms) : null;
    const principal = typeof m.facts.original_principal_cents === 'number' ? m.facts.original_principal_cents : null;
    const privilege = typeof m.facts.prepayment_privilege_percent === 'number' ? m.facts.prepayment_privilege_percent : null;
    return {
      account_id: m.account_id,
      lender: m.facts.lender ?? null,
      rate_type: m.facts.rate_type ?? null,
      rate_percent: m.terms?.rate_percent ?? null,
      compounding: m.terms?.compounding ?? null,
      original_principal_cents: principal,
      current_balance_cents: m.owed === null ? null : -m.owed,
      balance_as_of: m.owed_as_of,
      balance_source: m.balance_source,
      payment_cents: m.terms ? -m.terms.payment_cents : null,
      payment_frequency: m.terms?.frequency ?? null,
      payments_per_year: m.terms ? PAYMENTS_PER_YEAR[m.terms.frequency] : null,
      term_end_date: m.terms?.term_end_date ?? null,
      amortization_months_remaining: p?.months_to_payoff ?? null,
      payoff_date: p?.payoff_date ?? null,
      interest_to_term_end_cents: p?.total_interest_to_term_cents ?? null,
      balance_at_term_end_cents: p?.balance_at_term_end_cents ?? null,
      total_interest_remaining_cents: p?.total_interest_cents ?? null,
      prepayment_privilege_percent: privilege,
      prepayment_privilege_annual_cents: principal !== null && privilege !== null ? applyPercent(principal, privilege) : null,
      negative_amortization: p?.negative_amortization ?? null,
      requires_user_input: m.requires_user_input,
      notes: m.notes,
    };
  },
});

export const projectMortgageTool = defineTool({
  name: 'project_mortgage',
  description:
    'Deterministic amortization of the stored mortgage: a baseline and a scenario side by side. The scenario may add ' +
    'extra_monthly_cents (spread over each payment), a lump sum on a date, and a rate at renewal (the caller supplies ' +
    'the rate; the server never predicts one). At renewal both baseline and scenario re-amortize over the baseline ' +
    'remaining amortization. Returns balance at term end, interest to term end and in total, payoff date, months ' +
    'saved and interest saved vs baseline, whether the lump sum exceeds the annual prepayment privilege, and a ' +
    'schedule (yearly by default; full per-payment on request). Amounts owed are positive in this tool’s schedule.',
  inputSchema: {
    account_id: idInput.optional(),
    extra_monthly_cents: centsInput.optional(),
    lump_sum_cents: centsInput.positive().optional(),
    lump_sum_date: isoDateSchema.optional(),
    rate_at_renewal_percent: z.number().min(0).max(100).optional(),
    schedule: z.enum(['none', 'yearly', 'full']).default('yearly'),
  },
  handler: (ctx, a) => {
    if ((a.lump_sum_cents === undefined) !== (a.lump_sum_date === undefined)) throw new ToolError('lump_sum_cents and lump_sum_date go together');
    const m = loadMortgage(ctx, a.account_id);
    if (!m.terms) return { account_id: m.account_id, requires_user_input: m.requires_user_input, notes: m.notes };
    const noRenewal = project(m.terms);
    const renewal = { rate_at_renewal_percent: a.rate_at_renewal_percent, renewal_amortization_end: noRenewal.payoff_date ?? undefined };
    const baseline = project(m.terms, renewal);
    const scenario = project(
      m.terms,
      { ...renewal, extra_monthly_cents: a.extra_monthly_cents, lump_sum_cents: a.lump_sum_cents, lump_sum_date: a.lump_sum_date },
    );
    const principal = typeof m.facts.original_principal_cents === 'number' ? m.facts.original_principal_cents : null;
    const privilege = typeof m.facts.prepayment_privilege_percent === 'number' ? m.facts.prepayment_privilege_percent : null;
    const privilegeCents = principal !== null && privilege !== null ? applyPercent(principal, privilege) : null;
    const sched = (p: Projection): unknown => (a.schedule === 'none' ? undefined : a.schedule === 'yearly' ? yearlySummary(p.schedule) : p.schedule);
    return {
      account_id: m.account_id,
      inputs: { balance_cents: m.terms.balance_cents, balance_as_of: m.terms.balance_as_of, rate_percent: m.terms.rate_percent, payment_cents: m.terms.payment_cents, payment_frequency: m.terms.frequency, compounding: m.terms.compounding, term_end_date: m.terms.term_end_date },
      baseline: { ...summaryOf(baseline), schedule: sched(baseline) },
      scenario: { ...summaryOf(scenario), schedule: sched(scenario) },
      months_saved_vs_baseline: baseline.months_to_payoff !== null && scenario.months_to_payoff !== null ? baseline.months_to_payoff - scenario.months_to_payoff : null,
      interest_saved_vs_baseline_cents: baseline.total_interest_cents - scenario.total_interest_cents,
      prepayment_privilege_annual_cents: privilegeCents,
      lump_sum_exceeds_annual_privilege: a.lump_sum_cents === undefined || privilegeCents === null ? null : a.lump_sum_cents > privilegeCents,
      notes: [
        ...m.notes,
        ...(a.rate_at_renewal_percent === undefined && m.terms.term_end_date ? ['No renewal rate given: the current rate is assumed to continue after the term.'] : []),
        ...(a.lump_sum_cents !== undefined ? ['Prepayments already made this year are not known; the privilege check compares this lump sum alone.'] : []),
      ],
    };
  },
});
