/**
 * query_transactions keyset paging: next_cursor carries the sort key of the
 * last row, so walking pages returns every row once, in order, even when a
 * statement is ingested between pages.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

type Page = { transactions: { id: string; date: string; amount_cents: number }[]; total_matching: number; truncated: boolean; next_cursor: string | null };

function csv(month: string, n: number, startBalance: number): string {
  let bal = startBalance;
  const lines: string[] = [];
  for (let i = 1; i <= n; i++) {
    const amt = (i % 7) + 1; // several rows share a date and an amount
    bal -= amt * 100;
    lines.push(`${month}/${String(1 + (i % 9)).padStart(2, '0')}/2026,SHOP ${String(i)},${String(amt)}.00,,${(bal / 100).toFixed(2)}`);
  }
  return lines.join('\n') + '\n';
}

async function walk(h: Harness, order: 'date' | 'amount', limit: number, between?: () => Promise<void>): Promise<Page['transactions']> {
  const all: Page['transactions'] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const p = (await h.call('query_transactions', { order_by: order, limit, ...(cursor ? { cursor } : {}) })) as Page;
    all.push(...p.transactions);
    if (pages++ === 0 && between) await between();
    if (!p.next_cursor) {
      expect(p.truncated).toBe(false);
      break;
    }
    expect(p.truncated).toBe(true);
    cursor = p.next_cursor;
  }
  return all;
}

describe('query_transactions paging', () => {
  it.each(['date', 'amount'] as const)('order_by %s: every row once, in order', async (order) => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('oct.csv', csv('10', 45, 100000)), bank: 'TD', format: 'chequing_csv' });
    const rows = await walk(h, order, 10);
    expect(rows).toHaveLength(45);
    expect(new Set(rows.map((r) => r.id)).size).toBe(45);
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1];
      const cur = rows[i];
      if (!prev || !cur) throw new Error('unreachable');
      if (order === 'date') expect(prev.date >= cur.date).toBe(true);
      else {
        const [pa, ca] = [Math.abs(prev.amount_cents), Math.abs(cur.amount_cents)];
        expect(pa > ca || (pa === ca && prev.date >= cur.date)).toBe(true);
      }
    }
  });

  it('a statement ingested between pages neither repeats nor skips older rows', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('oct.csv', csv('10', 30, 100000)), bank: 'TD', format: 'chequing_csv' });
    const rows = await walk(h, 'date', 10, async () => {
      await h.call('ingest_statement', { path: h.putStatement('nov.csv', csv('11', 20, 50000)), bank: 'TD', format: 'chequing_csv' });
    });
    // Newer rows sort before the cursor, so the walk sees exactly the 30 October rows, none twice.
    expect(rows).toHaveLength(30);
    expect(new Set(rows.map((r) => r.id)).size).toBe(30);
  });

  it('refuses a cursor from the other order, and a made-up one', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('oct.csv', csv('10', 15, 100000)), bank: 'TD', format: 'chequing_csv' });
    const p = (await h.call('query_transactions', { limit: 5 })) as Page;
    expect(await h.callError('query_transactions', { order_by: 'amount', cursor: p.next_cursor })).toBe(
      'this cursor is for order_by date; call again with order_by: date, or without the cursor',
    );
    expect(await h.callError('query_transactions', { cursor: 'not-a-cursor' })).toMatch(/^cursor is not one this tool returned/);
  });
});
