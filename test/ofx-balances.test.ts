/**
 * OFX files state one balance and no opening balance. One file cannot be
 * checked alone, but two in a row can; and the balance is the one at download,
 * which is not the closing balance of an export of last month.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

type Row = [string, string, number];
interface Export {
  from: string;
  to: string;
  rows: Row[];
  balance: number;
  asOf?: string;
}
const d = (x: string): string => x.replace(/-/g, '');
const ofx = (e: Export): string =>
  'OFXHEADER:100\nDATA:OFXSGML\n\n<OFX><SIGNONMSGSRSV1><SONRS><FI><ORG>FAKE CU<FID>0</FI></SONRS></SIGNONMSGSRSV1>' +
  '<BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>CAD<BANKACCTFROM><ACCTID>0000<ACCTTYPE>CHECKING</BANKACCTFROM>' +
  `<BANKTRANLIST><DTSTART>${d(e.from)}<DTEND>${d(e.to)}` +
  e.rows.map(([date, name, c]) => `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>${d(date)}<TRNAMT>${(c / 100).toFixed(2)}<NAME>${name}</STMTTRN>`).join('') +
  `</BANKTRANLIST><LEDGERBAL><BALAMT>${(e.balance / 100).toFixed(2)}<DTASOF>${d(e.asOf ?? e.to)}</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>\n`;

const put = async (h: Harness, name: string, e: Export): Promise<string[]> =>
  ((await h.call('ingest_statement', { path: h.putStatement(`inbox/${name}`, ofx(e)) })) as { warnings: { code: string }[] }).warnings.map((w) => w.code);
const breaks = async (h: Harness): Promise<number[]> => ((await h.call('get_coverage_gaps')) as { balance_breaks: { difference_cents: number }[] }).balance_breaks.map((b) => b.difference_cents);
const balances = async (h: Harness): Promise<[string, number][]> =>
  ((await h.call('get_balance_history', { account_id: 'other-chequing-0000' })) as { balances: { date: string; balance_cents: number }[] }).balances.map((b) => [b.date, b.balance_cents]);

const SEP: Export = { from: '2026-09-01', to: '2026-09-30', rows: [['2026-09-10', 'FAKE MARLOW', -2000]], balance: 50000 };
const OCT: Export = { from: '2026-10-01', to: '2026-10-31', rows: [['2026-10-05', 'FAKE OAKDALE', -3000], ['2026-10-20', 'FAKE EMPLOYER', 10000]], balance: 57000 };

describe('two OFX files in a row', () => {
  it('whose balances carry on raise nothing, whichever comes first', async () => {
    const h = await createHarness();
    expect(await put(h, 'oct.ofx', OCT)).not.toContain('balance_break');
    expect(await put(h, 'sep.ofx', SEP)).not.toContain('balance_break');
    expect(await breaks(h)).toEqual([]);
  });

  it('a row missing from the second is reported, by its amount', async () => {
    const h = await createHarness();
    await put(h, 'sep.ofx', SEP);
    expect(await put(h, 'oct.ofx', { ...OCT, rows: OCT.rows.slice(1) })).toContain('balance_break');
    expect(await breaks(h)).toEqual([-3000]);
  });

  it('rows the second shares with the first are counted once', async () => {
    const h = await createHarness();
    await put(h, 'sep.ofx', SEP);
    await put(h, 'both.ofx', { ...OCT, from: SEP.from, rows: [...SEP.rows, ...OCT.rows] });
    await put(h, 'nov.ofx', { from: '2026-11-01', to: '2026-11-30', rows: [['2026-11-02', 'FAKE MARLOW', -1000]], balance: 56000 });
    expect(await breaks(h)).toEqual([]);
  });
});

describe('a ledger balance of another day', () => {
  it('after the export ends is stored under its own date, and not taken for the closing balance', async () => {
    const h = await createHarness();
    await put(h, 'sep.ofx', SEP);
    expect(await put(h, 'oct.ofx', { ...OCT, balance: 12345, asOf: '2026-12-05' })).toContain('balance_date_differs');
    expect(await balances(h)).toEqual([['2026-09-30', 50000], ['2026-12-05', 12345]]);
    expect(await breaks(h)).toEqual([]);
  });

  it('before the last day is the closing balance when nothing was posted in between, and not otherwise', async () => {
    const quiet = await createHarness();
    expect(await put(quiet, 'oct.ofx', { ...OCT, asOf: '2026-10-30' })).not.toContain('balance_date_differs');
    expect(await balances(quiet)).toEqual([['2026-10-31', 57000]]);
    const busy = await createHarness();
    expect(await put(busy, 'oct.ofx', { ...OCT, balance: 47000, asOf: '2026-10-19' })).toContain('balance_date_differs');
    expect(await balances(busy)).toEqual([['2026-10-19', 47000]]);
  });

  it('stored by an earlier version as the closing balance raises no false alarm', async () => {
    const h = await createHarness();
    await put(h, 'sep.ofx', SEP);
    await put(h, 'oct.ofx', { ...OCT, balance: 12345 });
    expect(await breaks(h)).toHaveLength(1);
    h.ctx.db.prepare(`UPDATE ingest_batches SET warnings_json = '[{"code":"balance_date_differs","message":"x"}]' WHERE period_from = '2026-10-01'`).run();
    expect(await breaks(h)).toEqual([]);
  });
});
