/**
 * A household of two. Contribution room belongs to a person (doc 05 §2.1, CLAUDE.md rule 7): the newest CRA figure used
 * to be taken for everyone's, with both people's contributions subtracted from it. Two slips of one employer used to
 * replace each other.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
const plan = (id: string, kind: string, facts: object, as_of_date = '2026-01-01'): Promise<unknown> =>
  h.call('upsert_account_facts', { account_id: id, create_account: { institution: 'TD', kind }, facts, as_of_date });
const room = async (args: object): Promise<Record<string, unknown> & { notes: string[]; requires_user_input: string[] }> =>
  (await h.call('get_registered_room', { tax_year: 2026, ...args })) as never;
const chequing = (id: string, rows: string[]): Promise<unknown> =>
  h.call('ingest_statement', { path: h.putStatement(`inbox/${id}.csv`, rows.join('\n') + '\n'), bank: 'TD', format: 'chequing_csv', account_id: id });

describe('room of two people', () => {
  it('each person has their own figure and contributions', async () => {
    await plan('tfsa-a', 'tfsa', { cra_reported_room_cents: 3000000, person: 'me' });
    await plan('tfsa-b', 'tfsa', { cra_reported_room_cents: 500000, person: 'Spouse' }, '2026-02-01');
    await chequing('chq-a', ['03/02/2026,FAKE TFSA CONTRIBUTION,1000.00,,4000.00']);
    await chequing('chq-b', ['03/03/2026,FAKE TFSA CONTRIBUTION,200.00,,800.00']);
    await h.call('upsert_account_facts', { account_id: 'chq-a', facts: { person: 'me' } });
    await h.call('upsert_account_facts', { account_id: 'chq-b', facts: { person: 'spouse' } });
    // 30,000 − 1,000 and 5,000 − 200
    expect(await room({ account_type: 'tfsa', person: 'me' })).toMatchObject({ person: 'me', room_remaining_cents: 2900000, contributions_ytd_cents: 100000 });
    expect(await room({ account_type: 'tfsa', person: 'spouse' })).toMatchObject({ room_remaining_cents: 480000, contributions_ytd_cents: 20000 });
    expect(await h.callError('get_registered_room', { account_type: 'tfsa' })).toMatch(/not all one person's: tfsa-a \(me\), tfsa-b \(Spouse\)/);
    expect(await h.callError('get_registered_room', { account_type: 'tfsa', person: 'kid' })).toMatch(/no tfsa account has person "kid"; on file: me, Spouse/);
  });

  it('a contribution from a joint account is named, not given to either', async () => {
    await plan('tfsa-a', 'tfsa', { cra_reported_room_cents: 3000000, person: 'me' });
    await plan('tfsa-b', 'tfsa', { cra_reported_room_cents: 500000, person: 'spouse' });
    await chequing('joint', ['03/02/2026,FAKE TFSA CONTRIBUTION,1000.00,,4000.00']);
    const r = await room({ account_type: 'tfsa', person: 'me' });
    expect(r).toMatchObject({ room_remaining_cents: 3000000, contributions_ytd_cents: 0, contributions_of_unknown_person_cents: 100000 });
    expect(r.notes.join(' ')).toMatch(/whose plan they went into is not known/);
  });

  it('two figures and no word on whose they are give no room', async () => {
    await plan('rrsp-a', 'rrsp', { cra_reported_room_cents: 3000000 }, '2026-04-01');
    await plan('rrsp-b', 'rrsp', { cra_reported_room_cents: 500000 }, '2026-05-01');
    const r = await room({ account_type: 'rrsp' });
    expect(r).toMatchObject({ room_remaining_cents: null, room_basis: null, requires_user_input: ['person for rrsp-a and rrsp-b'] });
    expect(r.notes.join(' ')).toMatch(/if one person's, remove the older figure/);
  });

  it('one person with two plans keeps one figure for both', async () => {
    await plan('fhsa-a', 'fhsa', { cra_reported_room_cents: 800000 });
    await plan('fhsa-b', 'fhsa', { balance_cents: 100 });
    const r = await room({ account_type: 'fhsa' });
    expect(r).toMatchObject({ room_remaining_cents: 800000 });
    expect(r.notes.join(' ')).toMatch(/taken to be one person's/);
  });

  it('a plan whose person is missing is asked about', async () => {
    await plan('tfsa-a', 'tfsa', { cra_reported_room_cents: 3000000, person: 'me' });
    await plan('tfsa-b', 'tfsa', { balance_cents: 100 });
    expect(await h.callError('get_registered_room', { account_type: 'tfsa' })).toMatch(/tfsa-b \(person not on file\).*set the person fact/);
    expect((await room({ account_type: 'tfsa', person: 'me' })).notes.join(' ')).toMatch(/Whose account tfsa-b is, is not on file/);
  });

  it("the spouse's own account does not use up a lone plan's room", async () => {
    await plan('tfsa-a', 'tfsa', { cra_reported_room_cents: 3000000, person: 'me' });
    await chequing('chq-b', ['03/03/2026,FAKE TFSA CONTRIBUTION,200.00,,800.00']);
    await h.call('upsert_account_facts', { account_id: 'chq-b', facts: { person: 'spouse' } });
    expect(await room({ account_type: 'tfsa' })).toMatchObject({ room_remaining_cents: 3000000 });
  });
});

describe('slips of two people', () => {
  const slip = (person: string | undefined, gross: number): Promise<unknown> =>
    h.call('record_income_slip', { tax_year: 2025, payer: 'Acme', kind: 't4', employment_income_cents: gross, income_tax_deducted_cents: 100000, ...(person === undefined ? {} : { person }) });

  it('at one employer are kept apart and totalled for each', async () => {
    await slip('me', 6000000);
    expect(await slip('spouse', 5000000)).toMatchObject({ replaced: null });
    const s = (await h.call('get_income_and_tax_summary', { tax_year: 2025 })) as Record<string, unknown>;
    expect(s.slip_totals).toMatchObject({ employment_income_cents: 11000000 });
    expect(s.slip_totals_by_person).toMatchObject([{ person: 'me', employment_income_cents: 6000000 }, { person: 'spouse', employment_income_cents: 5000000 }]);
    expect(await slip('ME', 6100000)).toMatchObject({ replaced: { employment_income_cents: 6000000 } });
    expect(await h.call('remove_income_slip', { tax_year: 2025, payer: 'Acme', person: 'spouse' })).toMatchObject({ removed: { person: 'spouse' }, remaining_payers: ['Acme (ME)'] });
  });

  it('the same payer with and without a person is pointed out', async () => {
    await slip(undefined, 6000000);
    expect(await slip('me', 6000000)).toMatchObject({ same_payer_also_recorded: [{ person: null }] });
  });
});

it('a child on two plans is told apart from two children', async () => {
  const child = { label: 'Eldest', birth_year: 2018, contributions_to_date_cents: 100000, cesg_received_to_date_cents: 20000 };
  for (const id of ['resp-a', 'resp-b']) await h.call('upsert_account_facts', { account_id: id, create_account: { institution: 'TD', kind: 'resp' }, beneficiaries: [child], as_of_date: '2025-12-31' });
  const r = (await h.call('get_resp_status')) as { beneficiaries: { notes: string[] }[] };
  expect(r.beneficiaries).toHaveLength(2);
  for (const b of r.beneficiaries) expect(b.notes[0]).toMatch(/also on resp-[ab].*too high by what the other plan has used/);
});
