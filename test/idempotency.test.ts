/**
 * The write tools are announced with idempotentHint: true, so a client may
 * retry them. Calling each one a second time with the same arguments must
 * leave every table exactly as the first call left it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

/** Every user table's rows, minus wall-clock columns, for comparison. */
function snapshot(h: Harness): Record<string, unknown[]> {
  const tables = h.ctx.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[];
  const out: Record<string, unknown[]> = {};
  for (const { name } of tables) {
    const rows = h.ctx.db.prepare(`SELECT * FROM ${name}`).all() as Record<string, unknown>[];
    out[name] = rows
      .map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !k.endsWith('_at')))))
      .sort();
  }
  return out;
}

const typical = readFileSync(join(import.meta.dirname, 'fixtures', 'td-chequing-csv', 'typical.csv'));

const CALLS: [string, (h: Harness) => Record<string, unknown>][] = [
  ['ingest_statement', (h) => ({ path: h.putStatement('again.csv', typical), bank: 'TD', format: 'chequing_csv' })],
  ['set_category_rule', () => ({ match_type: 'merchant_contains', pattern: 'Fake Grocer', category: 'Groceries' })],
  ['set_category_rule', () => ({ match_type: 'merchant_exact', pattern: 'Sample Gym', category: 'Fitness Club', create_category: true, parent: 'Food' })],
  ['recategorize', () => ({ dry_run: false })],
  ['upsert_account_facts', () => ({ account_id: 'tfsa', create_account: { institution: 'TD', kind: 'tfsa', mask: '0002' }, facts: { cra_reported_room_cents: 700000 }, as_of_date: '2026-01-01' })],
  [
    'upsert_account_facts',
    () => ({ account_id: 'resp', create_account: { institution: 'TD', kind: 'resp', mask: '0003' }, beneficiaries: [{ label: 'Child A', birth_year: 2020, contributions_to_date_cents: 1000000 }], facts: {} }),
  ],
];

describe('write tools are idempotent (idempotentHint: true)', () => {
  it.each(CALLS.map(([name, args], i) => [`${name} #${i}`, name, args] as const))('%s: a repeat changes nothing', async (_label, name, args) => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.csv', typical), bank: 'TD', format: 'chequing_csv' });
    const a = args(h);
    const first = await h.client.callTool({ name, arguments: a });
    expect(first.isError, JSON.stringify(first.content)).not.toBe(true);
    const once = snapshot(h);
    const second = await h.client.callTool({ name, arguments: a });
    expect(second.isError, JSON.stringify(second.content)).not.toBe(true);
    expect(snapshot(h)).toEqual(once);
  });
});
