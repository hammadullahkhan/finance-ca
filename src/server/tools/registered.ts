import { z } from 'zod';
import { rulesMeta } from '../../rules/loader.js';
import { computeRoom } from '../../rules/registered.js';
import { computeResp } from '../../rules/resp.js';
import { defineTool } from '../tool.js';
import { coverageWarning, display, idInput, lastClosedMonthEnd } from './shared.js';
import { localDate } from '../../ingest/dates.js';

const taxYearInput = z.number().int().min(2000).max(2999).optional().describe('Defaults to the current year.'); // not-a-figure: plausible tax-year bounds

const thisYear = (clock: () => string): number => Number(localDate(clock()).slice(0, 4));

/**
 * Contributions are counted from every account (a chequing row naming the plan
 * counts), so a statement that did not reconcile or a month with no statement
 * anywhere in the window can hide one, and room would read too high (rule 7).
 * The window ends at the last closed month: this month's statement cannot exist yet.
 */
function contributionWarning(ctx: Parameters<typeof coverageWarning>[0], from: string | undefined, to: string): ReturnType<typeof coverageWarning> {
  const end = lastClosedMonthEnd(localDate(ctx.clock()));
  return coverageWarning(ctx, from, to < end ? to : end);
}

const ROOM_NOTE =
  'Authoritative room is the figure on the CRA Notice of Assessment or My Account. This tool reports contributions it can see and arithmetic against a user-supplied starting room; it does not reconstruct room from scratch.';

export const getRegisteredRoomTool = defineTool({
  name: 'get_registered_room',
  description:
    'Returns RRSP, TFSA or FHSA contribution room arithmetic for a tax year: the annual limit from the versioned rules ' +
    'data, contributions and withdrawals the server can see, and room remaining computed forward from the CRA figure ' +
    'stored with upsert_account_facts (cra_reported_room_cents). Without that figure the room fields are null and ' +
    'requires_user_input lists it. TFSA withdrawals come back on January 1 of the next year (recontribution). RRSP ' +
    'contributions early in a year carry attributable_to_years. Every response states the rules data version and ' +
    'status; a status other than verified means the limits are unconfirmed. A non-null coverage_warning means a ' +
    'statement did not reconcile or a month is missing, so a contribution may be unseen and room may read too high.',
  inputSchema: {
    account_type: z.enum(['rrsp', 'tfsa', 'fhsa']),
    tax_year: taxYearInput,
  },
  handler: (ctx, a) => {
    const year = a.tax_year ?? thisYear(ctx.clock);
    const r = computeRoom(ctx.db, ctx.rules, a.account_type, year, localDate(ctx.clock()));
    return {
      account_type: a.account_type,
      tax_year: year,
      ...rulesMeta(ctx.rules, year),
      ...r,
      room_remaining_display: r.room_remaining_cents === null ? null : display(r.room_remaining_cents),
      note: ROOM_NOTE,
      coverage_warning: contributionWarning(ctx, r.room_basis && r.room_basis.as_of_date < `${year}-01-01` ? r.room_basis.as_of_date : `${year}-01-01`, `${year}-12-31`),
    };
  },
});

export const getRespStatusTool = defineTool({
  name: 'get_resp_status',
  description:
    'Returns, per RESP beneficiary: contributions to date, lifetime contribution room, CESG received and lifetime ' +
    'remaining, this year’s grant room including carry-forward, catch-up years available, years of eligibility left, ' +
    'and contribution_for_max_grant_this_year_cents — the contribution that would attract the most basic CESG this ' +
    'year (a calculation, not a recommendation). Beneficiaries and their statement figures come from ' +
    'upsert_account_facts. Family-plan contributions the server sees but cannot assign to a beneficiary are reported ' +
    'separately, never split. Rules data version and status are included.',
  inputSchema: {
    beneficiary_id: idInput.optional(),
    tax_year: taxYearInput,
  },
  handler: (ctx, a) => {
    const year = a.tax_year ?? thisYear(ctx.clock);
    return {
      tax_year: year,
      ...rulesMeta(ctx.rules, year),
      ...computeResp(ctx.db, ctx.rules, year, localDate(ctx.clock()), a.beneficiary_id, ctx.config.settings.province),
      // Lifetime contributions and grants: the whole history matters.
      coverage_warning: contributionWarning(ctx, undefined, `${year}-12-31`),
    };
  },
});
