/**
 * Scale guard: a few years of history is tens of thousands of rows. Analysis
 * passes must stay near-linear. find_anomalies once compared every charge with
 * every other (about 14 s at 20,000 rows, 124 s at 60,000); now well under 1 s.
 * The 5 s limit leaves wide headroom for slow CI machines and still fails a
 * quadratic pass. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const ROWS = 20000;

function syntheticChequing(): string {
  const merchants = ['FAKE GROCER #12', 'SAMPLE COFFEE CO', 'ACME HARDWARE', 'TEST GAS STATION', 'MOCK TRANSIT'];
  const lines: string[] = [];
  let bal = 50_000_000; // not-a-figure: synthetic opening balance in cents
  for (let n = 0; n < ROWS; n++) {
    const day = Math.floor(n / 15);
    const d = new Date(Date.UTC(2022, 0, 1 + day));
    const date = `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()}`;
    const amt = 100 + ((n * 7919) % 15000);
    bal -= amt;
    // Every 50th row is a new merchant; every 70th repeats the previous charge (a duplicate candidate).
    const desc = n % 50 === 0 ? `NEW SHOP ${n}` : `${merchants[n % merchants.length] ?? ''} ${n % 13}`;
    lines.push(`${date},${desc},${(amt / 100).toFixed(2)},,${(bal / 100).toFixed(2)}`);
    if (n % 70 === 0) {
      bal -= amt;
      lines.push(`${date},${desc},${(amt / 100).toFixed(2)},,${(bal / 100).toFixed(2)}`);
    }
  }
  return lines.join('\n') + '\n';
}

describe('scale', () => {
  it(`find_anomalies over ${ROWS} rows stays fast`, { timeout: 120000 }, async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('big.csv', syntheticChequing()), bank: 'TD', format: 'chequing_csv' });
    const t = performance.now();
    const r = (await h.call('find_anomalies', { from: '2022-01-01', to: '2026-12-31', sensitivity: 'high', limit: 500 })) as { total_flagged: number; anomalies: { reason: string }[] };
    const ms = performance.now() - t;
    expect(r.anomalies.some((a) => a.reason === 'possible_duplicate_charge')).toBe(true);
    expect(r.anomalies.some((a) => a.reason === 'new_merchant_large_amount')).toBe(true);
    expect(ms).toBeLessThan(5000);
  });
});
