/**
 * PDFs whose text cannot be read: a scan (no text layer) and a
 * password-protected file. Each is refused with what it is and what to do,
 * whether or not bank and format were given, and nothing is stored. A file no
 * parser recognises lists the supported formats instead of pointing at a doc
 * the model cannot read.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';
import { makePdf } from './helpers/make-pdf.js';

/** A minimal valid PDF: one empty page, no text. */
function pdf(extraTrailer = ''): Buffer {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>'];
  let s = '%PDF-1.4\n';
  const offs: number[] = [];
  objs.forEach((o, i) => {
    offs.push(s.length);
    s += `${String(i + 1)} 0 obj\n${o}\nendobj\n`;
  });
  const x = s.length;
  s += `xref\n0 ${String(objs.length + 1)}\n0000000000 65535 f \n` + offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  s += `trailer\n<< /Size ${String(objs.length + 1)} /Root 1 0 R ${extraTrailer} >>\nstartxref\n${String(x)}\n%%EOF\n`;
  return Buffer.from(s, 'latin1');
}

// Standard security handler with O/U values the empty password does not open.
const ENCRYPTED = `/Encrypt << /Filter /Standard /V 1 /R 2 /O <${'ab'.repeat(32)}> /U <${'cd'.repeat(32)}> /P -4 >> /ID [<${'11'.repeat(16)}><${'11'.repeat(16)}>]`;

describe('unreadable PDFs', () => {
  it.each([
    ['without bank', {}],
    ['with bank and format', { bank: 'TD', format: 'credit_card_pdf' }],
  ])('a scan %s: no text layer, nothing stored', async (_label, extra) => {
    const h = await createHarness();
    const err = await h.callError('ingest_statement', { path: h.putStatement('scan.pdf', pdf()), ...extra });
    expect(err).toMatch(/^scan\.pdf has no text layer \(a scanned image\?\), and OCR is not supported; nothing was stored\./);
    expect(h.ctx.db.prepare('SELECT COUNT(*) FROM ingest_batches').pluck().get()).toBe(0);
  });

  it('a scan is stored once the assistant reads it (transcription); a PDF with text is refused as a page', async () => {
    const h = await createHarness();
    const t = {
      kind: 'savings',
      period: { from: '2026-09-01', to: '2026-09-30' },
      opening_balance_cents: 50000,
      closing_balance_cents: 50012,
      rows: [{ date: '2026-09-30', description: 'INTEREST', amount_cents: 12 }],
    };
    const scan = h.putStatement('inbox/scan.pdf', pdf());
    expect(await h.call('ingest_statement', { transcription: { ...t, pages: [scan] } })).toMatchObject({ status: 'ok', transactions_inserted: 1 });
    const text = h.putStatement('inbox/text.pdf', makePdf('@40 Statement period September 1 to September 30, 2026'));
    expect(await h.callError('ingest_statement', { transcription: { ...t, pages: [text] } })).toContain('carries text, so the server reads it itself');
  });

  it('a password-protected PDF: says so and what to do', async () => {
    const h = await createHarness();
    const err = await h.callError('ingest_statement', { path: h.putStatement('locked.pdf', pdf(ENCRYPTED)) });
    expect(err).toMatch(/^locked\.pdf is password-protected, so its text cannot be read; nothing was stored\. .*CSV or OFX export\.$/);
  });

  it('a file no parser recognises lists what is supported', async () => {
    const h = await createHarness();
    const r = (await h.call('ingest_statement', { path: h.putStatement('notes.csv', 'hello,world\nnothing,here\n') })) as { status: string; message: string };
    expect(r.status).toBe('needs_bank');
    expect(r.message).toMatch(/^No parser recognises this file\. Supported: .*TD chequing_csv.*RBC .*ofx/);
    expect(r.message).not.toMatch(/doc 04/);
  });
});

describe('an OFX investment statement', () => {
  it('is named as one, with where its balances go', async () => {
    const h = await createHarness();
    const ofx = 'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n\n<OFX><INVSTMTMSGSRSV1><INVSTMTTRNRS><INVSTMTRS><DTASOF>20261130<CURDEF>CAD<INVACCTFROM><BROKERID>x<ACCTID>0000</INVACCTFROM></INVSTMTRS></INVSTMTTRNRS></INVSTMTMSGSRSV1></OFX>\n';
    const err = await h.callError('ingest_statement', { path: h.putStatement('brokerage.ofx', ofx), bank: 'Other', format: 'ofx' });
    expect(err).toMatch(/investment account statement \(INVSTMTRS\); only bank and credit card statements are read\. .*upsert_account_facts/);
  });
});

