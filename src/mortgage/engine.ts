/**
 * Canadian mortgage math (doc 05 §5). Deterministic amortization; the model
 * supplies any scenario (extra payments, lump sum, renewal rate) and this
 * computes what it would mean. It never predicts a rate.
 *
 * Interest per payment = balance × periodic rate, rounded to the cent
 * (roundCents). The last payment is whatever clears the balance.
 */
import { addDays, addMonths, daysBetween } from '../ingest/dates.js';
import { annuityPayment, annuityPrincipal, applyRate, prorate } from '../money.js';

export type Frequency = 'monthly' | 'semi_monthly' | 'biweekly' | 'accelerated_biweekly' | 'weekly' | 'accelerated_weekly';
export type Compounding = 'semi_annual' | 'monthly';

export const PAYMENTS_PER_YEAR: Record<Frequency, number> = {
  monthly: 12,
  semi_monthly: 24,
  biweekly: 26,
  accelerated_biweekly: 26,
  weekly: 52,
  accelerated_weekly: 52,
};

/** (1 + r/m)^(m/p) − 1: m compounding periods a year, p payments a year. */
export function periodicRate(annualPercent: number, compounding: Compounding, perYear: number): number {
  const m = compounding === 'semi_annual' ? 2 : 12;
  return Math.pow(1 + annualPercent / 100 / m, m / perYear) - 1;
}

/**
 * Scheduled payment for a frequency. Accelerated schedules pay the monthly
 * payment ÷ 2 (or ÷ 4) every period: 13 monthly payments a year instead of 12.
 */
export function scheduledPayment(principal: number, annualPercent: number, compounding: Compounding, frequency: Frequency, amortizationMonths: number): number {
  if (frequency === 'accelerated_biweekly' || frequency === 'accelerated_weekly') {
    const monthly = annuityPayment(principal, periodicRate(annualPercent, compounding, 12), amortizationMonths);
    return prorate(monthly, 1, frequency === 'accelerated_biweekly' ? 2 : 4);
  }
  const perYear = PAYMENTS_PER_YEAR[frequency];
  const periods = Math.round((amortizationMonths * perYear) / 12);
  return annuityPayment(principal, periodicRate(annualPercent, compounding, perYear), periods);
}

/**
 * The amount first borrowed, from the payment, rate and length. Null for an accelerated schedule, whose payments
 * end before the stated length.
 */
export function principalFromPayment(payment: number, annualPercent: number, compounding: Compounding, frequency: Frequency, months: number): number | null {
  if (frequency === 'accelerated_biweekly' || frequency === 'accelerated_weekly') return null;
  const perYear = PAYMENTS_PER_YEAR[frequency];
  const periods = Math.round((months * perYear) / 12);
  return periods > 0 ? annuityPrincipal(payment, periodicRate(annualPercent, compounding, perYear), periods) : null;
}

/** Date of payment number `k` (0-based) counted from the first payment date. */
export function paymentDate(first: string, frequency: Frequency, k: number): string {
  switch (frequency) {
    case 'monthly':
      return addMonths(first, k);
    case 'semi_monthly':
      // Twice a month: the first payment's day, and 15 days later.
      return k % 2 === 0 ? addMonths(first, k / 2) : addDays(addMonths(first, (k - 1) / 2), 15);
    case 'biweekly':
    case 'accelerated_biweekly':
      return addDays(first, k * 14);
    case 'weekly':
    case 'accelerated_weekly':
      return addDays(first, k * 7);
  }
}

export interface MortgageTerms {
  balance_cents: number; // positive: amount owed
  balance_as_of: string;
  rate_percent: number;
  compounding: Compounding;
  frequency: Frequency;
  payment_cents: number; // positive
  /** A line of credit with no fixed payment: each payment is that period's interest, and payment_cents is not used. */
  interest_only?: boolean;
  term_end_date: string | null;
  /** First payment date on or after balance_as_of; defaults to one period later. */
  next_payment_date?: string;
  /**
   * A loan of known length: the number of its last payment, which also takes the rounding left over (a payment rounded
   * to the cent leaves a few), instead of one more tiny payment a period later. Anything above 2% of a payment is not
   * rounding and stays owing.
   */
  final_payment_number?: number;
}

export interface Scenario {
  /** Another regular payment in place of the one in the terms, from the first payment after extra_after. A renewal that sets a new payment ends it. */
  payment_cents?: number | undefined;
  /** Extra per month, spread evenly over each payment. */
  extra_monthly_cents?: number | undefined;
  /** The extra goes on payments after this date: those already made were made without it. */
  extra_after?: string | undefined;
  lump_sum_cents?: number | undefined;
  lump_sum_date?: string | undefined;
  rate_at_renewal_percent?: number | undefined;
  /** Amortization end used to re-amortize at renewal (keeps baseline and scenario comparable). */
  renewal_amortization_end?: string | undefined;
  /** A fresh amortization chosen at renewal, in place of what is left of the current one. */
  renewal_amortization_months?: number | undefined;
}

export interface ScheduleRow {
  date: string;
  payment_cents: number;
  interest_cents: number;
  principal_cents: number;
  extra_cents: number;
  balance_cents: number;
}

export interface Projection {
  payoff_date: string | null;
  payments: number;
  months_to_payoff: number | null;
  balance_at_term_end_cents: number | null;
  total_interest_to_term_cents: number | null;
  /** Null when the loan is never paid off (negative amortization, or still owing after the last simulated payment). */
  total_interest_cents: number | null;
  payment_after_renewal_cents: number | null;
  /** Of a scenario's lump sum, what was applied: capped at the balance, 0 if its date falls after payoff; null without one. */
  lump_sum_applied_cents: number | null;
  schedule: ScheduleRow[];
  /** True when the payment no longer covers interest (the loan would never be paid off). */
  negative_amortization: boolean;
}

/** Upper bound on simulated payments (weekly over a long amortization). */
const MAX_PAYMENTS = 52 * 50;

export function project(terms: MortgageTerms, s: Scenario = {}): Projection {
  const perYear = PAYMENTS_PER_YEAR[terms.frequency];
  let rate = periodicRate(terms.rate_percent, terms.compounding, perYear);
  let payment = terms.payment_cents;
  const extraPer = s.extra_monthly_cents ? prorate(s.extra_monthly_cents, 12, perYear) : 0;
  let balance = terms.balance_cents;
  const first = terms.next_payment_date ?? paymentDate(terms.balance_as_of, terms.frequency, 1);
  let date = first;
  let interestTotal = 0;
  let renewed = false;
  let lumpDone = s.lump_sum_cents === undefined || s.lump_sum_cents === 0;
  let lumpApplied: number | null = s.lump_sum_cents === undefined ? null : 0;
  let atTermEnd: { balance: number; interest: number } | null = null;
  let paymentAfterRenewal: number | null = null;
  const schedule: ScheduleRow[] = [];

  for (let n = 0; balance > 0 && n < MAX_PAYMENTS; n++) {
    if (terms.term_end_date && !atTermEnd && date > terms.term_end_date) {
      atTermEnd = { balance, interest: interestTotal };
    }
    if (terms.term_end_date && !renewed && date > terms.term_end_date && (s.rate_at_renewal_percent !== undefined || s.renewal_amortization_months !== undefined)) {
      renewed = true;
      const percent = s.rate_at_renewal_percent ?? terms.rate_percent;
      rate = periodicRate(percent, terms.compounding, perYear);
      const end = s.renewal_amortization_end;
      if (s.renewal_amortization_months !== undefined) {
        // As a lender sets up a new amortization: an accelerated schedule pays half or a quarter of the monthly payment.
        payment = scheduledPayment(balance, percent, terms.compounding, terms.frequency, s.renewal_amortization_months);
      } else if (end && end > date) {
        // Payments left, this one and the last included. Not scheduledPayment: an accelerated loan's end date already
        // reflects its larger payments, and accelerating again would raise the payment at an unchanged rate.
        const left = Math.round((daysBetween(date, end) * perYear) / 365.25) + 1; // not-a-figure: average days per year
        payment = annuityPayment(balance, rate, left);
      }
      paymentAfterRenewal = payment;
    }
    const afterToday = s.extra_after === undefined || date > s.extra_after;
    if (s.payment_cents !== undefined && !renewed && afterToday) payment = s.payment_cents;
    let extra = 0;
    if (!lumpDone && s.lump_sum_date !== undefined && date >= s.lump_sum_date) {
      extra += Math.min(s.lump_sum_cents ?? 0, balance);
      lumpDone = true;
    }
    const interest = applyRate(balance, rate);
    const interestOnly = terms.interest_only === true && (s.payment_cents === undefined || !afterToday);
    const regular = interestOnly ? interest : payment;
    // A scenario's payment that has not started yet still counts here: it may be what ends the loan.
    const most = interestOnly ? interest : Math.max(payment, renewed ? 0 : (s.payment_cents ?? 0));
    if (most + extraPer <= interest && extra === 0 && lumpDone && !(interestOnly && s.payment_cents !== undefined)) {
      // The term-end figures, if the term ended before the payment stopped covering interest, are still known.
      return {
        payoff_date: null,
        payments: n,
        months_to_payoff: null,
        balance_at_term_end_cents: atTermEnd?.balance ?? null,
        total_interest_to_term_cents: atTermEnd?.interest ?? null,
        total_interest_cents: null,
        payment_after_renewal_cents: paymentAfterRenewal,
        lump_sum_applied_cents: lumpApplied,
        schedule,
        negative_amortization: !interestOnly,
      };
    }
    const left = balance + interest - regular;
    const due = left <= 0 || (schedule.length + 1 === terms.final_payment_number && left <= prorate(regular, 1, 50)) ? balance + interest : regular;
    const principal = due - interest;
    const after = balance - principal;
    const regularExtra = afterToday ? extraPer : 0;
    const extraApplied = Math.min(extra + regularExtra, Math.max(0, after));
    balance = after - extraApplied;
    if (extra > 0) lumpApplied = Math.min(extra, extraApplied);
    interestTotal += interest;
    schedule.push({ date, payment_cents: due, interest_cents: interest, principal_cents: principal, extra_cents: extraApplied, balance_cents: balance });
    if (balance > 0) date = paymentDate(first, terms.frequency, n + 1);
  }
  if (terms.term_end_date && !atTermEnd) atTermEnd = { balance: Math.max(balance, 0), interest: interestTotal };
  const paid = balance <= 0;
  return {
    payoff_date: paid ? date : null,
    payments: schedule.length,
    months_to_payoff: paid ? Math.round((schedule.length * 12) / perYear) : null,
    balance_at_term_end_cents: atTermEnd?.balance ?? null,
    total_interest_to_term_cents: atTermEnd?.interest ?? null,
    total_interest_cents: paid ? interestTotal : null,
    payment_after_renewal_cents: paymentAfterRenewal,
    lump_sum_applied_cents: lumpApplied,
    schedule,
    negative_amortization: false,
  };
}

export interface Remaining {
  balance_cents: number;
  payments: number;
  months: number | null;
  interest_to_term_cents: number | null;
  interest_cents: number | null;
}

/** What is left of a projection after the payments scheduled up to `today`. Its own totals start at the balance on file, which may be months old. */
export function remainingFrom(p: Projection, terms: MortgageTerms, today: string): Remaining {
  const paid = p.schedule.filter((r) => r.date <= today);
  const end = terms.term_end_date;
  const interest = (rows: readonly ScheduleRow[]): number => rows.reduce((s, r) => s + r.interest_cents, 0);
  return {
    balance_cents: paid.at(-1)?.balance_cents ?? terms.balance_cents,
    payments: p.payments - paid.length,
    months: p.months_to_payoff === null ? null : Math.max(0, p.months_to_payoff - Math.round((paid.length * 12) / PAYMENTS_PER_YEAR[terms.frequency])),
    interest_to_term_cents: p.total_interest_to_term_cents === null ? null : p.total_interest_to_term_cents - interest(paid.filter((r) => end === null || r.date <= end)),
    interest_cents: p.total_interest_cents === null ? null : p.total_interest_cents - interest(paid),
  };
}

/** Year-end summary rows: enough for the model, far fewer tokens than every payment. */
export function yearlySummary(schedule: readonly ScheduleRow[]): { year: number; interest_cents: number; principal_cents: number; extra_cents: number; balance_end_cents: number }[] {
  const out = new Map<number, { year: number; interest_cents: number; principal_cents: number; extra_cents: number; balance_end_cents: number }>();
  for (const r of schedule) {
    const y = Number(r.date.slice(0, 4));
    const e = out.get(y) ?? { year: y, interest_cents: 0, principal_cents: 0, extra_cents: 0, balance_end_cents: 0 };
    e.interest_cents += r.interest_cents;
    e.principal_cents += r.principal_cents;
    e.extra_cents += r.extra_cents;
    e.balance_end_cents = r.balance_cents;
    out.set(y, e);
  }
  return [...out.values()];
}
