/**
 * Income tax estimate (doc 05 §3). An estimate, not a filing engine: brackets,
 * basic personal amount (with phase-down), the Canada employment amount,
 * extra non-refundable credit amounts, Ontario-style surtax and health
 * premium. Every figure comes from the rules data file.
 */
import { applyPercent, prorate } from '../money.js';
import type { PayrollRules, TaxJurisdiction } from './schema.js';

export interface TaxInput {
  employment_income_cents: number;
  other_income_cents: number;
  rrsp_deduction_cents: number;
  /** Other deductions from income: pension plan contributions (line 20700), union dues (line 21200). */
  other_deductions_cents?: number;
  /** Base amounts of other non-refundable credits (tuition, medical above threshold…). */
  additional_credit_amounts_cents: number;
  /** Enhanced CPP, deducted from income (payrollRelief). */
  cpp_deduction_cents?: number;
  /** Base CPP and EI, a credit base at each level (payrollRelief). */
  cpp_ei_credit_base_cents?: number;
}

export interface PayrollRelief {
  deduction_cents: number;
  credit_base_cents: number;
  /** Paid beyond the year's maximum (two employers): CRA returns it on the return, so it is neither. */
  over_maximum_cents: number;
}

/** CRA T4127: K2 credits C × base rate / total rate and EI; F5 deducts C × first additional rate / total rate, and C2. */
export function payrollRelief(p: PayrollRules, cpp: number, cpp2: number, ei: number): PayrollRelief {
  const c = Math.min(cpp, p.max_cpp_cents);
  const c2 = Math.min(cpp2, p.max_cpp2_cents);
  const e = Math.min(ei, p.max_ei_cents);
  const enhanced = prorate(c, p.cpp_first_additional_rate_percent, p.cpp_rate_percent);
  return { deduction_cents: enhanced + c2, credit_base_cents: c - enhanced + e, over_maximum_cents: cpp - c + (cpp2 - c2) + (ei - e) };
}

export interface JurisdictionTax {
  bracket_tax_cents: number;
  credits_cents: number;
  basic_tax_cents: number;
  surtax_cents: number;
  health_premium_cents: number;
  total_cents: number;
  top_bracket_rate_percent: number;
}

export function bracketTax(income: number, brackets: TaxJurisdiction['brackets']): { tax: number; rate: number } {
  let tax = 0;
  let lower = 0;
  let rate = brackets[0]?.rate_percent ?? 0;
  for (const b of brackets) {
    const upper = b.up_to_cents ?? Number.POSITIVE_INFINITY;
    if (income <= lower) break;
    tax += applyPercent(Math.min(income, upper) - lower, b.rate_percent);
    rate = b.rate_percent;
    lower = upper;
  }
  return { tax, rate };
}

export function basicPersonalAmount(j: TaxJurisdiction, income: number): number {
  const { max_cents, min_cents, phase_out_from_cents: from, phase_out_to_cents: to } = j.basic_personal_amount;
  if (min_cents === undefined || from === undefined || to === undefined || to <= from || income <= from) return max_cents;
  if (income >= to) return min_cents;
  return max_cents - prorate(max_cents - min_cents, income - from, to - from);
}

export function jurisdictionTax(j: TaxJurisdiction, taxable: number, employment: number, extraCredits: number): JurisdictionTax {
  const { tax, rate } = bracketTax(taxable, j.brackets);
  const employmentAmount = j.employment_amount_cents === undefined ? 0 : Math.min(employment, j.employment_amount_cents);
  const credits = applyPercent(basicPersonalAmount(j, taxable) + employmentAmount + extraCredits, j.credit_rate_percent);
  const basic = Math.max(0, tax - credits);
  const surtax = j.surtax.reduce((s, t) => s + applyPercent(Math.max(0, basic - t.over_basic_tax_cents), t.rate_percent), 0);
  const tier = [...j.health_premium].filter((t) => taxable > t.over_income_cents).sort((a, b) => b.over_income_cents - a.over_income_cents)[0];
  const premium = tier ? Math.min(tier.max_cents, tier.base_cents + applyPercent(taxable - tier.over_income_cents, tier.rate_percent)) : 0;
  return {
    bracket_tax_cents: tax,
    credits_cents: credits,
    basic_tax_cents: basic,
    surtax_cents: surtax,
    health_premium_cents: premium,
    total_cents: basic + surtax + premium,
    top_bracket_rate_percent: rate,
  };
}

export function taxableIncome(i: TaxInput): number {
  return Math.max(0, i.employment_income_cents + i.other_income_cents - (i.cpp_deduction_cents ?? 0) - (i.other_deductions_cents ?? 0) - i.rrsp_deduction_cents);
}

export function estimate(federal: TaxJurisdiction, provincial: TaxJurisdiction, i: TaxInput): { taxable: number; federal: JurisdictionTax; provincial: JurisdictionTax; total: number } {
  const taxable = taxableIncome(i);
  const extra = i.additional_credit_amounts_cents + (i.cpp_ei_credit_base_cents ?? 0);
  const f = jurisdictionTax(federal, taxable, i.employment_income_cents, extra);
  const p = jurisdictionTax(provincial, taxable, i.employment_income_cents, extra);
  return { taxable, federal: f, provincial: p, total: f.total_cents + p.total_cents };
}
