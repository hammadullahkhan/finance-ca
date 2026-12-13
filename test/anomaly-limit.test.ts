/** find_anomalies returns at most `limit` flags, newest first, and says when it cut the list. */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

describe('find_anomalies limit', () => {
  it('cuts to the newest flags and reports the total', async () => {
    const h = await createHarness();
    // Six possible duplicate charges: same merchant and amount on the same day, on six days (a different amount each
    // day: the same amount on that many days would be a habit).
    const lines: string[] = [];
    let bal = 10000;
    for (let d = 1; d <= 6; d++) {
      for (let k = 0; k < 2; k++) {
        bal -= 12 + d;
        lines.push(`11/${String(d).padStart(2, '0')}/2026,SAMPLE STORE,${(12 + d).toFixed(2)},,${bal.toFixed(2)}`);
      }
    }
    await h.call('ingest_statement', { path: h.putStatement('td.csv', lines.join('\n') + '\n'), bank: 'TD', format: 'chequing_csv' });
    const all = (await h.call('find_anomalies', { from: '2026-11-01', to: '2026-11-30', sensitivity: 'high' })) as { total_flagged: number; truncated: boolean; anomalies: { date: string }[] };
    expect(all.total_flagged).toBeGreaterThan(2);
    expect(all.truncated).toBe(false);
    const cut = (await h.call('find_anomalies', { from: '2026-11-01', to: '2026-11-30', sensitivity: 'high', limit: 2 })) as typeof all & { returned: number };
    expect(cut).toMatchObject({ total_flagged: all.total_flagged, returned: 2, truncated: true });
    expect(cut.anomalies.map((x) => x.date)).toEqual(all.anomalies.slice(0, 2).map((x) => x.date));
    const dates = all.anomalies.map((x) => x.date);
    expect(dates).toEqual([...dates].sort().reverse());
  });
});
