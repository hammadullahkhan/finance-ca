/**
 * Random card histories downloaded the way people download them: files cut by
 * posting date, rows listed by purchase date, the same coffee bought on many
 * days, the balance sometimes paid to zero, cycles and longer ranges fetched
 * in any order, some removed again. After every step the stored rows must be
 * exactly those of the files stored: a file may be refused, never half-stored.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

interface Entry { purchased: string; posted: number; desc: string; cents: number; owedAfter: number }

interface Result { status: string; balance_reconciles?: boolean; overlapping_batches?: { batch_id: string; source_path: string }[] }

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DAYS = 150;
const CYCLE = 30;
const iso = (day: number): string => new Date(Date.UTC(2026, 0, 1 + day)).toISOString().slice(0, 10);

/** A ledger in posting order; a purchase posts up to three days late. */
function ledger(r: () => number): Entry[] {
  const raw: { day: number; posted: number; desc: string; cents: number }[] = [];
  for (let d = 0; d < DAYS; d++) {
    const n = Math.floor(r() * 4);
    for (let i = 0; i < n; i++) {
      const [desc, cents] = r() < 0.5 ? (['SAMPLE COFFEE CO', -210] as const) : ([`FAKE SHOP ${String(Math.floor(r() * 5))}`, -100 * (1 + Math.floor(r() * 80))] as const);
      raw.push({ day: d, posted: d + Math.floor(r() * 4), desc, cents });
    }
  }
  raw.sort((x, y) => x.posted - y.posted || x.day - y.day);
  const out: Entry[] = [];
  let owed = Math.floor(r() * 3) * 5000;
  let payDay = 18;
  for (const e of raw) {
    if (e.posted >= payDay) {
      // Paid in full, or in part.
      const pay = r() < 0.5 ? owed : Math.floor(owed / 2);
      if (pay > 0) {
        owed -= pay;
        out.push({ purchased: iso(e.posted), posted: e.posted, desc: 'PAYMENT - THANK YOU', cents: pay, owedAfter: owed });
      }
      payDay += CYCLE;
    }
    owed -= e.cents;
    out.push({ purchased: iso(e.day), posted: e.posted, desc: e.desc, cents: e.cents, owedAfter: owed });
  }
  return out;
}

const line = (e: Entry): string => {
  const f = (c: number): string => (c / 100).toFixed(2);
  const [y, m, d] = e.purchased.split('-');
  return `${String(m)}/${String(d)}/${String(y)},${e.desc},${e.cents < 0 ? f(-e.cents) : ''},${e.cents > 0 ? f(e.cents) : ''},${f(e.owedAfter)}`;
};
const key = (e: Entry): string => `${e.purchased}|${e.desc}|${String(e.cents)}`;

async function run(seed: number): Promise<{ refused: number; stored: number }> {
  const r = rng(seed);
  const all = ledger(r);
  const h: Harness = await createHarness();
  const files = new Map<string, Entry[]>();
  const log: string[] = [];
  let refused = 0;
  const cycles = Array.from({ length: DAYS / CYCLE }, (_, i) => [i * CYCLE, (i + 1) * CYCLE] as [number, number]);
  const queue = cycles.map((c) => ({ c, k: r() })).sort((a, b) => a.k - b.k).map((x) => x.c);
  for (let i = 0; i < 3; i++) {
    const a = Math.floor(r() * 4);
    queue.splice(Math.floor(r() * queue.length), 0, [a * CYCLE, (a + 1 + Math.floor(r() * (5 - a))) * CYCLE]);
  }
  for (const [i, [from, to]] of queue.entries()) {
    const rows = all.filter((e) => e.posted >= from && e.posted < to);
    if (rows.length === 0) continue;
    const name = `visa-${String(i)}.csv`;
    // Listed newest first, as TD does: the balance column runs in posting order.
    const args = { path: h.putStatement(name, [...rows].reverse().map(line).join('\n') + '\n'), bank: 'TD', format: 'credit_card_csv' };
    let res = (await h.call('ingest_statement', args)) as Result;
    log.push(`${String(from)}-${String(to)} ${res.status}`);
    const over = res.overlapping_batches?.[0];
    if (res.status === 'period_overlap' && over && r() < 0.5) {
      refused++;
      res = (await h.call('ingest_statement', { ...args, replace_batch_id: over.batch_id })) as Result;
      log.push(`  replacing ${over.source_path}: ${res.status}`);
      if (res.status === 'ok') files.delete(over.source_path);
    }
    if (res.status === 'ok') {
      files.set(`statements/${name}`, rows);
      expect(res.balance_reconciles).toBe(true);
    } else if (res.status !== 'already_ingested') refused++;
    if (r() < 0.2) {
      const b = h.ctx.db.prepare(`SELECT batch_id, source_path FROM ingest_batches ORDER BY batch_id`).all() as { batch_id: string; source_path: string }[];
      const victim = b[Math.floor(r() * b.length)];
      if (victim) {
        await h.call('remove_stored_data', { batch_id: victim.batch_id, dry_run: false });
        files.delete(victim.source_path);
        log.push(`removed ${victim.source_path}`);
      }
    }
    const want = [...new Set([...files.values()].flat())].map(key).sort();
    const got = (h.ctx.db.prepare(`SELECT txn_date || '|' || raw_description || '|' || amount_cents FROM transactions`).pluck().all() as string[]).sort();
    const lost = want.filter((k, j) => want.indexOf(k) === j && want.filter((x) => x === k).length !== got.filter((x) => x === k).length);
    expect({ lost, n: got.length }, `seed ${String(seed)}:\n${log.join('\n')}`).toEqual({ lost: [], n: want.length });

    // Every file's closing balance is on file for its last date, as one of the files ending that date states it.
    const ends = [...files.values()].map((f) => ({ d: f.map((e) => e.purchased).sort().pop() ?? '', c: 0 - (f[f.length - 1]?.owedAfter ?? 0) }));
    const balances = h.ctx.db.prepare(`SELECT as_of_date AS d, balance_cents AS c FROM balances WHERE source = 'statement' ORDER BY as_of_date`).all() as { d: string; c: number }[];
    expect(balances.map((b) => b.d), `seed ${String(seed)}:\n${log.join('\n')}`).toEqual([...new Set(ends.map((e) => e.d))].sort());
    expect(balances.filter((b) => !ends.some((e) => e.d === b.d && e.c === b.c)), `seed ${String(seed)}:\n${log.join('\n')}`).toEqual([]);
  }
  return { refused, stored: files.size };
}

describe('random card histories', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('seed %i: the stored rows are those of the stored files', { timeout: 60_000 }, async (seed) => {
    await run(seed);
  });
});
