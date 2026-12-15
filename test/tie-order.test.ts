/**
 * Equal sort keys must not fall back to the order rows were stored in: the
 * same data ingested in two orders gives byte-identical answers even when
 * every row ties. (Companion to order-independence.test.ts, whose fixtures
 * have few ties.)
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

// Two chequing files, each with the same amounts on the same days under different payees.
const A = '11/05/2026,SAMPLE HYDRO A,50.00,,950.00\n11/05/2026,SAMPLE CAFE A,5.00,,945.00\n';
const B = '11/05/2026,SAMPLE HYDRO B,50.00,,950.00\n11/05/2026,SAMPLE CAFE B,5.00,,945.00\n';

async function answers(first: [string, string], second: [string, string]): Promise<string[]> {
  const h = await createHarness();
  await h.call('set_category_rule', { match_type: 'description_regex', pattern: 'HYDRO', category: 'Utilities' });
  await h.call('upsert_account_facts', { account_id: 'td-chequing-b', create_account: { institution: 'TD', kind: 'chequing', mask: '0002' }, facts: {} });
  for (const [id, text] of [first, second]) {
    const r = (await h.call('ingest_statement', { path: h.putStatement(`${id}.csv`, text), bank: 'TD', format: 'chequing_csv', account_id: id })) as { status: string };
    expect(r.status).toBe('ok');
  }
  const range = { from: '2026-11-01', to: '2026-11-30' };
  const out: string[] = [];
  for (const g of ['month', 'quarter', 'year', 'category', 'merchant', 'account', 'month_category', 'year_category']) out.push(JSON.stringify(await h.call('get_spending_summary', { ...range, group_by: g, direction: 'both' })));
  out.push(JSON.stringify(await h.call('get_bills', range)));
  out.push(JSON.stringify(await h.call('get_uncategorized', {})));
  out.push(JSON.stringify(await h.call('query_transactions', { ...range, order_by: 'amount' })));
  out.push(JSON.stringify(await h.call('query_transactions', range)));
  return out;
}

describe('ties sort the same whatever the ingest order', () => {
  it('spending, bills, uncategorized and transactions', async () => {
    const a: [string, string] = ['td-chequing-a', A];
    const b: [string, string] = ['td-chequing-b', B];
    expect(await answers(b, a)).toEqual(await answers(a, b));
  });
});
