/**
 * The same statements ingested in a different order give the same stored
 * result: transactions with their categories, transfer pairs and recurring
 * flags, recurring charges, balances and accounts. Download order must not
 * change what the model is told.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

const F = join(import.meta.dirname, 'fixtures');
// [file name, fixture path or inline content]. The last two hold a December transfer with a unique amount, so at
// least one pair must form whatever the order; the 640.25 card payments are deliberately ambiguous across banks.
const FILES: [string, string][] = [
  ['td-chequing.csv', 'td-chequing-csv/typical.csv'],
  ['td-visa.csv', 'td-credit-card-csv/typical.csv'],
  ['rbc-chequing.csv', 'bank-csv/rbc/chequing.csv'],
  ['rbc-visa.csv', 'bank-csv/rbc/visa.csv'],
  ['cibc-chequing.csv', 'bank-csv/cibc/chequing.csv'],
  ['cibc-visa.csv', 'bank-csv/cibc/visa.csv'],
  ['bmo-chequing.csv', 'bank-csv/bmo/chequing.csv'],
  ['bmo-mastercard.csv', 'bank-csv/bmo/mastercard.csv'],
  ['tangerine-chequing.csv', 'bank-csv/tangerine/chequing.csv'],
  ['other.ofx', 'ofx/typical-chequing.ofx'],
  ['cibc-chequing-dec.csv', 'inline:2026-12-05,ONLINE TRANSFER TO RBC,123.45,\n'],
  ['rbc-chequing-dec.csv', 'inline:"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"\nChequing,00000-0000,12/6/2026,,"TRANSFER IN","",123.45,\n'],
];
const content = (rel: string): Buffer => (rel.startsWith('inline:') ? Buffer.from(rel.slice('inline:'.length)) : readFileSync(join(F, rel)));

/** Every table that holds derived state, without wall-clock columns. */
function state(h: Harness): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const t of ['accounts', 'transactions', 'balances', 'recurring_charges', 'recurring_members', 'ingest_batches']) {
    out[t] = (h.ctx.db.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[])
      .map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !k.endsWith('_at') && k !== 'source_path'))))
      .sort();
  }
  return out;
}

async function ingestAll(order: number[]): Promise<Record<string, string[]>> {
  const h = await createHarness();
  for (const i of order) {
    const [name, rel] = FILES[i] ?? ['', ''];
    const r = (await h.call('ingest_statement', { path: h.putStatement(name, content(rel)) })) as { status: string };
    expect(r.status, name).toBe('ok');
  }
  return state(h);
}

describe('ingest order does not change the result', () => {
  it('forward, reverse and shuffled orders store the same thing', async () => {
    const forward = FILES.map((_, i) => i);
    const base = await ingestAll(forward);
    expect(base['transactions']?.filter((t) => t.includes('"transfer_source":"paired"'))).toHaveLength(2); // one pair: the 123.45 transfer
    expect(await ingestAll([...forward].reverse())).toEqual(base);
    expect(await ingestAll([3, 11, 7, 0, 9, 5, 1, 10, 8, 2, 6, 4])).toEqual(base);
    expect(await ingestAll([11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toEqual(base);
  });
});
