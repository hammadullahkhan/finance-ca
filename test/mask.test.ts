import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { maskLongNumbers } from '../src/ingest/mask.js';
import { createHarness } from './helpers/harness.js';

describe('maskLongNumbers (CLAUDE.md rule 8)', () => {
  it.each([
    ['CARD 4500 1234 5678 9012 PURCHASE', 'CARD …9012 PURCHASE'],
    ['TFR-TO 01234-5678901', 'TFR-TO …8901'],
    ['<ACCTID>123456789012', '<ACCTID>…9012'],
    ['11/02/2026,FAKE GROCER #12,87.45,,1234.56', '11/02/2026,FAKE GROCER #12,87.45,,1234.56'],
    ['2026-11-01 STORE #123456', '2026-11-01 STORE #123456'],
    ['', ''],
  ])('%j → %j', (input, out) => {
    expect(maskLongNumbers(input)).toBe(out);
  });
});

describe('no full account number reaches storage or tool output', () => {
  it('OFX transfer block in a failed row, and a card number in a TD description and failed row', async () => {
    const h = await createHarness();
    const ofx = readFileSync(join(import.meta.dirname, 'fixtures', 'ofx', 'typical-chequing.ofx'), 'utf8').replace(
      '<BANKTRANLIST>',
      '<BANKTRANLIST>\n<STMTTRN>\n<TRNTYPE>XFER\n<DTPOSTED>bad\n<TRNAMT>-100.00\n<FITID>X1\n<NAME>TRANSFER\n<BANKACCTTO>\n<BANKID>004\n<ACCTID>123456789012\n<ACCTTYPE>SAVINGS\n</BANKACCTTO>\n</STMTTRN>',
    );
    const a = (await h.call('ingest_statement', { path: h.putStatement('x.ofx', ofx) })) as { batch_id: string; transactions_failed: number };
    expect(a.transactions_failed).toBe(1);
    const td = '11/01/2026,PAYROLL,,100.00,100.00\n11/02/2026,CARD 4500 1234 5678 9012 PURCHASE,1.00,,99.00\n11/03/2026,CARD 4500 1234 5678 9012 PURCHASE,abc,,99.00\n';
    const b = (await h.call('ingest_statement', { path: h.putStatement('td.csv', td), bank: 'TD', format: 'chequing_csv' })) as { batch_id: string };

    const outputs = [
      await h.call('get_ingest_report', { batch_id: a.batch_id }),
      await h.call('get_ingest_report', { batch_id: b.batch_id }),
      await h.call('query_transactions', { include_sensitive_detail: true, limit: 1000 }),
    ];
    const db = ['ingest_batches', 'transactions'].map((t) => h.ctx.db.prepare(`SELECT * FROM ${t}`).all());
    const all = JSON.stringify([outputs, db]);
    expect(all).not.toMatch(/56789012|5678 ?9012/);
    expect(all).toMatch(/…9012/); // masked, not dropped
  });
});

describe('numbers written in groups (dashes, dots, several spaces)', () => {
  it.each([
    ['CARD 4500-1234-5678-9012', 'CARD …9012'],
    ['CARD 4500.1234.5678.9012', 'CARD …9012'],
    ['AMEX 3712-345678-90123', 'AMEX …0123'],
    ['ACCT 12345-6789012', 'ACCT …9012'],
    ['TRANSIT 00123-004-1234567', 'TRANSIT …4567'],
    ['4500  1234  5678  9012', '…9012'],
    // A SIN as printed on a T4 or notice of assessment: three groups of three.
    ['SIN 123-456-789', 'SIN …6789'],
  ])('masks %j → %j', (raw, masked) => {
    expect(maskLongNumbers(raw)).toBe(masked);
  });

  it.each(['ON 2026-11-03', 'X 2026.11.03', 'PHONE 416-555-1234', 'PERIOD 2026-11-03-2026-11-30', 'AMT 1,234,567.89', 'V1.2.3', '4500********9012'])(
    'leaves %j alone',
    (raw) => {
      expect(maskLongNumbers(raw)).toBe(raw);
    },
  );
});
