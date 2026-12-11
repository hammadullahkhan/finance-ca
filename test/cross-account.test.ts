/**
 * One account downloaded in two formats must not be stored twice under two
 * account ids (a TD CSV has no account number; its OFX has the last 4 digits).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

const F = join(import.meta.dirname, 'fixtures');
const OFX = readFileSync(join(F, 'ofx', 'typical-chequing.ofx'), 'latin1');
// The OFX fixture's November rows as a TD CSV (its payroll amount differs: 4 of 5 rows match).
const CSV =
  '11/01/2026,PAYROLL SAMPLE EMPLOYER,,2150.00,3150.00\n11/03/2026,FAKE GROCER #12 TORONTO ON,87.45,,3062.55\n' +
  '11/03/2026,SAMPLE COFFEE CO,4.50,,3058.05\n11/10/2026,TD VISA PAYMENT,640.25,,2417.80\n11/30/2026,MONTHLY ACCOUNT FEE,16.95,,2400.85\n';

const count = (h: Harness): unknown => h.ctx.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get();

describe('the same account in two formats', () => {
  it('is refused, nothing written, naming the other account', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.csv', CSV), bank: 'TD', format: 'chequing_csv' });
    const r = (await h.call('ingest_statement', { path: h.putStatement('td.ofx', OFX) })) as Record<string, unknown>;
    expect(r).toMatchObject({ status: 'matches_other_account', account_id: 'td-chequing-0000', other_account_id: 'td-chequing', compared_rows: 5, matching_rows: 4 });
    expect(count(h)).toBe(5);
    expect(h.ctx.db.prepare(`SELECT COUNT(*) FROM accounts WHERE account_id = 'td-chequing-0000'`).pluck().get()).toBe(0);
  });

  it('matches dates a few days apart (transaction vs posting date), in either order', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.ofx', OFX) });
    const shifted = CSV.replace('11/03/2026', '11/01/2026').replace('11/10/2026', '11/12/2026');
    const r = (await h.call('ingest_statement', { path: h.putStatement('td.csv', shifted), bank: 'TD', format: 'chequing_csv' })) as Record<string, unknown>;
    expect(r).toMatchObject({ status: 'matches_other_account', other_account_id: 'td-chequing-0000' });
  });

  it('is stored when the caller confirms it is a different account', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.csv', CSV), bank: 'TD', format: 'chequing_csv' });
    const r = (await h.call('ingest_statement', { path: h.putStatement('td.ofx', OFX), allow_matching_account: true })) as Record<string, unknown>;
    expect(r['status']).toBe('ok');
    expect(count(h)).toBe(10);
  });
});

describe('different accounts are not mistaken for one', () => {
  it('own-account transfers (opposite signs) and unrelated accounts ingest normally', async () => {
    const h = await createHarness();
    const statuses: unknown[] = [];
    for (const [name, dir, file, extra] of [
      ['chq.csv', 'td-chequing-csv', 'typical.csv', { bank: 'TD', format: 'chequing_csv' }],
      ['visa.csv', 'td-credit-card-csv', 'typical.csv', { bank: 'TD', format: 'credit_card_csv' }],
      ['rbc.csv', join('bank-csv', 'rbc'), 'chequing.csv', {}],
      ['bmo.csv', join('bank-csv', 'bmo'), 'mastercard.csv', {}],
      // Not tangerine/chequing.csv: it repeats three of the RBC fixture's rows (same amounts and dates),
      // so to this check it is the RBC account again, and it is rightly refused.
      ['other.ofx', 'ofx', 'typical-chequing.ofx', {}],
    ] as const) {
      const r = (await h.call('ingest_statement', { path: h.putStatement(name, readFileSync(join(F, dir, file))), ...extra })) as { status: string };
      statuses.push(r.status);
    }
    expect(statuses).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
  });

  it('a second TD chequing account over the same dates is told to use a new account_id, not replace', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('a.csv', CSV), bank: 'TD', format: 'chequing_csv' });
    const other = '11/02/2026,SAMPLE BOOKSTORE,12.00,,488.00\n11/20/2026,SAMPLE GYM,30.00,,458.00\n';
    const r = (await h.call('ingest_statement', { path: h.putStatement('b.csv', other), bank: 'TD', format: 'chequing_csv' })) as { status: string; message: string };
    expect(r.status).toBe('period_overlap');
    expect(r.message).toMatch(/account_id set to a new id/);
    const ok = (await h.call('ingest_statement', { path: h.putStatement('b.csv', other), bank: 'TD', format: 'chequing_csv', account_id: 'td-chequing-2' })) as { status: string };
    expect(ok.status).toBe('ok');
  });
});
