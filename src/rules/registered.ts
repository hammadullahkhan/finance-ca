/**
 * RRSP / TFSA / FHSA room arithmetic (doc 05 §2.1–2.3, 2.5).
 *
 * The server never reconstructs room. It starts from the CRA figure the user
 * supplied (`cra_reported_room_cents` + as_of_date) and walks forward using
 * only contributions and withdrawals it can see. Without that figure every
 * room field is null and `requires_user_input` says what is missing.
 */
import { daysBetween, yearOf } from '../ingest/dates.js';
import type { DB } from '../store/db.js';
import type { RulesRegistry } from './loader.js';
import { observedFlows, sumOf, type Observed } from './observed.js';

export type RoomKind = 'rrsp' | 'tfsa' | 'fhsa';

export interface RoomBasis {
  cra_figure_cents: number;
  as_of_date: string;
  account_id: string;
  source: string;
}

export interface RoomResult {
  annual_limit_cents: number | null;
  /** RRSP only: share of earned income that creates new room. */
  earned_income_percent: number | null;
  cumulative_room_cents: number | null;
  contributions_ytd_cents: number;
  withdrawals_ytd_cents: number;
  room_basis: RoomBasis | null;
  staleness_days: number | null;
  room_remaining_cents: number | null;
  over_contributed: boolean | null;
  /** RRSP: contributions in the first weeks of the year, before the CRA figure's date. They may be on the return the figure was built from, so they are named and not subtracted. */
  early_year_contributions_not_subtracted_cents: number | null;
  /** FHSA: lifetime limit less lifetime contributions, when those are on file. */
  lifetime_room_remaining_cents: number | null;
  /** TFSA: withdrawals this year, restored to room on this date (not before). */
  recontribution: { amount_cents: number; available_on: string } | null;
  observed: (Observed & { attributable_to_years?: number[] })[];
  requires_user_input: string[];
  notes: string[];
}

const jan1 = (y: number): string => `${y}-01-01`;
const dec31 = (y: number): string => `${y}-12-31`;

function latestBasis(db: DB, kind: RoomKind): RoomBasis | null {
  const row = db
    .prepare(
      `SELECT f.account_id, f.fact_value, f.as_of_date, f.source FROM account_facts f JOIN accounts a ON a.account_id = f.account_id
       WHERE a.kind = ? AND f.fact_key = 'cra_reported_room_cents' ORDER BY f.as_of_date DESC, f.updated_at DESC LIMIT 1`,
    )
    .get(kind) as { account_id: string; fact_value: string; as_of_date: string; source: string } | undefined;
  return row ? { cra_figure_cents: Number(row.fact_value), as_of_date: row.as_of_date, account_id: row.account_id, source: row.source } : null;
}

/** Null without the user's lifetime figure, or when it is dated after `evalDate`. */
function fhsaLifetimeRoom(db: DB, flows: readonly Observed[], limit: number | undefined, evalDate: string): number | null {
  if (limit === undefined) return null;
  // The limit is per person: one FHSA's figure each.
  const facts = db
    .prepare(
      `SELECT f.account_id, f.fact_value, f.as_of_date FROM account_facts f JOIN accounts a ON a.account_id = f.account_id
       WHERE a.kind = 'fhsa' AND f.fact_key = 'fhsa_lifetime_contributions_cents' ORDER BY f.as_of_date DESC, f.updated_at DESC`,
    )
    .all() as { account_id: string; fact_value: string; as_of_date: string }[];
  const latest = facts[0];
  if (!latest || latest.as_of_date > evalDate) return null;
  return limit - Number(latest.fact_value) - sumOf(flows.filter((f) => f.date > latest.as_of_date && f.date <= evalDate), 'contribution');
}

export function computeRoom(db: DB, rules: RulesRegistry, kind: RoomKind, taxYear: number, today: string): RoomResult {
  const data = rules.get(taxYear);
  const flows = observedFlows(db, kind);
  const inYear = flows.filter((f) => yearOf(f.date) === taxYear);
  const basis = latestBasis(db, kind);
  const notes: string[] = [];
  const result: RoomResult = {
    annual_limit_cents: null,
    earned_income_percent: null,
    cumulative_room_cents: null,
    contributions_ytd_cents: sumOf(inYear, 'contribution'),
    withdrawals_ytd_cents: sumOf(inYear, 'withdrawal'),
    room_basis: basis,
    staleness_days: basis ? daysBetween(basis.as_of_date, today) : null,
    room_remaining_cents: null,
    over_contributed: null,
    early_year_contributions_not_subtracted_cents: null,
    lifetime_room_remaining_cents: null,
    recontribution: null,
    observed: inYear,
    requires_user_input: basis ? [] : ['cra_reported_room_cents'],
    notes,
  };

  if (kind === 'rrsp') {
    result.annual_limit_cents = data?.registered.rrsp?.dollar_limit_cents ?? null;
    result.earned_income_percent = data?.registered.rrsp?.earned_income_percent ?? null;
    const deadline = data?.registered.rrsp?.prior_year_contribution_deadline;
    // Contributions up to CRA's published deadline may be deducted against either year: say so, never pick one.
    result.observed = inYear.map((o) =>
      o.type === 'contribution' && deadline !== undefined && o.date <= deadline
        ? { ...o, attributable_to_years: [yearOf(o.date) - 1, yearOf(o.date)] }
        : o,
    );
    if (basis) {
      if (yearOf(basis.as_of_date) !== taxYear) {
        result.requires_user_input = [`cra_reported_room_cents for ${taxYear}`];
        notes.push(
          `The CRA figure on file is dated ${basis.as_of_date}. RRSP room for ${taxYear} depends on earned income and pension adjustments the server cannot see, so it is not computed from another year's figure.`,
        );
      } else {
        // CRA builds a year's limit from the year before (unused room, earned income, pension adjustment), so this
        // year's contributions are never in it, whenever it was looked up. Only those up to the prior-year deadline
        // can be, through the prior year's return.
        const maybeIn = (f: Observed): boolean => deadline !== undefined && f.date <= deadline && f.date <= basis.as_of_date;
        const early = sumOf(inYear.filter(maybeIn), 'contribution');
        result.cumulative_room_cents = basis.cra_figure_cents;
        result.room_remaining_cents = basis.cra_figure_cents - sumOf(inYear.filter((f) => !maybeIn(f)), 'contribution');
        result.over_contributed = result.room_remaining_cents < 0;
        result.early_year_contributions_not_subtracted_cents = early;
        notes.push(
          'Room remaining = the CRA deduction limit for the year minus the contributions seen this year: CRA’s figure does not take them off. Contributions in the first days of a year carry attributable_to_years: which year they are deducted against is the filer’s choice.',
        );
        if (early > 0) {
          notes.push(
            'early_year_contributions_not_subtracted_cents went in before the prior-year deadline and before the CRA figure’s date. If they were deducted on the prior year’s return, the figure already reflects them; if the Notice of Assessment lists them as unused contributions, room is lower by that amount.',
          );
        }
      }
    }
  }

  if (kind === 'tfsa' || kind === 'fhsa') {
    const limits = (y: number): number | undefined =>
      kind === 'tfsa' ? rules.get(y)?.registered.tfsa?.annual_limit_cents : rules.get(y)?.registered.fhsa?.annual_limit_cents;
    result.annual_limit_cents = limits(taxYear) ?? null;
    if (kind === 'tfsa') {
      const withdrawn = sumOf(inYear, 'withdrawal');
      if (withdrawn > 0) result.recontribution = { amount_cents: withdrawn, available_on: jan1(taxYear + 1) };
    }
    if (basis) {
      const baseYear = yearOf(basis.as_of_date);
      if (baseYear > taxYear) {
        result.requires_user_input = [`cra_reported_room_cents for ${taxYear}`];
        notes.push(`The CRA figure on file is for ${baseYear}; room is only walked forward, never backwards.`);
      } else {
        // The CRA figure is room on January 1 of its year: every flow from then on counts.
        const evalDate = taxYear === yearOf(today) ? today : dec31(taxYear);
        const span = flows.filter((f) => f.date >= jan1(baseYear) && f.date <= evalDate);
        let room = basis.cra_figure_cents;
        const missingYears: number[] = [];

        for (let y = baseYear; y <= taxYear; y++) {
          if (y > baseYear) {
            const limit = limits(y);
            if (limit === undefined) missingYears.push(y);
            if (kind === 'tfsa') {
              // New year: the annual limit plus last year's withdrawals come back on January 1.
              room += (limit ?? 0) + sumOf(span.filter((f) => yearOf(f.date) === y - 1), 'withdrawal');
            } else {
              // Unused room carries forward up to the cap; an excess carries forward in full and uses up the new room.
              room = Math.min(room, rules.get(y)?.registered.fhsa?.carry_forward_max_cents ?? 0) + (limit ?? 0);
            }
          }
          room -= sumOf(span.filter((f) => yearOf(f.date) === y), 'contribution');
        }
        if (missingYears.length > 0) {
          result.requires_user_input.push(`rules data for ${missingYears.join(', ')}`);
          notes.push(`No ${kind.toUpperCase()} limit is on file for ${missingYears.join(', ')}, so room cannot be carried into ${taxYear}.`);
        } else {
          const lifetime = kind === 'fhsa' ? fhsaLifetimeRoom(db, flows, data?.registered.fhsa?.lifetime_limit_cents, evalDate) : null;
          result.lifetime_room_remaining_cents = lifetime;
          result.room_remaining_cents = lifetime === null ? room : Math.min(room, lifetime);
          result.over_contributed = result.room_remaining_cents < 0;
        }
        if (kind === 'fhsa' && result.lifetime_room_remaining_cents === null) {
          notes.push('FHSA room also depends on the lifetime limit, which is not checked here: fhsa_lifetime_contributions_cents is not on file for this date.');
        }
        if (kind === 'tfsa') notes.push('TFSA withdrawals are added back to room on January 1 of the following year, not when withdrawn.');
      }
    }
    if (kind === 'fhsa') notes.push('FHSA withdrawals do not restore room.');
  }

  return result;
}
