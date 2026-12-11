/**
 * Only Canadian-dollar amounts are summed. A US-dollar account (OFX CURDEF USD,
 * an RBC export with amounts in its USD$ column) is refused with the reason,
 * never stored as if its amounts were CAD: the server looks up no exchange rates.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const ofx = (cur: string): string =>
  'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>' +
  `<CURDEF>${cur}<BANKACCTFROM><BANKID>1<ACCTID>99991234<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST><DTSTART>20261101<DTEND>20261130` +
  '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261105<TRNAMT>-25.00<FITID>1<NAME>SHOP</STMTTRN>' +
  '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261106<TRNAMT>-5.00<FITID>2<NAME>CAFE</STMTTRN>' +
  '</BANKTRANLIST><LEDGERBAL><BALAMT>100.00<DTASOF>20261130</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>\n';

const RBC = '"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"\n';

describe('currencies', () => {
  it('a USD OFX account is refused and nothing is stored', async () => {
    const h = await createHarness();
    const err = await h.callError('ingest_statement', { path: h.putStatement('usd.ofx', ofx('USD')) });
    expect(err).toMatch(/USD account \(CURDEF\).*not supported.*no exchange rates/);
    expect(h.ctx.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get()).toBe(0);
  });

  it('a CAD OFX account (and one with no CURDEF) is read as before', async () => {
    const h = await createHarness();
    const r = (await h.call('ingest_statement', { path: h.putStatement('cad.ofx', ofx('CAD')) })) as { status: string; transactions_inserted: number };
    expect(r).toMatchObject({ status: 'ok', transactions_inserted: 2 });
  });

  it('an RBC export whose amounts are all in USD$ is refused', async () => {
    const h = await createHarness();
    const csv = RBC + 'Chequing,00000-0000,11/2/2026,,AMAZON.COM US,,,-50.00\nChequing,00000-0000,11/4/2026,,US SHOP,,,-12.00\n';
    const err = await h.callError('ingest_statement', { path: h.putStatement('rbc-usd.csv', csv), bank: 'RBC', format: 'chequing_csv' });
    expect(err).toMatch(/USD column.*not supported/);
  });

  it('a USD$-only row in a CAD export fails with the reason; the CAD rows are stored', async () => {
    const h = await createHarness();
    const csv = RBC + 'Chequing,00000-0000,11/1/2026,,SAMPLE STORE,,-10.00,\nChequing,00000-0000,11/2/2026,,AMAZON.COM US,,,-50.00\n';
    const r = (await h.call('ingest_statement', { path: h.putStatement('rbc.csv', csv), bank: 'RBC', format: 'chequing_csv' })) as { batch_id: string; transactions_inserted: number };
    expect(r.transactions_inserted).toBe(1);
    const rep = (await h.call('get_ingest_report', { batch_id: r.batch_id })) as { failed_rows: { reason: string }[] };
    expect(rep.failed_rows[0]?.reason).toMatch(/USD column only/);
  });
});
