/**
 * Regular bills whose amount changes (electricity), chance look-alikes at a
 * shop visited often, instalments that start again, and pay filed under Income
 * itself. All merchants and amounts are invented.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

interface Recurring {
  recurring: {
    merchant: string;
    cadence: string;
    occurrences: number;
    typical_amount_cents: number;
    amount_varies: boolean;
    appears_active: boolean;
    annualized_cost_cents: number | null;
    later_charges: { txn_count: number; last_date: string; last_amount_cents: number } | null;
  }[];
}

type Line = [date: string, text: string, cents: number];

async function store(lines: readonly Line[]): Promise<Harness> {
  const h = await createHarness();
  let balance = 1_000_000;
  const csv = [...lines]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([d, text, cents]) => {
      balance += cents;
      const amount = (Math.abs(cents) / 100).toFixed(2);
      return `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(0, 4)},${text},${cents < 0 ? amount : ''},${cents < 0 ? '' : amount},${(balance / 100).toFixed(2)}\n`;
    })
    .join('');
  await h.call('ingest_statement', { path: h.putStatement('a.csv', csv), bank: 'TD', format: 'chequing_csv' });
  return h;
}
const recurring = async (h: Harness): Promise<Recurring['recurring']> => ((await h.call('get_recurring_charges')) as Recurring).recurring;

const POWER: Line[] = [
  ['2026-05-20', 'FAKETOWN POWER', -11000],
  ['2026-06-21', 'FAKETOWN POWER', -16000],
  ['2026-07-19', 'FAKETOWN POWER', -24000],
  ['2026-08-23', 'FAKETOWN POWER', -29000],
  ['2026-09-20', 'FAKETOWN POWER', -20000],
];
const END: Line = ['2026-09-30', 'SAMPLE ODDS', -100];

describe('a regular bill with a different amount each time', () => {
  it('is found by its dates, with the average as its yearly cost', async () => {
    const [r, ...rest] = await recurring(await store([...POWER, END]));
    expect(rest).toEqual([]);
    expect(r).toMatchObject({ merchant: 'Faketown Power', cadence: 'monthly', occurrences: 5, amount_varies: true, typical_amount_cents: -20000, appears_active: true });
    expect(r).not.toHaveProperty('later_charges');
    expect(r?.annualized_cost_cents).toBe(-240000); // 1000.00 over 5 charges, 12 times a year
  });

  it('is not seen in a shop visited about once a month: one interval that does not fit is enough', async () => {
    const shop = POWER.map(([d, , cents]): Line => [d === '2026-08-23' ? '2026-08-30' : d, 'FAKE SHOP', cents]);
    expect(await recurring(await store([...shop, END]))).toEqual([]);
  });

  it('nor in three charges, which can line up by chance', async () => {
    expect(await recurring(await store([...POWER.slice(0, 3), END]))).toEqual([]);
  });

  it('a very high bill is still flagged against its category', async () => {
    const lines: Line[] = [...POWER, ['2026-10-21', 'FAKETOWN POWER', -290000], ['2026-10-31', 'SAMPLE ODDS', -100]];
    const h = await store(lines);
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'Faketown', category: 'Utilities' });
    const r = (await h.call('find_anomalies', { from: '2026-10-01', to: '2026-10-31' })) as { anomalies: { amount_cents: number; reason: string }[] };
    expect(r.anomalies.filter((a) => a.amount_cents === -290000).map((a) => a.reason)).toContain('amount_outlier_for_category');
  });
});

describe('a shop visited often', () => {
  const day = (i: number): string => new Date(Date.UTC(2026, 4, 1 + i * 3)).toISOString().slice(0, 10);
  // Every third day for five months, always a different amount.
  const visits = Array.from({ length: 50 }, (_, i): Line => [day(i), 'SAMPLE CAFE', -(500 + ((i * 37) % 50) * 40)]);

  it('similar amounts a month apart are not a subscription', async () => {
    const alike: Line[] = [['2026-05-05', 'SAMPLE CAFE', -5000], ['2026-06-04', 'SAMPLE CAFE', -5090], ['2026-07-06', 'SAMPLE CAFE', -5040]];
    expect(await recurring(await store([...visits, ...alike]))).toEqual([]);
  });

  it('one exact price a month apart is', async () => {
    const pass: Line[] = [['2026-05-05', 'SAMPLE CAFE', -5000], ['2026-06-05', 'SAMPLE CAFE', -5000], ['2026-07-05', 'SAMPLE CAFE', -5000]];
    expect((await recurring(await store([...visits, ...pass]))).map((r) => [r.typical_amount_cents, r.occurrences])).toEqual([[-5000, 3]]);
  });

  it('so is one day of the month, at a price that follows the exchange rate', async () => {
    const usd: Line[] = [['2026-05-12', 'SAMPLE CAFE', -5000], ['2026-06-12', 'SAMPLE CAFE', -5090], ['2026-07-13', 'SAMPLE CAFE', -5040], ['2026-08-12', 'SAMPLE CAFE', -4980]];
    expect((await recurring(await store([...visits, ...usd]))).map((r) => r.occurrences)).toEqual([4]);
  });
});

it('instalments that start again at a new price are reported as later charges', async () => {
  const bill = (d: string, cents: number): Line => [d, 'FAKETOWN TAXES', cents];
  const h = await store([bill('2026-02-17', -90000), bill('2026-03-19', -90000), bill('2026-04-17', -90000), bill('2026-07-23', -99000), bill('2026-08-18', -99000), bill('2026-09-04', -99000), END]);
  expect(await recurring(h)).toMatchObject([{ occurrences: 3, appears_active: false, annualized_cost_cents: null, later_charges: { txn_count: 3, last_date: '2026-09-04', last_amount_cents: -99000 } }]);
});

it('a search need not match punctuation or spaces, unless it is short', async () => {
  const h = await store([
    ['2026-03-01', "SAMPLE O'MARLOW & SONS", -1000],
    ['2026-03-02', 'FAKEDEPOT 12', -2000],
    ['2026-03-03', 'PRINCESS OAKDALE', -3000],
  ]);
  const found = async (text: string): Promise<number> => ((await h.call('query_transactions', { merchant_contains: text })) as { total_matching: number }).total_matching;
  expect([await found('omarlow'), await found('o marlow and'), await found('fake depot'), await found('FAKE-DEPOT 12')]).toEqual([1, 0, 1, 1]);
  expect([await found('esso'), await found('!!!')]).toEqual([0, 0]);
  expect(await found("o'marlow & sons")).toBe(1);
  // A hidden health purchase is still never searched.
  await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'Fakedepot', category: 'Pharmacy' });
  expect(await found('fake depot')).toBe(0);
});

it('pay and benefits filed under Income itself are counted by what the bank calls them', async () => {
  const h = await store([
    ['2026-03-13', 'SAMPLE EMPLOYER  PAY', 200000],
    ['2026-03-20', 'CANADA CHILD BENEFIT', 40000],
    ['2026-03-25', 'SAMPLE LTD', 10000],
  ]);
  await h.call('set_category_rule', { match_type: 'description_regex', pattern: 'SAMPLE|CHILD', category: 'Income' });
  const s = (await h.call('get_income_and_tax_summary', { tax_year: 2026 })) as { received: Record<string, { total_cents: number }>; received_total_cents: number };
  expect(Object.fromEntries(Object.entries(s.received).map(([k, v]) => [k, v.total_cents]))).toEqual({ pay: 200000, benefits: 40000, other_income: 0, interest: 0, income_of_no_stated_type: 10000 });
  expect(s.received_total_cents).toBe(250000);
});
