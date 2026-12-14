/**
 * Many OFX files do not say which bank they are from. Such a file was recorded under "Other" whatever the caller said,
 * and could open a second account beside the one the user had typed in, so its balance counted twice.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

interface Opts { type?: string; bankId?: string; org?: string; acct?: string; month?: string; balance?: string }
const ofx = (o: Opts = {}): string =>
  'OFXHEADER:100\nDATA:OFXSGML\n\n<OFX>' +
  (o.org === undefined ? '' : `<SIGNONMSGSRSV1><SONRS><FI><ORG>${o.org}<FID>0</FI></SONRS></SIGNONMSGSRSV1>`) +
  `<BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>CAD<BANKACCTFROM>${o.bankId === undefined ? '' : `<BANKID>${o.bankId}`}<ACCTID>${o.acct ?? '00009876'}<ACCTTYPE>${o.type ?? 'CREDITLINE'}</BANKACCTFROM>` +
  `<BANKTRANLIST><DTSTART>2026${o.month ?? '10'}01<DTEND>2026${o.month ?? '10'}28<STMTTRN><TRNTYPE>OTHER<DTPOSTED>2026${o.month ?? '10'}15<TRNAMT>-20.00<NAME>FAKE CHARGE ${o.month ?? '10'}</STMTTRN></BANKTRANLIST>` +
  `<LEDGERBAL><BALAMT>${o.balance ?? '-5000.00'}<DTASOF>2026${o.month ?? '10'}28</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>\n`;

let h: Harness;
let n = 0;
beforeEach(async () => {
  h = await createHarness();
});
const put = async (o: Opts, args: object = {}): Promise<{ status: string; account_id?: string; candidate_accounts?: { account_id: string }[]; warnings?: { code: string }[] }> =>
  (await h.call('ingest_statement', { path: h.putStatement(`inbox/f${String(n++)}.ofx`, ofx(o)), ...args })) as never;
const accounts = async (): Promise<{ account_id: string; institution: string; mask: string | null }[]> => ((await h.call('list_accounts')) as { accounts: { account_id: string; institution: string; mask: string | null }[] }).accounts;
const heloc = (): Promise<unknown> => h.call('upsert_account_facts', { account_id: 'heloc', create_account: { institution: 'TD', kind: 'line_of_credit' }, facts: { balance_cents: -500000 } });

describe('an OFX file that names no bank', () => {
  it('asks before opening a second account beside one typed in', async () => {
    await heloc();
    expect(await put({})).toMatchObject({ status: 'account_unclear', candidate_accounts: [{ account_id: 'heloc' }] });
    const r = await put({}, { account_id: 'heloc' });
    expect(r).toMatchObject({ status: 'ok', account_id: 'heloc' });
    expect(r.warnings?.map((w) => w.code)).not.toContain('institution_unknown');
  });

  it('next month goes to the same account without being told', async () => {
    await heloc();
    await put({}, { account_id: 'heloc' });
    expect(await put({ month: '11' })).toMatchObject({ status: 'ok', account_id: 'heloc' });
    expect(await accounts()).toMatchObject([{ account_id: 'heloc', institution: 'TD', mask: '9876' }]);
  });

  it('takes the bank the caller gives, and the next file without it follows', async () => {
    expect(await put({}, { bank: 'RBC' })).toMatchObject({ status: 'ok', account_id: 'rbc-line-of-credit-9876' });
    expect(await put({ month: '11' })).toMatchObject({ account_id: 'rbc-line-of-credit-9876' });
    expect(await accounts()).toHaveLength(1);
  });

  it('an account opened as Other takes the name once a file gives it', async () => {
    expect(await put({ type: 'CHECKING' })).toMatchObject({ account_id: 'other-chequing-9876', warnings: expect.arrayContaining([expect.objectContaining({ code: 'institution_unknown' })]) as unknown });
    expect(await put({ type: 'CHECKING', month: '11', org: 'RBC Royal Bank' })).toMatchObject({ account_id: 'other-chequing-9876' });
    expect(await accounts()).toMatchObject([{ institution: 'RBC' }]);
  });

  it('another account number is another account', async () => {
    await put({}, { bank: 'RBC' });
    expect(await put({ acct: '00001111' })).toMatchObject({ account_id: 'other-line-of-credit-1111' });
  });

  it.each([['004', 'TD'], ['000312345', 'RBC'], ['061412345', 'Tangerine'], ['021000021', 'Other'], ['999', 'Other']])('BANKID %s is %s', async (bankId, bank) => {
    await put({ bankId });
    expect(await accounts()).toMatchObject([{ institution: bank }]);
  });
});

it('an account with a name of its own gets every later file of it, from a named bank too', async () => {
  await h.call('upsert_account_facts', { account_id: 'joint', create_account: { institution: 'RBC', kind: 'chequing' } });
  await put({ type: 'CHECKING', org: 'RBC' }, { account_id: 'joint' });
  expect(await put({ type: 'CHECKING', org: 'RBC', month: '11' })).toMatchObject({ status: 'ok', account_id: 'joint' });
  expect(await accounts()).toHaveLength(1);
});

it('chequing and savings under one number are asked about once, then kept apart', async () => {
  await put({ type: 'CHECKING', org: 'RBC' });
  expect(await put({ type: 'SAVINGS', org: 'RBC' })).toMatchObject({ status: 'account_unclear', candidate_accounts: [{ account_id: 'rbc-chequing-9876' }], new_account_id: 'rbc-savings-9876' });
  await put({ type: 'SAVINGS', org: 'RBC' }, { account_id: 'rbc-savings-9876' });
  expect(await put({ type: 'SAVINGS', org: 'RBC', month: '11' })).toMatchObject({ status: 'ok', account_id: 'rbc-savings-9876' });
  expect(await put({ type: 'CHECKING', org: 'RBC', month: '11' })).toMatchObject({ status: 'ok', account_id: 'rbc-chequing-9876' });
});
