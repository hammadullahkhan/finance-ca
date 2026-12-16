/**
 * Years of statements: get_coverage_gaps can show each account's months as
 * one short line per year, and names an account that seems to carry on under
 * a new id (a card replaced with a new number), so its old balance is not
 * counted on as if it were still open.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

const LATER = (): string => '2027-03-15T00:00:00.000Z';

// TD chequing CSV: date, description, debit, credit, balance. November closes at 900.00.
const NOV = '11/02/2026,FAKE GROCER #12,60.00,,940.00\n11/20/2026,SAMPLE COFFEE CO,40.00,,900.00\n';
// Opens at 900.00: carries on from November.
const DEC = '12/03/2026,FAKE GROCER #12,50.00,,850.00\n12/18/2026,SAMPLE COFFEE CO,20.00,,830.00\n';
const FEB = '02/03/2027,FAKE GROCER #12,50.00,,780.00\n02/18/2027,SAMPLE COFFEE CO,20.00,,760.00\n';

async function ingest(h: Harness, name: string, csv: string, accountId?: string): Promise<string> {
  const r = (await h.call('ingest_statement', { path: h.putStatement(name, csv), bank: 'TD', format: 'chequing_csv', ...(accountId ? { account_id: accountId } : {}) })) as { status: string };
  return r.status;
}

interface Gaps {
  months_by_year?: Record<string, Record<string, string>>;
  possible_continuations: Record<string, unknown>[];
}

describe('get_coverage_gaps across years', () => {
  it('by_year shows each year as twelve months: x stored, . missing, - outside the records', async () => {
    const h = await createHarness({}, { clock: LATER });
    expect(await ingest(h, 'nov.csv', NOV)).toBe('ok');
    expect(await ingest(h, 'feb.csv', FEB)).toBe('ok');
    const g = (await h.call('get_coverage_gaps', { by_year: true })) as Gaps;
    expect(g.months_by_year).toEqual({ 'td-chequing': { '2026': '----------x.', '2027': '.x----------' } });
    // A range wider than the records shows the months before the first statement as missing.
    const wide = (await h.call('get_coverage_gaps', { by_year: true, from: '2026-09-01' })) as Gaps;
    expect(wide.months_by_year?.['td-chequing']?.['2026']).toBe('--------..x.');
    // Left out unless asked for.
    expect((await h.call('get_coverage_gaps', {})) as Gaps).not.toHaveProperty('months_by_year');
  });

  it('names an account that carries on under a new id, until the old one has a closed_date', async () => {
    const h = await createHarness({}, { clock: LATER });
    expect(await ingest(h, 'nov.csv', NOV)).toBe('ok');
    expect(await ingest(h, 'dec.csv', DEC, 'td-chequing-new')).toBe('ok');
    const g = (await h.call('get_coverage_gaps', {})) as Gaps;
    expect(g.possible_continuations).toEqual([
      {
        earlier_account_id: 'td-chequing',
        later_account_id: 'td-chequing-new',
        earlier_last_statement_to: '2026-11-20',
        later_first_statement_from: '2026-12-03',
        balance_cents: 90000,
      },
    ]);
    await h.call('upsert_account_facts', { account_id: 'td-chequing', facts: { closed_date: '2026-11-30' } });
    expect(((await h.call('get_coverage_gaps', {})) as Gaps).possible_continuations).toEqual([]);
  });

  it('a balance that does not carry on, or a long wait, is not a continuation', async () => {
    const h = await createHarness({}, { clock: LATER });
    await ingest(h, 'nov.csv', NOV);
    await ingest(h, 'feb.csv', FEB, 'td-chequing-other');
    expect(((await h.call('get_coverage_gaps', {})) as Gaps).possible_continuations).toEqual([]);
  });
});
