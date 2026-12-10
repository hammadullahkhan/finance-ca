import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ofx, ofxDate } from '../../src/ingest/parsers/ofx.js';
import type { ParserInput } from '../../src/ingest/types.js';
import type { IngestResult } from '../../src/ingest/pipeline.js';
import { createHarness } from '../helpers/harness.js';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'ofx');
const read = (name: string): Buffer => readFileSync(join(FIXTURES, name));
const load = (name: string, filename = name): ParserInput => ({ bytes: read(name), filename });

describe('ofx: OFX 1.x SGML chequing (typical)', () => {
  const r = ofx.parse(load('typical-chequing.ofx'));

  it('reads institution, kind and only the last 4 digits of the account', () => {
    expect(r.accountHint).toEqual({ institution: 'TD', kind: 'chequing', mask: '0000' });
    expect(JSON.stringify(r)).not.toMatch(/XXXXXX0000/);
  });

  it('keeps the OFX sign convention (money out negative) and the export range', () => {
    expect(r.rows.map((x) => [x.txnDate, x.amountCents, x.rawDescription])).toEqual([
      ['2026-11-01', 21500000, 'PAYROLL SAMPLE EMPLOYER'],
      ['2026-11-03', -8745, 'FAKE GROCER #12 TORONTO ON'],
      ['2026-11-03', -450, 'SAMPLE COFFEE CO'],
      ['2026-11-10', -64025, 'TD VISA PAYMENT'],
      ['2026-11-30', -1695, 'MONTHLY ACCOUNT FEE'],
    ]);
    expect(r.period).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(r.periodSource).toBe('derived_from_rows');
  });

  it('has a closing balance but no opening balance, so reconciliation is not possible', () => {
    expect(r.closingBalanceCents).toBe(432109);
    expect(r.openingBalanceCents).toBeNull();
    expect(r.reconciliation).toBe('not_possible');
    expect(r.failedRows).toEqual([]);
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/ofx/typical-chequing.json');
  });
});

describe('ofx: OFX 2.x XML credit card (edge)', () => {
  const r = ofx.parse(load('edge-credit-card-v2.qfx'));

  it('is a card account at the named bank; a balance owed is negative', () => {
    expect(r.accountHint).toEqual({ institution: 'RBC', kind: 'credit_card', mask: '0000' });
    expect(r.closingBalanceCents).toBe(-123456);
  });

  it('uses the transaction date with the posting date kept, decodes entities, tolerates "+" and a decimal comma, keeps UTF-8', () => {
    expect(r.rows.map((x) => [x.txnDate, x.postedDate ?? null, x.amountCents, x.rawDescription])).toEqual([
      ['2026-11-20', null, -1699, 'EXAMPLE STREAMING SVC'],
      ['2026-11-25', null, 50000, 'PAYMENT - THANK YOU'],
      ['2026-11-30', '2026-12-02', -2375, 'SAMPLE BISTRO & BAR'],
      ['2026-12-01', null, -1240, 'CAFÉ EXEMPLE'],
    ]);
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/ofx/edge-credit-card-v2.json');
  });
});

describe('ofx: malformed', () => {
  const r = ofx.parse(load('malformed.ofx'));

  it('keeps good rows, reports bad ones with their reason and line', () => {
    expect(r.rows.map((x) => x.rawDescription)).toEqual(['INTEREST']);
    expect(r.failedRows.map((f) => [f.line, f.reason])).toEqual([
      [20, 'missing or invalid DTPOSTED'],
      [25, 'missing or invalid DTPOSTED'],
      [31, 'invalid TRNAMT "ten dollars"'],
    ]);
    expect(r.accountHint).toEqual({ institution: 'Other', kind: 'savings' }); // "XX" has no 4 digits: no mask
    expect(r.closingBalanceCents).toBeNull();
    expect(r.warnings.map((w) => w.code)).toEqual(['institution_unknown', 'invalid_ledger_balance']);
    expect(r.period).toEqual({ from: '2026-11-30', to: '2026-11-30' });
  });

  it('refuses a file with several accounts, or none', () => {
    const one = read('typical-chequing.ofx').toString('latin1');
    const stmt = /<STMTRS>[\s\S]*<\/STMTRS>/.exec(one)?.[0] ?? '';
    const two = Buffer.from(one.replace(stmt, stmt + stmt), 'latin1');
    expect(() => ofx.parse({ bytes: two, filename: 'x.ofx' })).toThrow(/2 accounts/);
    expect(() => ofx.parse({ bytes: Buffer.from('OFXHEADER:100\n<OFX></OFX>'), filename: 'x.ofx' })).toThrow(/no bank or credit card statement/);
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/ofx/malformed.json');
  });
});

describe('ofx: detection and dates', () => {
  it('detects by header, not by extension alone', () => {
    expect(ofx.detect(load('typical-chequing.ofx', 'download.txt')).confidence).toBe(0.95);
    expect(ofx.detect({ bytes: Buffer.from('a,b,c\n'), filename: 'x.ofx' }).confidence).toBe(0);
  });

  it('reads OFX datetimes as dates without timezone shifting', () => {
    expect(ofxDate('20261231235959.000[-5:EST]')).toBe('2026-12-31');
    expect(ofxDate('20260230')).toBeNull();
    expect(ofxDate(undefined)).toBeNull();
  });
});

describe('ofx through ingest_statement', () => {
  it('ingests without a reconciliation flag, reports why, and dedups an overlapping download', async () => {
    const h = await createHarness();
    const first = (await h.call('ingest_statement', { path: h.putStatement('november.ofx', read('typical-chequing.ofx')) })) as Extract<IngestResult, { status: 'ok' }>;
    expect(first).toMatchObject({ account_id: 'td-chequing-0000', balance_reconciles: null, closing_balance_cents: 432109, transactions_inserted: 5 });
    expect(first.warnings.map((w) => w.code)).toContain('reconciliation_not_possible');
    const report = (await h.call('get_ingest_report', { batch_id: first.batch_id })) as { balance_reconciles: unknown };
    expect(report.balance_reconciles).toBeNull();
    const summary = (await h.call('get_spending_summary', { from: '2026-11-01', to: '2026-11-30', group_by: 'month' })) as { coverage_warning: unknown };
    expect(summary.coverage_warning).toBeNull();

    // The same download again with one more day: only the new row is stored.
    const more = read('typical-chequing.ofx')
      .toString('latin1')
      .replace('<DTEND>20261130', '<DTEND>20261201')
      .replace('</BANKTRANLIST>', '<STMTTRN>\n<TRNTYPE>POS\n<DTPOSTED>20261201\n<TRNAMT>-3.00\n<FITID>FIT-A6\n<NAME>SAMPLE COFFEE CO\n</STMTTRN>\n</BANKTRANLIST>');
    const second = (await h.call('ingest_statement', { path: h.putStatement('november-december.ofx', Buffer.from(more, 'latin1')) })) as Extract<IngestResult, { status: 'ok' }>;
    expect(second).toMatchObject({ transactions_inserted: 1, transactions_skipped_duplicate: 5 });
  });

  it('a bank named by the user does not rule out a generic OFX file', async () => {
    const h = await createHarness();
    const r = (await h.call('ingest_statement', { path: h.putStatement('acct.ofx', read('typical-chequing.ofx')), bank: 'RBC', format: 'ofx' })) as IngestResult;
    expect(r.status).toBe('ok');
  });

  it('a multi-account file is refused with the reason', async () => {
    const h = await createHarness();
    const one = read('typical-chequing.ofx').toString('latin1');
    const stmt = /<STMTRS>[\s\S]*<\/STMTRS>/.exec(one)?.[0] ?? '';
    const path = h.putStatement('two.ofx', Buffer.from(one.replace(stmt, stmt + stmt), 'latin1'));
    expect(await h.callError('ingest_statement', { path })).toMatch(/ofx could not read two\.ofx: .*2 accounts/);
  });
});
