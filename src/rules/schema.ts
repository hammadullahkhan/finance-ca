/**
 * Shape of a versioned rules data file (doc 05 §1). Every figure that changes
 * by policy lives in `src/rules/data/<year>.json`; this file holds only the
 * shape, never a value.
 */
import { z } from 'zod';
import { isIsoDate } from '../ingest/dates.js';

const isoDate = z.string().refine(isIsoDate, { message: 'expected YYYY-MM-DD' });
const cents = z.number().int().nonnegative();
const percent = z.number().nonnegative().max(100);
const age = z.number().int().nonnegative().max(100);

const source = z
  .object({
    topic: z.string().min(1),
    url: z.string().url(),
    retrieved_on: isoDate,
  })
  .strict();

const bracket = z
  .object({
    /** Upper bound of taxable income for this rate; null for the top bracket. */
    up_to_cents: cents.nullable(),
    rate_percent: percent,
  })
  .strict();

/**
 * One level of income tax. Basic personal amount may phase down between two
 * incomes (federal); surtax applies to basic tax above thresholds (Ontario);
 * health premium is a piecewise function of taxable income (Ontario).
 */
export const TaxJurisdictionSchema = z
  .object({
    brackets: z.array(bracket).min(1),
    /** Rate at which non-refundable credits are applied (usually the lowest bracket rate). */
    credit_rate_percent: percent,
    basic_personal_amount: z
      .object({
        max_cents: cents,
        min_cents: cents.optional(),
        phase_out_from_cents: cents.optional(),
        phase_out_to_cents: cents.optional(),
      })
      .strict(),
    /** Canada employment amount: credit base on employment income up to this. */
    employment_amount_cents: cents.optional(),
    surtax: z.array(z.object({ over_basic_tax_cents: cents, rate_percent: percent }).strict()).default([]),
    /** Tier applies when taxable income is over over_income_cents: min(max, base + rate × excess). Highest tier wins. */
    health_premium: z
      .array(z.object({ over_income_cents: cents, base_cents: cents, rate_percent: percent, max_cents: cents }).strict())
      .default([]),
  })
  .strict();

/** Employee CPP and EI (outside Quebec): how CRA splits what was paid between a credit and a deduction. */
export const PayrollSchema = z
  .object({
    /** Base + first additional CPP rate, as on a T4 box 16 amount. */
    cpp_rate_percent: percent,
    /** The first additional part of it: deducted from income. The rest, base CPP, is a credit. */
    cpp_first_additional_rate_percent: percent,
    max_cpp_cents: cents,
    /** Second additional CPP (T4 box 16A): all deducted from income. */
    max_cpp2_cents: cents,
    max_ei_cents: cents,
  })
  .strict();

export const DeductionSchema = z
  .object({
    /** Stable key, e.g. "medical". */
    key: z.string().min(1),
    /** Category names whose spending this line relates to; several are reported as one total. */
    categories: z.array(z.string()).min(1),
    cra_line: z.string().min(1),
    description: z.string().min(1),
    url: z.string().url(),
  })
  .strict();

export const RrspRulesSchema = z
  .object({
    dollar_limit_cents: cents,
    earned_income_percent: percent,
    /**
     * Last day of this year on which a contribution still counts for the previous
     * tax year, as CRA publishes it. A date, not "60 days": CRA moves it when the
     * 60th day is a weekend (2025 tax year: March 2, 2026).
     */
    prior_year_contribution_deadline: isoDate,
  })
  .strict();

export const TfsaRulesSchema = z.object({ annual_limit_cents: cents }).strict();

export const FhsaRulesSchema = z
  .object({
    annual_limit_cents: cents,
    lifetime_limit_cents: cents,
    carry_forward_max_cents: cents,
  })
  .strict();

export const RespRulesSchema = z
  .object({
    lifetime_contribution_limit_cents: cents,
    /** Basic CESG: this percentage of each year's contributions… */
    cesg_basic_rate_percent: percent,
    /** …on at most this much contribution per year without carry-forward. */
    cesg_annual_eligible_contribution_cents: cents,
    /** Most basic CESG payable in one year, carry-forward included. */
    cesg_annual_max_grant_cents: cents,
    cesg_lifetime_max_cents: cents,
    /** Grant room accrues from the later of birth year and this year. */
    cesg_accrual_start_year: z.number().int(),
    /** CESG is payable through the end of the calendar year the beneficiary turns this age. */
    cesg_last_eligible_age: age,
    /** In years the beneficiary turns one of these ages, a contribution-history condition applies. */
    cesg_conditional_ages: z.array(age),
    cesg_condition: z
      .object({
        /** Condition A: at least this much contributed before the year the beneficiary turns `before_age`… */
        min_total_before_cents: cents,
        /** …or condition B: at least `min_annual_cents` in each of `min_years` years before then. */
        min_annual_cents: cents,
        min_years: z.number().int().positive(),
        before_age: age,
      })
      .strict(),
    /** Income-tested additional CESG tiers, lowest income first. */
    additional_cesg: z.array(
      z
        .object({
          max_family_income_cents: cents,
          extra_rate_percent: percent,
          on_first_contribution_cents: cents,
        })
        .strict(),
    ),
    /** Per province; an empty object means "no program", stated explicitly. */
    provincial_programs: z.record(z.string(), z.record(z.string(), z.unknown())),
  })
  .strict();

export const RulesDataSchema = z
  .object({
    tax_year: z.number().int(),
    data_version: z.string().min(1),
    status: z.enum(['verified', 'unverified', 'projected']),
    retrieved_from: z.string().min(1),
    retrieved_on: isoDate,
    verified_by: z.string().nullable().default(null),
    /** Per-topic provenance; figures usually come from several CRA pages. */
    sources: z.array(source).default([]),
    registered: z
      .object({
        rrsp: RrspRulesSchema.optional(),
        tfsa: TfsaRulesSchema.optional(),
        fhsa: FhsaRulesSchema.optional(),
        resp: RespRulesSchema.optional(),
      })
      .strict()
      .default({}),
    tax: z
      .object({
        federal: TaxJurisdictionSchema.optional(),
        /** Keyed by province code ("ON"). */
        provincial: z.record(z.string(), TaxJurisdictionSchema).default({}),
        payroll: PayrollSchema.optional(),
      })
      .strict()
      .default({ provincial: {} }),
    /** CRA lines for list_potential_deductions; line numbers are CRA data too. */
    deductions: z.array(DeductionSchema).default([]),
    medical_expense_threshold: z
      .object({ percent_of_net_income: percent, max_cents: cents })
      .strict()
      .optional(),
  })
  .strict()
  .refine((d) => d.registered.rrsp === undefined || d.registered.rrsp.prior_year_contribution_deadline.startsWith(`${d.tax_year}-`), {
    message: 'registered.rrsp.prior_year_contribution_deadline must fall in tax_year (it ends the previous year\'s contribution window)',
    path: ['registered', 'rrsp', 'prior_year_contribution_deadline'],
  });

export type RulesData = z.infer<typeof RulesDataSchema>;
export type RespRules = z.infer<typeof RespRulesSchema>;
export type TaxJurisdiction = z.infer<typeof TaxJurisdictionSchema>;
export type PayrollRules = z.infer<typeof PayrollSchema>;
