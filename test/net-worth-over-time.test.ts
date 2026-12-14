/**
 * Net worth asked weeks and months after a balance was typed in. Leaving a
 * mortgage out while its home stays in doubles the total. Invented amounts.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

interface NetWorth {
  total_cents: number;
  excluded_accounts: { account_id: string }[];
  coverage_warning: { codes: string[]; message: string } | null;
}

async function onFile(): Promise<{ h: Harness; at: (day: string) => Promise<NetWorth> }> {
  let today = '2026-12-10';
  const h = await createHarness({}, { clock: () => `${today}T12:00:00.000Z` });
  const add = (account_id: string, kind: string, facts: Record<string, number>): Promise<unknown> => h.call('upsert_account_facts', { account_id, create_account: { institution: 'TD', kind }, facts });
  await add('home', 'mortgage', { balance_cents: -40000000, property_assessed_value_cents: 80000000 });
  await add('tfsa', 'tfsa', { balance_cents: 1000000 });
  await add('credit-line', 'line_of_credit', { balance_cents: -500000 });
  await add('spare', 'savings', { balance_cents: 200000 });
  return {
    h,
    at: async (day) => {
      today = day;
      return (await h.call('get_net_worth')) as NetWorth;
    },
  };
}

describe('get_net_worth', () => {
  it('keeps a mortgage or investment balance for a year, and says when money owed drops out', async () => {
    const { at } = await onFile();
    expect(await at('2027-02-01')).toMatchObject({ total_cents: 40700000, excluded_accounts: [], coverage_warning: null });

    const spring = await at('2027-03-01');
    expect(spring.total_cents).toBe(41000000);
    expect(spring.excluded_accounts.map((e) => e.account_id)).toEqual(['credit-line', 'spare']);
    expect(spring.coverage_warning?.codes).toEqual(['balances_left_out']);
    expect(spring.coverage_warning?.message).toMatch(/^money owed on credit-line \(latest 2026-12-10\) is not in the total, so it is too high by that much; spare \(latest 2026-12-10\) is not in the total; /);

    const later = await at('2028-03-01');
    expect(later.total_cents).toBe(80000000);
    expect(later.coverage_warning?.message).toMatch(/money owed on credit-line .*home \(latest 2026-12-10\) is not in the total/);
  });

  it('names a loan stored without a balance, and nothing once it is closed', async () => {
    const { h, at } = await onFile();
    await h.call('upsert_account_facts', { account_id: 'car', create_account: { institution: 'Other', kind: 'loan' } });
    expect((await at('2026-12-11')).coverage_warning?.message).toMatch(/money owed on car \(no balance\) is not in the total/);
    await h.call('upsert_account_facts', { account_id: 'car', facts: { closed_date: '2026-12-11' } });
    expect((await at('2026-12-12')).coverage_warning).toBeNull();
  });
});
