/**
 * Registered-account engines against SYNTHETIC rules data (test/fixtures/rules/):
 * the figures there are invented round numbers, so every expected value below
 * is worked out by hand from them, not from CRA.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRules } from '../src/rules/loader.js';
import { createHarness, type Harness } from './helpers/harness.js';

const RULES = join(import.meta.dirname, 'fixtures', 'rules');
const harness = (): Promise<Harness> => createHarness({}, { rulesDir: RULES });

let n = 0;
function account(h: Harness, id: string, kind: string): void {
  h.ctx.db.prepare(`INSERT INTO accounts (account_id, institution, kind, created_at) VALUES (?, 'TD', ?, 'x')`).run(id, kind);
  h.ctx.db
    .prepare(
      `INSERT INTO ingest_batches (batch_id, account_id, source_path, source_sha256, parser_id, parser_version, period_source,
         balance_reconciles, rows_parsed, rows_inserted, rows_failed, ingested_at)
       VALUES (?, ?, 'x', ?, 'p', 1, 'derived_from_rows', 1, 0, 0, 0, 'x')`,
    )
    .run(`b_${id}`, id, `sha_${id}`);
}
function txn(h: Harness, accountId: string, date: string, cents: number, desc: string, pair: string | null = null): string {
  const id = `x${++n}`;
  h.ctx.db
    .prepare(
      `INSERT INTO transactions (id, account_id, batch_id, txn_date, amount_cents, raw_description, natural_key, transfer_pair_id, is_transfer)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, accountId, `b_${accountId}`, date, cents, desc, id, pair, pair ? 1 : 0);
  return id;
}
const facts = (h: Harness, accountId: string, f: Record<string, unknown>, asOf: string, extra: Record<string, unknown> = {}): Promise<unknown> =>
  h.call('upsert_account_facts', { account_id: accountId, facts: f, as_of_date: asOf, ...extra });

describe('rules data loader', () => {
  it('loads valid files and reports malformed ones without using them', () => {
    expect(loadRules(RULES).years()).toEqual([2025, 2026]);
    const bad = loadRules(join(import.meta.dirname, 'fixtures', 'rules-bad'));
    expect(bad.years()).toEqual([]);
    expect(bad.problems.map((p) => p.file)).toEqual(['2025.json', '2026.json']);
  });

  it('every shipped data file is valid (none yet is fine)', () => {
    expect(loadRules().problems).toEqual([]);
  });

  it('a year with no data says so instead of borrowing another year', async () => {
    const h = await harness();
    const r = (await h.call('get_registered_room', { account_type: 'tfsa', tax_year: 2027 })) as Record<string, unknown>;
    expect(r).toMatchObject({ rules_data_status: 'missing', rules_data_version: null, annual_limit_cents: null });
    expect(r.rules_data_note).toMatch(/No rules data for 2027/);
  });
});

describe('upsert_account_facts', () => {
  it('creates an account, stores typed facts with as_of and staleness, deletes with null', async () => {
    const h = await harness();
    const r = (await facts(h, 'my-tfsa', { cra_reported_room_cents: 1234500 }, '2026-01-01', {
      create_account: { institution: 'TD', kind: 'tfsa', mask: '0000' },
      nickname: 'Long-term',
    })) as { account: Record<string, unknown>; facts: Record<string, unknown>[]; fields_updated: string[] };
    expect(r.account).toMatchObject({ kind: 'tfsa', nickname: 'Long-term', mask: '0000' });
    expect(r.facts).toEqual([expect.objectContaining({ key: 'cra_reported_room_cents', value: 1234500, as_of_date: '2026-01-01', staleness_days: 343, source: 'user_stated' })]);
    expect(r.fields_updated).toEqual(['nickname', 'cra_reported_room_cents']);
    const del = (await facts(h, 'my-tfsa', { cra_reported_room_cents: null }, '2026-02-01')) as { facts: unknown[] };
    expect(del.facts).toEqual([]);
  });

  it('rejects unknown keys, wrong kinds, bad values and full account numbers', async () => {
    const h = await harness();
    account(h, 'tfsa1', 'tfsa');
    expect(await h.callError('upsert_account_facts', { account_id: 'nope', facts: {} })).toMatch(/create_account/);
    expect(await h.callError('upsert_account_facts', { account_id: 'tfsa1', facts: { room: 1 } })).toMatch(/unknown fact room/);
    expect(await h.callError('upsert_account_facts', { account_id: 'tfsa1', facts: { rate_percent: 5 } })).toMatch(/mortgage\/line_of_credit\/loan accounts/);
    expect(await h.callError('upsert_account_facts', { account_id: 'tfsa1', facts: { cra_reported_room_cents: 12.5 } })).toMatch(/integer number of cents/);
    expect(
      await h.callError('upsert_account_facts', { account_id: 'new1', create_account: { institution: 'TD', kind: 'rrsp', mask: '12345678' } }),
    ).toMatch(/last 4 digits/);
    expect(await h.callError('upsert_account_facts', { account_id: 'tfsa1', beneficiaries: [{ label: 'a', birth_year: 2018 }] })).toMatch(/resp accounts only/);
  });

  it('adds, updates and removes RESP beneficiaries by label and birth year only', async () => {
    const h = await harness();
    const add = (await facts(h, 'resp1', {}, '2025-12-31', {
      create_account: { institution: 'TD', kind: 'resp' },
      beneficiaries: [{ label: 'eldest', birth_year: 2018, contributions_to_date_cents: 1200000, cesg_received_to_date_cents: 250000 }],
    })) as { beneficiaries: { beneficiary_id: string; facts_as_of: string }[] };
    const id = add.beneficiaries[0]?.beneficiary_id ?? '';
    expect(add.beneficiaries).toEqual([expect.objectContaining({ label: 'eldest', birth_year: 2018, facts_as_of: '2025-12-31' })]);
    const upd = (await facts(h, 'resp1', {}, '2026-06-30', { beneficiaries: [{ beneficiary_id: id, cesg_received_to_date_cents: 300000 }] })) as {
      beneficiaries: Record<string, unknown>[];
    };
    expect(upd.beneficiaries[0]).toMatchObject({ cesg_received_to_date_cents: 300000, facts_as_of: '2026-06-30', contributions_to_date_cents: 1200000 });
    // Without an id, the same label + birth year updates that beneficiary (a retried call cannot duplicate or fail).
    const again = (await facts(h, 'resp1', {}, '2026-07-31', { beneficiaries: [{ label: 'eldest', birth_year: 2018, contributions_to_date_cents: 1300000 }] })) as {
      beneficiaries: Record<string, unknown>[];
    };
    expect(again.beneficiaries).toEqual([expect.objectContaining({ beneficiary_id: id, contributions_to_date_cents: 1300000, cesg_received_to_date_cents: 300000, facts_as_of: '2026-07-31' })]);
    const rm = (await facts(h, 'resp1', {}, '2026-06-30', { beneficiaries: [{ label: 'eldest', birth_year: 2018, remove: true }] })) as { beneficiaries: unknown[] };
    expect(rm.beneficiaries).toEqual([]);
  });
});

describe('get_registered_room — TFSA', () => {
  async function tfsa(): Promise<Harness> {
    const h = await harness();
    account(h, 'tfsa1', 'tfsa');
    account(h, 'chq', 'chequing');
    await facts(h, 'tfsa1', { cra_reported_room_cents: 2000000 }, '2025-03-01'); // room on 2025-01-01
    txn(h, 'tfsa1', '2025-06-01', 500000, 'CONTRIBUTION');
    txn(h, 'tfsa1', '2025-09-01', -300000, 'WITHDRAWAL');
    // A transfer seen from both sides is counted once (on the TFSA side).
    const a = txn(h, 'tfsa1', '2026-02-02', 200000, 'TRANSFER IN');
    txn(h, 'chq', '2026-02-02', -200000, 'ONLINE TRANSFER TO TFSA', a);
    txn(h, 'tfsa1', '2026-05-01', -100000, 'WITHDRAWAL');
    return h;
  }

  it('walks forward from the CRA figure; withdrawals return on January 1 of the next year', async () => {
    const h = await tfsa();
    const r = (await h.call('get_registered_room', { account_type: 'tfsa', tax_year: 2026 })) as Record<string, unknown>;
    // 2,000,000 − 500,000 (2025) = 1,500,000; Jan 1 2026: + 700,000 limit + 300,000 withdrawn in 2025
    // = 2,500,000; − 200,000 contributed in 2026 = 2,300,000. The 2026 withdrawal is not back until 2027-01-01.
    expect(r).toMatchObject({
      annual_limit_cents: 700000,
      contributions_ytd_cents: 200000,
      withdrawals_ytd_cents: 100000,
      room_remaining_cents: 2300000,
      over_contributed: false,
      recontribution: { amount_cents: 100000, available_on: '2027-01-01' },
      room_basis: { cra_figure_cents: 2000000, as_of_date: '2025-03-01' },
      staleness_days: 649,
      requires_user_input: [],
      rules_data_status: 'verified',
      rules_data_version: '2026.test',
    });
  });

  it('a chequing transfer naming the TFSA counts when the TFSA itself is not ingested', async () => {
    const h = await harness();
    account(h, 'tfsa1', 'tfsa');
    account(h, 'chq', 'chequing');
    await facts(h, 'tfsa1', { cra_reported_room_cents: 700000 }, '2026-01-01');
    txn(h, 'chq', '2026-03-01', -800000, 'ONLINE TRANSFER TO TFSA');
    const r = (await h.call('get_registered_room', { account_type: 'tfsa', tax_year: 2026 })) as Record<string, unknown>;
    expect(r).toMatchObject({ room_remaining_cents: -100000, over_contributed: true });
  });

  it('without a CRA figure, room is null and requested', async () => {
    const h = await harness();
    const r = (await h.call('get_registered_room', { account_type: 'tfsa' })) as Record<string, unknown>;
    expect(r).toMatchObject({ tax_year: 2026, room_remaining_cents: null, room_basis: null, requires_user_input: ['cra_reported_room_cents'] });
  });
});

describe('get_registered_room — RRSP and FHSA', () => {
  it('RRSP: subtracts contributions after the CRA date and flags early-year ones for either year', async () => {
    const h = await harness();
    account(h, 'rrsp1', 'rrsp');
    await facts(h, 'rrsp1', { cra_reported_room_cents: 1500000 }, '2026-04-15');
    txn(h, 'rrsp1', '2026-02-10', 300000, 'CONTRIBUTION'); // before the 2025-year deadline
    txn(h, 'rrsp1', '2026-06-01', 400000, 'CONTRIBUTION');
    const r = (await h.call('get_registered_room', { account_type: 'rrsp', tax_year: 2026 })) as {
      room_remaining_cents: number;
      contributions_ytd_cents: number;
      observed: { date: string; attributable_to_years?: number[] }[];
    };
    expect(r.room_remaining_cents).toBe(1100000);
    expect(r.contributions_ytd_cents).toBe(700000);
    expect(r.observed.map((o) => [o.date, o.attributable_to_years ?? null])).toEqual([
      ['2026-02-10', [2025, 2026]],
      ['2026-06-01', null],
    ]);
    const other = (await h.call('get_registered_room', { account_type: 'rrsp', tax_year: 2025 })) as Record<string, unknown>;
    expect(other).toMatchObject({ room_remaining_cents: null, requires_user_input: ['cra_reported_room_cents for 2025'] });
  });

  it('RRSP: the prior-year deadline is CRA\'s published date, not 60 days (day 60 of 2026 is a Sunday)', async () => {
    // CRA, important dates for individuals (2025 taxes): "March 2, 2026: Deadline to contribute to an RRSP"
    // https://www.canada.ca/en/revenue-agency/services/tax/individuals/topics/important-dates-individuals.html (retrieved 2026-12-10)
    const h = await harness();
    account(h, 'rrsp1', 'rrsp');
    txn(h, 'rrsp1', '2026-03-01', 10000, 'CONTRIBUTION'); // day 60
    txn(h, 'rrsp1', '2026-03-02', 10000, 'CONTRIBUTION'); // day 61, still the deadline
    txn(h, 'rrsp1', '2026-03-03', 10000, 'CONTRIBUTION');
    const r = (await h.call('get_registered_room', { account_type: 'rrsp', tax_year: 2026 })) as { observed: { date: string; attributable_to_years?: number[] }[] };
    expect(r.observed.map((o) => [o.date, o.attributable_to_years ?? null])).toEqual([
      ['2026-03-01', [2025, 2026]],
      ['2026-03-02', [2025, 2026]],
      ['2026-03-03', null],
    ]);
  });

  it('FHSA: unused room carries forward up to the cap; withdrawals do not restore room', async () => {
    const h = await harness();
    account(h, 'fhsa1', 'fhsa');
    await facts(h, 'fhsa1', { cra_reported_room_cents: 800000 }, '2025-04-01');
    txn(h, 'fhsa1', '2025-05-01', 300000, 'CONTRIBUTION');
    txn(h, 'fhsa1', '2026-03-01', 200000, 'CONTRIBUTION');
    txn(h, 'fhsa1', '2026-04-01', -50000, 'WITHDRAWAL');
    const r = (await h.call('get_registered_room', { account_type: 'fhsa', tax_year: 2026 })) as Record<string, unknown>;
    // 800,000 − 300,000 = 500,000 unused → carried (cap 800,000) + 800,000 = 1,300,000; − 200,000 = 1,100,000.
    expect(r).toMatchObject({ room_remaining_cents: 1100000, withdrawals_ytd_cents: 50000 });
  });
});

describe('get_resp_status', () => {
  async function resp(beneficiaries: Record<string, unknown>[], income?: number): Promise<Harness> {
    const h = await harness();
    await facts(h, 'resp1', income === undefined ? {} : { family_net_income_cents: income }, '2025-12-31', {
      create_account: { institution: 'TD', kind: 'resp' },
      beneficiaries,
    });
    // Batch for observed contributions on the RESP account.
    h.ctx.db
      .prepare(
        `INSERT INTO ingest_batches (batch_id, account_id, source_path, source_sha256, parser_id, parser_version, period_source,
           balance_reconciles, rows_parsed, rows_inserted, rows_failed, ingested_at)
         VALUES ('b_resp1', 'resp1', 'x', 'sha_resp1', 'p', 1, 'derived_from_rows', 1, 0, 0, 0, 'x')`,
      )
      .run();
    return h;
  }
  type Status = { beneficiaries: Record<string, unknown>[]; family_plans: Record<string, unknown>[]; provincial_programs: unknown };

  it('stores the Additional CESG part and leaves it out of carry-forward room', async () => {
    // Same as the worked example below, but 50,000 of the 250,000 received was Additional CESG:
    // basic received 200,000 → carry-forward 400,000 − 200,000 = 200,000 (instead of 150,000).
    const h = await resp([{ label: 'eldest', birth_year: 2018, contributions_to_date_cents: 1200000, cesg_received_to_date_cents: 250000, additional_cesg_received_to_date_cents: 50000 }]);
    const r = (await h.call('get_resp_status')) as Status;
    expect(r.beneficiaries[0]).toMatchObject({ additional_cesg_received_to_date_cents: 50000, carry_forward_grant_room_cents: 200000, cesg_lifetime_remaining_cents: 470000 });
  });

  it('computes grant room, carry-forward and the contribution for the maximum grant (worked example)', async () => {
    const h = await resp([{ label: 'eldest', birth_year: 2018, contributions_to_date_cents: 1200000, cesg_received_to_date_cents: 250000 }]);
    txn(h, 'resp1', '2026-03-01', 100000, 'CONTRIBUTION');
    const r = (await h.call('get_resp_status')) as Status;
    // Synthetic data: basic grant 20% of 250,000 = 50,000 a year. Accrued 2018–2025: 8 × 50,000 = 400,000.
    // Received 250,000 → carry-forward 150,000 (3 years). This year's room 50,000 + 150,000 = 200,000,
    // capped at 100,000 per year. 100,000 of grant needs 500,000 contributed; 100,000 already in → 400,000.
    expect(r.beneficiaries[0]).toMatchObject({
      age_this_year: 8,
      contributions_to_date_cents: 1300000,
      contributions_this_year_cents: 100000,
      contributions_this_year_complete: true,
      lifetime_contribution_room_cents: 3700000,
      cesg_lifetime_remaining_cents: 470000,
      annual_basic_grant_cents: 50000,
      carry_forward_grant_room_cents: 150000,
      catch_up_years_available: 3,
      grant_room_this_year_cents: 200000,
      max_grant_this_year_cents: 100000,
      grant_expected_on_contributions_this_year_cents: 20000,
      contribution_for_max_grant_this_year_cents: 400000,
      years_of_eligibility_remaining: 10,
      eligible_this_year: true,
      eligibility_conditional: false,
      requires_user_input: [],
    });
    expect(r.provincial_programs).toEqual({ province: 'ON', programs: {} });
  });

  it('applies the age 16–17 condition and the age cutoff', async () => {
    const h = await resp([
      { label: 'sixteen', birth_year: 2010, contributions_to_date_cents: 0, cesg_received_to_date_cents: 0 },
      { label: 'over', birth_year: 2008, contributions_to_date_cents: 0, cesg_received_to_date_cents: 0 },
    ]);
    const r = (await h.call('get_resp_status')) as Status;
    const [over, sixteen] = r.beneficiaries;
    expect(over).toMatchObject({ label: 'over', eligible_this_year: false, max_grant_this_year_cents: 0, years_of_eligibility_remaining: 0 });
    expect(sixteen).toMatchObject({ label: 'sixteen', eligibility_conditional: true, requires_user_input: ['cesg_age_16_17_condition_met'] });
    const id = String(sixteen?.beneficiary_id);
    await facts(h, 'resp1', {}, '2025-12-31', { beneficiaries: [{ beneficiary_id: id, cesg_age_16_17_condition_met: false }] });
    const again = (await h.call('get_resp_status', { beneficiary_id: id })) as Status;
    expect(again.beneficiaries).toEqual([expect.objectContaining({ eligible_this_year: false, max_grant_this_year_cents: 0 })]);
  });

  it('adds the income-tested grant when family income is on file', async () => {
    const h = await resp([{ label: 'eldest', birth_year: 2018, contributions_to_date_cents: 0, cesg_received_to_date_cents: 0 }], 4000000);
    txn(h, 'resp1', '2026-03-01', 100000, 'CONTRIBUTION');
    const r = (await h.call('get_resp_status')) as Status;
    expect(r.beneficiaries[0]?.additional_cesg).toEqual({ extra_rate_percent: 20, on_first_contribution_cents: 50000, expected_cents: 10000 });
  });

  it('never splits family-plan contributions between beneficiaries', async () => {
    const h = await resp([
      { label: 'eldest', birth_year: 2016, contributions_to_date_cents: 500000, cesg_received_to_date_cents: 100000 },
      { label: 'youngest', birth_year: 2020, contributions_to_date_cents: 300000, cesg_received_to_date_cents: 60000 },
    ]);
    txn(h, 'resp1', '2026-03-01', 200000, 'CONTRIBUTION');
    const r = (await h.call('get_resp_status')) as Status;
    expect(r.beneficiaries.map((b) => b.contributions_this_year_cents)).toEqual([0, 0]);
    expect(r.family_plans).toEqual([
      expect.objectContaining({ account_id: 'resp1', contributions_to_date_cents: 800000, cesg_received_to_date_cents: 160000, unallocated_observed_contributions_cents: 200000 }),
    ]);
  });

  it('asks for statement figures it does not have', async () => {
    const h = await resp([{ label: 'eldest', birth_year: 2018 }]);
    const r = (await h.call('get_resp_status')) as Status;
    expect(r.beneficiaries[0]).toMatchObject({
      carry_forward_grant_room_cents: null,
      contribution_for_max_grant_this_year_cents: null,
      requires_user_input: ['contributions_to_date_cents', 'cesg_received_to_date_cents'],
    });
  });
});
