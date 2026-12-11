/**
 * Money facts and their sign. Contribution room can be negative (CRA shows an
 * excess after an over-contribution) and a balance owed is negative; every
 * other money fact (payment, principal, income, lifetime contributions,
 * assessed value) is refused below zero instead of reaching the arithmetic.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

describe('money fact signs', () => {
  it('stores negative TFSA room as CRA shows it, and reports room remaining below zero', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', {
      account_id: 'tfsa',
      create_account: { institution: 'Other', kind: 'tfsa' },
      facts: { cra_reported_room_cents: -50000 },
      as_of_date: '2026-01-01',
    });
    const r = (await h.call('get_registered_room', { account_type: 'tfsa', tax_year: 2026 })) as { accounts?: { room_remaining_cents: number | null }[]; room_remaining_cents?: number | null };
    expect(JSON.stringify(r)).toMatch(/"room_remaining_cents":-50000/);
  });

  it('stores a negative mortgage balance (an amount owed)', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { account_id: 'home', create_account: { institution: 'Other', kind: 'mortgage' }, facts: { balance_cents: -40000000 } });
  });

  it.each([
    ['payment_cents', 'mortgage'],
    ['original_principal_cents', 'mortgage'],
    ['property_assessed_value_cents', 'mortgage'],
    ['family_net_income_cents', 'resp'],
    ['fhsa_lifetime_contributions_cents', 'fhsa'],
  ])('refuses a negative %s', async (key, kind) => {
    const h = await createHarness();
    const err = await h.callError('upsert_account_facts', { account_id: 'a', create_account: { institution: 'Other', kind }, facts: { [key]: -100 } });
    expect(err).toMatch(new RegExp(`fact ${key} must be a non-negative integer number of cents`));
    // The refused call did not leave the account it was creating.
    expect(h.ctx.db.prepare('SELECT COUNT(*) FROM accounts').pluck().get()).toBe(0);
  });
});

describe('fact dates', () => {
  it('refuses an as_of_date after today, storing nothing', async () => {
    const h = await createHarness();
    const err = await h.callError('upsert_account_facts', {
      account_id: 'tfsa',
      create_account: { institution: 'Other', kind: 'tfsa' },
      facts: { cra_reported_room_cents: 700000 },
      as_of_date: '2027-01-01',
    });
    expect(err).toBe('as_of_date 2027-01-01 is after today (2026-12-10); facts record figures as they stand, not projections');
    expect(h.ctx.db.prepare('SELECT COUNT(*) FROM accounts').pluck().get()).toBe(0);
  });

  it('accepts today', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { account_id: 'tfsa', create_account: { institution: 'Other', kind: 'tfsa' }, facts: { cra_reported_room_cents: 700000 }, as_of_date: '2026-12-10' });
  });

  it('refuses a birth year after this year and an opened_date after today', async () => {
    const h = await createHarness();
    const resp = { account_id: 'resp', create_account: { institution: 'Other', kind: 'resp' } };
    expect(await h.callError('upsert_account_facts', { ...resp, beneficiaries: [{ label: 'A', birth_year: 2027 }] })).toBe('birth_year 2027 is after this year (2026)');
    expect(await h.callError('upsert_account_facts', { ...resp, facts: { opened_date: '2026-12-11' } })).toBe('opened_date 2026-12-11 is after today (2026-12-10)');
    await h.call('upsert_account_facts', { ...resp, beneficiaries: [{ label: 'A', birth_year: 2026 }], facts: { opened_date: '2026-12-10' } });
  });
});

describe('RESP grant figures', () => {
  it('refuses Additional CESG above the total it is part of, also across calls', async () => {
    const h = await createHarness();
    const resp = { account_id: 'resp', create_account: { institution: 'Other', kind: 'resp' } };
    expect(await h.callError('upsert_account_facts', { ...resp, beneficiaries: [{ label: 'A', birth_year: 2018, cesg_received_to_date_cents: 10000, additional_cesg_received_to_date_cents: 50000 }] })).toBe(
      'additional_cesg_received_to_date_cents (50000) is part of cesg_received_to_date_cents (10000) and cannot exceed it (beneficiary A)',
    );
    await h.call('upsert_account_facts', { ...resp, beneficiaries: [{ label: 'A', birth_year: 2018, cesg_received_to_date_cents: 60000, additional_cesg_received_to_date_cents: 5000 }] });
    expect(await h.callError('upsert_account_facts', { account_id: 'resp', beneficiaries: [{ label: 'A', birth_year: 2018, cesg_received_to_date_cents: 1000 }] })).toMatch(/cannot exceed it/);
    // The refused update changed nothing.
    expect(h.ctx.db.prepare('SELECT cesg_received_to_date_cents FROM resp_beneficiaries').pluck().get()).toBe(60000);
  });
});
