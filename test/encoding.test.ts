/**
 * CSV exports arrive as UTF-8, UTF-8 with a byte-order mark, Windows-1252
 * (Excel on Windows, French exports) or UTF-16 with a byte-order mark (Excel's
 * "Unicode" save). All three must give the same rows: same
 * description text, same category, same natural key (so re-downloading the same
 * period in another encoding is a duplicate, not new rows).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeText } from '../src/ingest/parsers/shared/decode.js';
import { createHarness } from './helpers/harness.js';

const TD = '11/03/2026,CLINIQUE MÉDICALE DU QUARTIER,85.00,,915.00\n11/04/2026,CAFÉ DÉPÔT MONTRÉAL QC,4.50,,910.50\n';
const RBC =
  '"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"\n' +
  'Chequing,00000-0000,11/3/2026,,CAFÉ DÉPÔT MONTRÉAL QC,,-4.50,\n';

const ENCODINGS: [string, (s: string) => Buffer][] = [
  ['utf-8', (s) => Buffer.from(s, 'utf8')],
  ['utf-8 with BOM', (s) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s, 'utf8')])],
  ['windows-1252', (s) => Buffer.from(s, 'latin1')], // latin1 = 1252 for these letters
  ['utf-16le with BOM', (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')])],
  ['utf-16be with BOM', (s) => Buffer.from([0xfe, 0xff, ...Buffer.from(s, 'utf16le').swap16()])],
];

async function rows(name: string, bytes: Buffer, bank: string): Promise<unknown[]> {
  const h = await createHarness();
  const r = (await h.call('ingest_statement', { path: h.putStatement(name, bytes), bank, format: 'chequing_csv' })) as { status: string };
  expect(r.status).toBe('ok');
  return h.ctx.db.prepare('SELECT raw_description, merchant, category, natural_key FROM transactions ORDER BY txn_date').all();
}

describe('CSV text encodings', () => {
  for (const [bank, text] of [['TD', TD], ['RBC', RBC]] as const) {
    it(`${bank}: UTF-8, UTF-8 with BOM and Windows-1252 give identical rows`, async () => {
      const got = await Promise.all(ENCODINGS.map(([, enc]) => rows(`${bank.toLowerCase()}.csv`, enc(text), bank)));
      expect(JSON.stringify(got[0])).toContain('CAFÉ DÉPÔT');
      expect(got[1]).toEqual(got[0]);
      expect(got[2]).toEqual(got[0]);
      expect(got[3]).toEqual(got[0]);
      expect(got[4]).toEqual(got[0]);
    });
  }

  it('the French clinic in Windows-1252 is a health charge, so its merchant is withheld', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.csv', Buffer.from(TD, 'latin1')), bank: 'TD', format: 'chequing_csv' });
    const out = JSON.stringify(await h.call('query_transactions', { from: '2026-11-01', to: '2026-11-30' }));
    expect(out).not.toMatch(/CLINIQUE/);
    expect(out).toMatch(/"redacted":true/);
  });

  it('a prefix cut inside a UTF-8 character is still read as UTF-8', () => {
    const bytes = Buffer.from('DATE,CAFÉ', 'utf8');
    expect(decodeText(bytes.subarray(0, bytes.length - 1), { partial: true })).toBe('DATE,CAF');
    expect(decodeText(bytes)).toBe('DATE,CAFÉ');
  });
});

describe('OFX text is decoded by its bytes, not its header', () => {
  const base = readFileSync('test/fixtures/ofx/typical-chequing.ofx', 'latin1'); // header: ENCODING:USASCII, CHARSET:1252
  const names = async (bytes: Buffer): Promise<unknown> => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('x.ofx', bytes) });
    return h.ctx.db.prepare("SELECT raw_description FROM transactions WHERE raw_description LIKE 'CLINIQUE%' OR raw_description LIKE 'TIM%'").pluck().all();
  };

  it('UTF-8 bytes under a USASCII/1252 header keep their accents, and the health rule matches', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('x.ofx', Buffer.from(base.replace('FAKE GROCER #12', 'CLINIQUE MÉDICALE'), 'utf8')) });
    expect(h.ctx.db.prepare("SELECT raw_description FROM transactions WHERE raw_description LIKE 'CLINIQUE%'").pluck().get()).toMatch(/^CLINIQUE MÉDICALE/);
    expect(JSON.stringify(await h.call('query_transactions', { from: '2026-11-01', to: '2026-11-30' }))).not.toMatch(/CLINIQUE/);
  });

  it('Windows-1252 bytes keep the curly apostrophe', async () => {
    expect(await names(Buffer.from(base.replace('FAKE GROCER #12', 'TIM\u0092S CAFÉ'), 'latin1'))).toEqual([expect.stringMatching(/^TIM’S CAFÉ/)]);
  });
});

describe('Windows-1252 bytes 0x80–0x9F', () => {
  it('decode to their 1252 characters on every Node version, not Latin-1 controls', () => {
    // 0x92 ’, 0x80 €, 0x96 –, 0x97 —, 0x93 “, 0x94 ”, 0xC9 É; 0x81 is undefined in 1252 and stays U+0081.
    expect(decodeText(Uint8Array.from([0x92, 0x80, 0x96, 0x97, 0x93, 0x94, 0xc9, 0x81]))).toBe('’€–—“”É\u0081');
  });
});
