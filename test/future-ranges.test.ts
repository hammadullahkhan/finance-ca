/**
 * Months that have not happened are not missing statements, and net worth is
 * reported from recorded balances only, never as of a later date.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const TD = { bank: 'TD', format: 'chequing_csv' };

describe('ranges reaching past today', () => {
  it('reports no month after the current one as missing', async () => {
    const h = await createHarness(); // today 2026-12-10
    await h.call('ingest_statement', { path: h.putStatement('a.csv', '11/03/2026,COFFEE,4.50,,995.50\n'), ...TD });
    const gaps = (await h.call('get_coverage_gaps', { from: '2026-11-01', to: '2040-01-01' })) as { gaps: { missing_months: string[] }[] };
    expect(gaps.gaps[0]?.missing_months).toEqual(['2026-12']);
    const bills = (await h.call('get_bills', { from: '2026-11-01', to: '2040-01-01' })) as { coverage_warning: { missing_months: { months: string[] }[] } };
    expect(bills.coverage_warning.missing_months[0]?.months).toEqual(['2026-12']);
  });

  it('refuses net worth as of a date after today', async () => {
    const h = await createHarness();
    expect(await h.callError('get_net_worth', { as_of: '2031-01-01' })).toBe(
      'as_of 2031-01-01 is after today (2026-12-10); net worth is reported from recorded balances only',
    );
    expect(await h.call('get_net_worth', { as_of: '2026-12-10' })).toBeTruthy();
  });
});
