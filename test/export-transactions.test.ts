/**
 * "Give me a spreadsheet of this year's transactions" meant paging thousands of rows through the chat.
 * export_transactions writes them to a CSV file in the data folder and returns its path. Statement text is untrusted,
 * so a cell that would start a formula is defused; health rows are blank unless asked for, as in query_transactions.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { plainCents } from '../src/money.js';
import { createHarness } from './helpers/harness.js';

const CSV =
  '11/01/2026,FAKE GROCER,1234.50,,8765.50\n' +
  '11/02/2026,"=HYPERLINK(""http://x"")",5.00,,8760.50\n' +
  '11/03/2026,"CAFE, ""LE"" BISTRO",7.25,,8753.25\n' +
  '11/04/2026,REXALL #123 TORONTO ON,25.00,,8728.25\n' +
  '11/05/2026,SAMPLE EMPLOYER PAY,,2000.00,10728.25\n' +
  '11/06/2026,VIDÉOTRON,60.00,,10668.25\n';

type Exported = { file: string | null; rows: number; first_date?: string; last_date?: string; redacted_rows?: number; rows_not_searched?: { count: number } };

async function harness(settings?: Record<string, unknown>): Promise<Awaited<ReturnType<typeof createHarness>>> {
  const h = await createHarness(settings as never);
  await h.call('ingest_statement', { path: h.putStatement('td.csv', CSV), bank: 'TD', format: 'chequing_csv' });
  return h;
}

const exportsDir = (h: Awaited<ReturnType<typeof createHarness>>): string => join(h.ctx.config.home, 'exports');
const read = (h: Awaited<ReturnType<typeof createHarness>>, name: string): string[] => {
  const text = readFileSync(join(exportsDir(h), name), 'utf8');
  expect(text.startsWith('﻿')).toBe(true);
  expect(text.endsWith('\r\n')).toBe(true);
  return text.slice(1).trimEnd().split('\r\n');
};

describe('export_transactions', () => {
  it('writes every matching row, oldest first, with dollar amounts and a header', async () => {
    const h = await harness();
    const r = (await h.call('export_transactions', { from: '2026-11' , to: '2026-11' })) as Exported;
    expect(r).toMatchObject({ rows: 6, first_date: '2026-11-01', last_date: '2026-11-06', redacted_rows: 1 });
    expect(r.file).toMatch(/exports[\\/]transactions-\d{4}-\d\d-\d\d\.csv$/);
    const [head, ...lines] = read(h, readdirSync(exportsDir(h))[0] ?? '');
    expect(head).toBe('date,posted_date,account_id,amount,merchant,category,parent_category,description,is_transfer,redacted,transaction_id');
    expect(lines).toHaveLength(6);
    expect(lines.map((l) => l.split(',')[0])).toEqual(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06']);
    expect(lines[0]).toMatch(/^2026-11-01,,td-chequing[^,]*,-1234\.50,/);
    expect(lines[4]).toMatch(/,2000\.00,/);
    expect(lines[5]).toContain('VIDÉOTRON');
    // The same rows as query_transactions, by id.
    const q = (await h.call('query_transactions', { from: '2026-11-01', to: '2026-11-30' })) as { transactions: { id: string }[] };
    expect(lines.map((l) => l.slice(l.lastIndexOf(',') + 1)).sort()).toEqual(q.transactions.map((t) => t.id).sort());
  });

  it('defuses formulas and quotes commas and quotes', async () => {
    const h = await harness();
    await h.call('export_transactions', {});
    const text = read(h, readdirSync(exportsDir(h))[0] ?? '').join('\n');
    expect(text).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(text).not.toMatch(/(^|,)=HYPERLINK/m);
    expect(text).toContain('"CAFE, ""LE"" BISTRO"');
  });

  it('a health row is blank unless asked for, and the whole file with redact_merchants', async () => {
    const h = await harness();
    await h.call('export_transactions', {});
    const hidden = read(h, readdirSync(exportsDir(h))[0] ?? '').join('\n');
    expect(hidden).not.toMatch(/REXALL/i);
    expect(hidden).toMatch(/2026-11-04,,[^,]+,-25\.00,,Health,,,,yes,/);
    const shown = (await h.call('export_transactions', { include_sensitive_detail: true })) as Exported;
    expect(shown).not.toHaveProperty('redacted_rows');
    expect(read(h, (shown.file ?? '').split(/[\\/]/).pop() ?? '').join('\n')).toMatch(/REXALL/);

    const all = await harness({ redact_merchants: true });
    expect(await all.call('export_transactions', {})).toMatchObject({ rows: 6, redacted_rows: 6 });
    expect(read(all, readdirSync(exportsDir(all))[0] ?? '').join('\n')).not.toMatch(/GROCER|BISTRO|EMPLOYER/);
  });

  it('never overwrites: a second export the same day is a new file', async () => {
    const h = await harness();
    const a = (await h.call('export_transactions', {})) as Exported;
    const b = (await h.call('export_transactions', { direction: 'out' })) as Exported;
    expect(a.file).not.toBe(b.file);
    expect(b.file).toMatch(/transactions-\d{4}-\d\d-\d\d-2\.csv$/);
    expect(readdirSync(exportsDir(h))).toHaveLength(2);
    expect(b.rows).toBe(5);
  });

  it('filters as query_transactions does, and writes nothing for no match', async () => {
    const h = await harness();
    const r = (await h.call('export_transactions', { merchant_contains: 'rexall' })) as Exported;
    expect(r).toMatchObject({ file: null, rows: 0, rows_not_searched: { count: 1 } });
    expect(existsSync(exportsDir(h))).toBe(false);
    const empty = await createHarness();
    expect(await empty.call('export_transactions', {})).toMatchObject({ file: null, rows: 0, coverage_warning: { codes: ['no_coverage'] } });
  });

  it('is marked as writing a file, not read-only and not destructive', async () => {
    const h = await createHarness();
    const tool = (await h.client.listTools()).tools.find((t) => t.name === 'export_transactions');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });

  it('plain amounts are exact from cents', () => {
    expect([plainCents(-123450), plainCents(5), plainCents(-7), plainCents(0), plainCents(100000000)]).toEqual(['-1234.50', '0.05', '-0.07', '0.00', '1000000.00']);
  });
});
