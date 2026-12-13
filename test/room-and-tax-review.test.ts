/**
 * Answers that read too favourably: contribution room that forgot money
 * already put in, a grant already paid, a home missing from a past net worth.
 * Synthetic rules data (test/fixtures/rules/), invented round numbers.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRules } from '../src/rules/loader.js';
import { beneficiaryStatus } from '../src/rules/resp.js';
import { createHarness, type Harness } from './helpers/harness.js';

const RULES = join(import.meta.dirname, 'fixtures', 'rules');
const harness = (): Promise<Harness> => createHarness({}, { rulesDir: RULES });
const create = (h: Harness, id: string, kind: string, facts: object, asOf: string): Promise<unknown> =>
  h.call('upsert_account_facts', { account_id: id, create_account: { institution: 'TD', kind }, facts, as_of_date: asOf });
/** Chequing rows, oldest first: [MM/DD/YYYY, description, cents]. */
async function chequing(h: Harness, rows: [string, string, number][]): Promise<void> {
  let bal = 9000000;
  const f = (c: number): string => (c / 100).toFixed(2);
  const csv = rows.map(([d, t, c]) => `${d},${t},${c < 0 ? f(-c) : ''},${c > 0 ? f(c) : ''},${f((bal += c))}\n`).join('');
  expect(await h.call('ingest_statement', { path: h.putStatement('chq.csv', csv), bank: 'TD', format: 'chequing_csv' })).toMatchObject({ status: 'ok' });
}
const room = (h: Harness, account_type: string, tax_year = 2026): Promise<Record<string, unknown>> =>
  h.call('get_registered_room', { account_type, tax_year }) as Promise<Record<string, unknown>>;

describe('RRSP room', () => {
  // CRA's deduction limit for a year is built from the year before only (unused room at its end, earned income, pension
  // adjustment), so nothing contributed during the year can be in it, whenever the figure was looked up.
  // https://www.canada.ca/en/revenue-agency/services/tax/individuals/topics/rrsps-related-plans/contributing-a-rrsp-prpp/contributions-affect-your-rrsp-prpp-deduction-limit.html (retrieved 2026-12-13)
  it('takes off what went in earlier this year, even when the CRA figure was looked up later', async () => {
    const h = await harness();
    await create(h, 'rrsp1', 'rrsp', { cra_reported_room_cents: 1500000 }, '2026-12-01');
    await chequing(h, [['02/10/2026', 'TFR TO RRSP', -300000], ['06/01/2026', 'TFR TO RRSP', -400000]]);
    const r = await room(h, 'rrsp');
    expect(r).toMatchObject({ contributions_ytd_cents: 700000, room_remaining_cents: 1100000 });
    // February's may be on the 2025 return, and so already in CRA's figure: named, not guessed.
    expect(r.early_year_contributions_not_subtracted_cents).toBe(300000);
  });

  it('says when it is over-contributed', async () => {
    const h = await harness();
    await create(h, 'rrsp1', 'rrsp', { cra_reported_room_cents: 100000 }, '2026-04-01');
    await chequing(h, [['06/01/2026', 'TFR TO RRSP', -400000]]);
    expect(await room(h, 'rrsp')).toMatchObject({ room_remaining_cents: -300000, over_contributed: true });
  });

  it('a payment on an RRSP loan is not a contribution', async () => {
    const h = await harness();
    await create(h, 'rrsp1', 'rrsp', { cra_reported_room_cents: 1500000 }, '2026-04-01');
    await chequing(h, [['06/01/2026', 'TFR TO RRSP', -400000], ['07/01/2026', 'RRSP LOAN PYMT', -50000]]);
    expect(await room(h, 'rrsp')).toMatchObject({ contributions_ytd_cents: 400000, room_remaining_cents: 1100000 });
  });
});

describe('FHSA room', () => {
  it('an over-contribution comes off the next year', async () => {
    // CRA's worked example (Karla): room 8,000, contributed 13,000, excess 5,000; next year 8,000 + 0 - 5,000 = 3,000.
    // https://www.canada.ca/en/revenue-agency/services/tax/individuals/topics/first-home-savings-account/contributing-your-fhsa.html (retrieved 2026-12-13)
    const h = await harness();
    await create(h, 'fhsa1', 'fhsa', { cra_reported_room_cents: 800000 }, '2025-04-01');
    await chequing(h, [['05/01/2025', 'TFR TO FHSA', -1300000]]);
    expect(await room(h, 'fhsa', 2025)).toMatchObject({ room_remaining_cents: -500000, over_contributed: true });
    expect(await room(h, 'fhsa', 2026)).toMatchObject({ room_remaining_cents: 300000, over_contributed: false });
  });

  it('never exceeds what is left of the lifetime limit, when lifetime contributions are on file', async () => {
    const h = await harness();
    const life = loadRules(RULES).get(2026)?.registered.fhsa?.lifetime_limit_cents ?? 0;
    await create(h, 'fhsa1', 'fhsa', { cra_reported_room_cents: 800000, fhsa_lifetime_contributions_cents: life - 500000 }, '2026-03-01');
    await chequing(h, [['02/01/2026', 'TFR TO FHSA', -100000], ['05/01/2026', 'TFR TO FHSA', -200000]]);
    // Annual room 800,000 - 300,000 = 500,000; lifetime 500,000 left on March 1, less May's 200,000.
    expect(await room(h, 'fhsa')).toMatchObject({ lifetime_room_remaining_cents: 300000, room_remaining_cents: 300000 });
  });
});

describe('RESP grant room', () => {
  it('a grant already received this year is not offered again', () => {
    const rules = loadRules(join(import.meta.dirname, '..', 'src', 'rules', 'data'));
    // Born 2024: 500 a year for 2024, 2025 and 2026, all received by June 2026.
    const s = beneficiaryStatus(
      { beneficiary_id: 'b', label: 'x', birth_year: 2024, account_id: 'r', contributions_to_date_cents: 750000, cesg_received_to_date_cents: 150000, additional_cesg_received_to_date_cents: 0, facts_as_of: '2026-06-30', cesg_condition_met: null },
      rules,
      2026,
      { contributions: [] },
      null,
    );
    expect(s).toMatchObject({ grant_room_this_year_cents: 0, max_grant_this_year_cents: 0, contribution_for_max_grant_this_year_cents: 0 });
  });
});

describe('get_net_worth and mortgages', () => {
  it('names a property value dated after as_of instead of dropping it silently', async () => {
    const h = await harness();
    await create(h, 'home', 'mortgage', { balance_cents: -40000000 }, '2026-06-01');
    await h.call('upsert_account_facts', { account_id: 'home', facts: { property_assessed_value_cents: 90000000 }, as_of_date: '2026-11-01' });
    const r = (await h.call('get_net_worth', { as_of: '2026-06-30' })) as { total_cents: number; excluded_accounts: object[] };
    expect(r.total_cents).toBe(-40000000);
    expect(r.excluded_accounts).toEqual([expect.objectContaining({ account_id: 'home', kind: 'property', reason: expect.stringContaining('2026-11-01') as string })]);
  });

  it('a mortgage paid off and replaced does not make the current one ambiguous', async () => {
    const h = await harness();
    await create(h, 'old-home', 'mortgage', { balance_cents: 0, closed_date: '2026-03-01' }, '2026-03-01');
    await create(h, 'home', 'mortgage', { balance_cents: -40000000 }, '2026-12-01');
    expect(await h.call('get_mortgage_summary')).toMatchObject({ account_id: 'home' });
  });
});

describe('estimate_tax with CPP and EI', () => {
  it('says the estimate is too high without them, and lowers it with them', async () => {
    const h = await createHarness();
    type Est = { cpp_ei_counted: boolean; total_tax_cents: number; requires_user_input: string[]; cpp_ei_over_maximum_cents: number };
    const est = (more: object): Promise<Est> => h.call('estimate_tax', { tax_year: 2026, province: 'ON', employment_income_cents: 10000000, ...more }) as Promise<Est>;
    const without = await est({});
    expect(without).toMatchObject({ cpp_ei_counted: false, total_tax_cents: 2131043, requires_user_input: [expect.stringContaining('too high') as string] });
    expect(await est({ cpp_contributions_cents: 423045, cpp2_contributions_cents: 41600, ei_premiums_cents: 112307 })).toMatchObject({
      cpp_ei_counted: true,
      total_tax_cents: 2002435,
      requires_user_input: [],
    });
  });
});
