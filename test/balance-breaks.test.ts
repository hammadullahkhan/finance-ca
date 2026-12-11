/**
 * Consecutive exports of one account must chain: the later opening balance
 * equals the earlier closing balance. A break means rows are missing between
 * them, or a file is another account stored under this id.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

// Synthetic rows run to the end of December 2026; ingest refuses rows dated after its today.
const AFTER_FIXTURES = (): string => '2027-01-15T00:00:00.000Z';

// TD chequing CSV: date, description, debit, credit, balance. November closes at 900.00.
const NOV = '11/02/2026,FAKE GROCER #12,60.00,,940.00\n11/20/2026,SAMPLE COFFEE CO,40.00,,900.00\n';
const DEC_CHAINED = '12/03/2026,FAKE GROCER #12,50.00,,850.00\n12/18/2026,SAMPLE COFFEE CO,20.00,,830.00\n';
// Opens at 875.00 (first row 825.00 after a 50.00 debit): 25.00 of December movement is missing before it.
const DEC_BROKEN = '12/03/2026,FAKE GROCER #12,50.00,,825.00\n12/18/2026,SAMPLE COFFEE CO,20.00,,805.00\n';

async function ingest(h: Harness, name: string, csv: string): Promise<{ status: string; warnings: { code: string }[] }> {
  return (await h.call('ingest_statement', { path: h.putStatement(name, csv), bank: 'TD', format: 'chequing_csv' })) as { status: string; warnings: { code: string }[] };
}

describe('balance continuity between statements', () => {
  it('chained exports report nothing', async () => {
    const h = await createHarness({}, { clock: AFTER_FIXTURES });
    await ingest(h, 'nov.csv', NOV);
    const dec = await ingest(h, 'dec.csv', DEC_CHAINED);
    expect(dec.warnings.map((w) => w.code)).not.toContain('balance_break');
    expect(((await h.call('get_coverage_gaps', {})) as { balance_breaks: unknown[] }).balance_breaks).toEqual([]);
  });

  it('a break is reported at ingest, by get_coverage_gaps and in coverage_warning', async () => {
    const h = await createHarness({}, { clock: AFTER_FIXTURES });
    const nov = await ingest(h, 'nov.csv', NOV);
    const dec = await ingest(h, 'dec.csv', DEC_BROKEN);
    expect(nov.status).toBe('ok');
    expect(dec.warnings.map((w) => w.code)).toContain('balance_break');
    const gaps = (await h.call('get_coverage_gaps', {})) as { balance_breaks: Record<string, unknown>[] };
    expect(gaps.balance_breaks).toHaveLength(1);
    expect(gaps.balance_breaks[0]).toMatchObject({
      account_id: 'td-chequing',
      between: { from: '2026-11-20', to: '2026-12-03' },
      earlier_closing_cents: 90000,
      later_opening_cents: 87500,
      difference_cents: -2500,
    });
    const s = (await h.call('get_spending_summary', { from: '2026-12-01', to: '2026-12-31', group_by: 'category' })) as { coverage_warning: { codes: string[] } | null };
    expect(s.coverage_warning?.codes).toContain('balance_breaks');
    // A range that does not reach the dates between the two statements is not warned about the break.
    const oct = (await h.call('get_spending_summary', { from: '2026-10-01', to: '2026-10-31', group_by: 'category' })) as { coverage_warning: { codes: string[] } | null };
    expect(oct.coverage_warning?.codes ?? []).not.toContain('balance_breaks');
  });

  it('is found whichever file is ingested first, and the earlier file is warned too', async () => {
    const h = await createHarness({}, { clock: AFTER_FIXTURES });
    await ingest(h, 'dec.csv', DEC_BROKEN);
    const nov = await ingest(h, 'nov.csv', NOV);
    expect(nov.warnings.map((w) => w.code)).toContain('balance_break');
  });

  it('an export inside another, after a gap from an earlier one, is not taken for a break', async () => {
    const h = await createHarness({}, { clock: AFTER_FIXTURES });
    await ingest(h, 'nov.csv', NOV);
    await ingest(h, 'dec.csv', DEC_CHAINED);
    // Only the December 18 row: its opening balance (850.00) lies inside the stored December export.
    const inner = await ingest(h, 'dec-18.csv', DEC_CHAINED.split('\n')[1] + '\n');
    expect(inner.status).toBe('ok');
    expect(((await h.call('get_coverage_gaps', {})) as { balance_breaks: unknown[] }).balance_breaks).toEqual([]);
  });

  it('an overlapping, deduplicated export is not taken for a break', async () => {
    const h = await createHarness({}, { clock: AFTER_FIXTURES });
    await ingest(h, 'nov.csv', NOV);
    const both = await ingest(h, 'nov-dec.csv', NOV.split('\n')[1] + '\n' + DEC_CHAINED);
    expect(both.status).toBe('ok');
    expect(((await h.call('get_coverage_gaps', {})) as { balance_breaks: unknown[] }).balance_breaks).toEqual([]);
  });
});
