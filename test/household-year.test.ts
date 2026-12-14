/**
 * Found by working an invented household's year out by hand: card refunds from
 * shops with no category, a large purchase hidden by a mortgage payment, and a
 * savings account imported from an export that looks like a chequing one.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

const R = { from: '2026-01-01', to: '2026-12-31' };
type Row = [string, string, number];

async function put(h: Harness, name: string, format: string, rows: Row[], account_id?: string): Promise<void> {
  let balance = 500000;
  const csv = [...rows]
    .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
    .map(([d, text, c]) => {
      balance += format === 'credit_card_csv' ? -c : c;
      const a = (Math.abs(c) / 100).toFixed(2);
      return `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(0, 4)},${text},${c < 0 ? a : ''},${c < 0 ? '' : a},${(balance / 100).toFixed(2)}`;
    })
    .join('\n');
  await h.call('ingest_statement', { path: h.putStatement(`inbox/${name}`, csv + '\n'), bank: 'TD', format, account_id });
}

describe('money back on a card from a shop with no category', () => {
  it('is a refund, not income; a deposit with no category is still named as such', async () => {
    const h = await createHarness();
    await put(h, 'c.csv', 'credit_card_csv', [['2026-03-05', 'FAKE MARLOW', -180000], ['2026-04-02', 'FAKE MARLOW', 180000], ['2026-04-05', 'ODD PAYMENT', 5000]]);
    await put(h, 'q.csv', 'chequing_csv', [['2026-03-05', 'FAKE EMPLOYER  PAY', 300000], ['2026-03-09', 'E-TRANSFER ***a1b', 80000]]);
    expect(await h.call('get_cash_flow', { ...R, granularity: 'year' })).toMatchObject({
      total: { inflow_cents: 385000, refunds_cents: 180000, outflow_cents: -180000, net_cents: 385000 },
      inflow_without_category_cents: 85000,
    });
    expect(await h.call('get_spending_summary', { ...R, group_by: 'category' })).toMatchObject({ refunds_not_counted: { total_cents: 180000, txn_count: 1 } });
    expect(await h.call('get_income_and_tax_summary', { tax_year: 2026 })).toMatchObject({
      received_total_cents: 300000,
      not_income: { purchase_refunds_cents: 180000, deposits_with_no_category: { total_cents: 85000, txn_count: 2 } },
    });
  });
});

describe('a large first purchase', () => {
  it('is flagged although the mortgage payment is larger', async () => {
    const h = await createHarness();
    const rows: Row[] = [];
    for (let m = 1; m <= 10; m++) {
      const mm = String(m).padStart(2, '0');
      rows.push([`2026-${mm}-01`, 'FAKE BANK MORTGAGE', -210000]);
      // Irregular days and amounts: ordinary shopping.
      for (let i = 0; i < 4; i++) rows.push([`2026-${mm}-${String(3 + i * 6 + ((m * (i + 2)) % 5)).padStart(2, '0')}`, `SAMPLE SHOP ${'ABCD'[i] ?? ''}`, -(2000 + ((m * 37 + i * 911) % 60) * 100)]);
    }
    rows.push(['2026-10-29', 'FAKE SOFA STORE', -180000]);
    await put(h, 'q.csv', 'chequing_csv', rows);
    const r = (await h.call('find_anomalies', { from: '2026-10-01', to: '2026-10-31' })) as { anomalies: { reason: string; merchant: string }[] };
    expect(r.anomalies.filter((a) => a.reason === 'new_merchant_large_amount').map((a) => a.merchant)).toEqual(['Fake Sofa Store']);
  });
});

describe('a savings account imported from a chequing-style export', () => {
  it('can be turned into savings, and no other kind can change', async () => {
    const h = await createHarness();
    await put(h, 's.csv', 'chequing_csv', [['2026-03-05', 'INTEREST CREDIT', 300]], 'td-savings');
    const change = (kind: string): Record<string, unknown> => ({ account_id: 'td-savings', create_account: { institution: 'TD', kind } });
    expect(await h.call('upsert_account_facts', change('savings'))).toMatchObject({ account: { kind: 'savings' } });
    expect(await h.call('list_accounts')).toMatchObject({ accounts: [{ account_id: 'td-savings', kind: 'savings' }] });
    expect(await h.callError('upsert_account_facts', change('credit_card'))).toMatch(/already exists as a savings account/);
  });
});
