/**
 * MCP hosts keep the server's stderr on disk. Nothing written there may carry
 * a merchant, a description or an account number.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';
import { logError } from '../src/log.js';
import { createHarness } from './helpers/harness.js';

const logged = (): { lines: () => string } => {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  return { lines: () => spy.mock.calls.map((c) => c.map(String).join(' ')).join('\n') };
};

describe('stderr carries no financial data', () => {
  afterEach(() => vi.restoreAllMocks());

  it('logError drops the data an error object carries, in itself and its causes', () => {
    const out = logged();
    let csvErr: unknown;
    try {
      parse('a,b\nREXALL PHARMACY 4500123412341234,1,2,3\n');
    } catch (e) {
      csvErr = e;
    }
    expect((csvErr as { record?: string[] }).record?.[0]).toContain('REXALL'); // the library does attach the row
    logError('[ingest_statement]', new Error('file is not valid CSV', { cause: csvErr }));
    logError('[x]', new Error('card 4500 1234 5678 9012 failed'));
    const text = out.lines();
    expect(text).toContain('caused by Error: Invalid Record Length'); // the reason survives
    expect(text).toContain('…9012');
    expect(text).not.toMatch(/REXALL|4500123412341234|4500 1234 5678/);
  });

  it('normal operation over every tool writes nothing to stderr', async () => {
    const out = logged();
    const h = await createHarness();
    const fix = join(import.meta.dirname, 'fixtures');
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', readFileSync(join(fix, 'td-chequing-csv', 'typical.csv'))) });
    await h.call('ingest_statement', { path: h.putStatement('td-visa.csv', readFileSync(join(fix, 'td-credit-card-csv', 'typical.csv'))) });
    const range = { from: '2026-01-01', to: '2026-12-31' };
    for (const [tool, args] of [
      ['query_transactions', range],
      ['get_spending_summary', { ...range, group_by: 'merchant' }],
      ['get_recurring_charges', {}],
      ['find_anomalies', range],
      ['get_uncategorized', {}],
      ['get_bills', {}],
      ['get_net_worth', {}],
      ['list_pending_statements', {}],
    ] as const) {
      await h.call(tool, args);
    }
    expect(out.lines()).toBe('');
  });
});
