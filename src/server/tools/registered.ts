import { provinceAssumed } from '../../config.js';
import { z } from 'zod';
import { rulesMeta } from '../../rules/loader.js';
import { computeRoom, RoomScopeError } from '../../rules/registered.js';
import { computeResp } from '../../rules/resp.js';
import { defineTool, ToolError } from '../tool.js';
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
    'Returns one person\'s RRSP, TFSA or FHSA room for a tax year: the annual limit from the rules data, the contributions ' +
    'and withdrawals the server can see, and room remaining, computed forward from the CRA figure stored as ' +
    'cra_reported_room_cents; without it room is null and requires_user_input says so. TFSA withdrawals come back on ' +
    'January 1 of the next year. A rules_data_status other than verified means the limits are unconfirmed. With a ' +
    'coverage_warning a contribution may be unseen, and room may read too high.',
  inputSchema: {
    account_type: z.enum(['rrsp', 'tfsa', 'fhsa']),
    tax_year: taxYearInput,
    person: z.string().trim().min(1).max(100).optional().describe('Whose room, when the plans of two people are on file: the label in their person fact.'), // not-a-figure: character count
  },
  handler: (ctx, a) => {
    const year = a.tax_year ?? thisYear(ctx.clock);
    let r: ReturnType<typeof computeRoom>;
    try {
      r = computeRoom(ctx.db, ctx.rules, a.account_type, year, localDate(ctx.clock()), a.person);
    } catch (err) {
      if (err instanceof RoomScopeError) throw new ToolError(err.message);
      throw err;
    }
    return {
      account_type: a.account_type,
      ...(a.person === undefined ? {} : { person: a.person }),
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
    'Returns, per RESP beneficiary: contributions, lifetime contribution room, CESG received and remaining, this year\'s ' +
    'grant room with carry-forward, years of eligibility left, and contribution_for_max_grant_this_year_cents, the ' +
    'contribution that would attract the most basic CESG this year (a calculation, not a recommendation). Figures come from ' +
    'upsert_account_facts. Contributions seen but not assignable to one child of a family plan are reported apart, never ' +
    'split.',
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
      // Provincial grants (BC, Quebec) follow the province, so an assumed one is said.
      province_source: ctx.config.provinceSource,
      ...(ctx.config.provinceSource === 'default' ? { province_note: provinceAssumed(ctx.config.settings.province) } : {}),
      // Lifetime contributions and grants: the whole history matters.
      coverage_warning: contributionWarning(ctx, undefined, `${year}-12-31`),
    };
  },
});
