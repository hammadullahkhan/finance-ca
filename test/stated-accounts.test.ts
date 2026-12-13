/**
 * Accounts entered by hand: loans, stated balances, closing dates, and the
 * statement that arrives later for an account already described.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

interface NetWorth {
  total_cents: number;
  assets: { account_id: string; kind: string }[];
  liabilities: { account_id: string }[];
  excluded_accounts: { account_id: string; reason: string }[];
  accounts_not_on_file: { kind: string; description: string; possible_accounts?: string[] }[];
}
const worth = async (h: Harness, as_of?: string): Promise<NetWorth> => (await h.call('get_net_worth', as_of === undefined ? {} : { as_of })) as NetWorth;
const CSV = '11/02/2026,PAYROLL,,100.00,100.00\n11/03/2026,COFFEE SHOP,5.00,,95.00\n';
const put = (h: Harness, name: string, csv = CSV): Record<string, unknown> => ({ path: h.putStatement(`inbox/${name}`, csv), bank: 'TD', format: 'chequing_csv' });

describe('loans', () => {
  it('a loan is money owed: a positive balance is refused, a negative one lowers net worth', async () => {
    const h = await createHarness();
    const loan = { account_id: 'car', create_account: { institution: 'TD', kind: 'loan', mask: '4321' } };
    expect(await h.callError('upsert_account_facts', { ...loan, facts: { balance_cents: 1200000 } })).toMatch(/a loan balance is an amount owed and must be negative/);
    await h.call('upsert_account_facts', { ...loan, facts: { balance_cents: -1200000, rate_percent: 6.5, payment_cents: 40000, payment_frequency: 'monthly', term_end_date: '2029-06-01', lender: 'TD' } });
    const w = await worth(h);
    expect(w.total_cents).toBe(-1200000);
    expect(w.liabilities.map((l) => l.account_id)).toEqual(['car']);
  });

  it('stored rates and terms can be read back without a write call', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { account_id: 'car', create_account: { institution: 'TD', kind: 'loan' }, facts: { rate_percent: 6.5 }, as_of_date: '2026-12-01' });
    const r = (await h.call('list_accounts')) as { accounts: { facts: unknown[] }[] };
    expect(r.accounts[0]?.facts).toEqual([{ key: 'rate_percent', value: 6.5, as_of_date: '2026-12-01', staleness_days: 9 }]);
  });

  it('a payment naming a stored loan is no longer off file; one that names none lists the loans it may be, not one paid under its own number', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', put(h, 'a.csv', '11/02/2026,PAYROLL,,900.00,900.00\n11/03/2026,TD LOAN 123454321,50.00,,850.00\n11/04/2026,CAR LOAN PAYMENT,60.00,,790.00\n'));
    const loans = async (): Promise<unknown[]> => (await worth(h)).accounts_not_on_file.filter((m) => m.kind === 'loan').map((m) => [m.description, m.possible_accounts]);
    expect(await loans()).toHaveLength(2);
    await h.call('upsert_account_facts', { account_id: 'loan-a', create_account: { institution: 'TD', kind: 'loan', mask: '4321' }, facts: { balance_cents: -100 } });
    const after = await loans();
    expect(after).toHaveLength(1);
    expect(after[0]).toEqual([expect.stringMatching(/car loan/i), []]);
    await h.call('upsert_account_facts', { account_id: 'loan-b', create_account: { institution: 'Other', kind: 'loan' }, facts: { balance_cents: -100 } });
    expect((await loans())[0]).toEqual([expect.stringMatching(/car loan/i), ['loan-b']]);
  });
});

describe('card payments whose other side is missing', () => {
  it('name the stored card of the same bank when only its statement for that day is missing', async () => {
    const h = await createHarness();
    const pay = (d: string, bal: string): string => `${d},AB123 TFR-TO C/C,40.00,,${bal}\n`;
    await h.call('ingest_statement', put(h, 'chq.csv', pay('09/10/2026', '960.00') + pay('11/10/2026', '920.00') + '11/12/2026,CIBC CPD MSP,30.00,,890.00\n'));
    const list = async (): Promise<unknown[]> =>
      (await worth(h)).accounts_not_on_file.map((m) => [m.kind, m.description, m.possible_accounts]).sort();
    expect(await list()).toEqual([
      ['card_payment', 'Cibc Cpd Msp', []],
      ['card_payment', 'Tfr-to C/c', []],
    ]);
    await h.call('upsert_account_facts', { account_id: 'cibc-visa', create_account: { institution: 'CIBC', kind: 'credit_card' }, facts: { balance_cents: -5000 } });
    expect((await list())[0]).toEqual(['card_payment', 'Cibc Cpd Msp', ['cibc-visa']]);
    await h.call('ingest_statement', { path: h.putStatement('inbox/visa.csv', '11/02/2026,FAKE GROCER,50.00,,150.00\n11/20/2026,FAKE GROCER,10.00,,160.00\n'), bank: 'TD', format: 'credit_card_csv' });
    // Neither payment is on the card: November's statement is stored and does not show it, September's is not stored.
    expect((await list())[1]).toEqual(['card_payment', 'Tfr-to C/c', ['td-credit-card']]);
  });

  it('a payment the card received names the accounts it may have come from', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('inbox/visa.csv', '11/02/2026,FAKE MARLOW,50.00,,150.00\n11/20/2026,PAYMENT - THANK YOU,,70.00,80.00\n'), bank: 'TD', format: 'credit_card_csv' });
    await h.call('ingest_statement', put(h, 'chq.csv', '11/01/2026,FAKE MARLOW,1.00,,99.00\n11/30/2026,FAKE MARLOW,1.00,,98.00\n'));
    await h.call('upsert_account_facts', { account_id: 'heloc', create_account: { institution: 'TD', kind: 'line_of_credit', mask: '4321' }, facts: { balance_cents: 0 } });
    // The chequing statement covers that day without it, so only the line of credit is left.
    expect((await worth(h)).accounts_not_on_file.map((m) => [m.kind, m.possible_accounts])).toEqual([['card_payment', ['heloc']]]);
  });
});

describe('stated balances', () => {
  const tfsa = { account_id: 'tfsa', create_account: { institution: 'TD', kind: 'tfsa' } };
  const history = async (h: Harness): Promise<[string, number][]> =>
    ((await h.call('get_balance_history', { account_id: 'tfsa' })) as { balances: { date: string; balance_cents: number }[] }).balances.map((b) => [b.date, b.balance_cents]);

  it('null removes the balance from net worth and history, not only the fact', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { ...tfsa, facts: { balance_cents: 999 } });
    const r = (await h.call('upsert_account_facts', { account_id: 'tfsa', facts: { balance_cents: null } })) as { facts: unknown[] };
    expect(r.facts).toEqual([]);
    expect(await history(h)).toEqual([]);
    expect((await worth(h)).excluded_accounts[0]?.reason).toBe('no balance on or before as_of');
    // A retry is harmless.
    await h.call('upsert_account_facts', { account_id: 'tfsa', facts: { balance_cents: null } });
  });

  it('with several stated, as_of_date says which; the fact falls back to the latest left', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { ...tfsa, facts: { balance_cents: 100 }, as_of_date: '2026-10-31' });
    await h.call('upsert_account_facts', { account_id: 'tfsa', facts: { balance_cents: 300 }, as_of_date: '2026-11-30' });
    expect(await h.callError('upsert_account_facts', { account_id: 'tfsa', facts: { balance_cents: null } })).toBe(
      'balances were stated for several dates (2026-10-31, 2026-11-30); give as_of_date to say which one to remove',
    );
    expect(await h.callError('upsert_account_facts', { account_id: 'tfsa', facts: { balance_cents: null }, as_of_date: '2026-11-01' })).toMatch(/no balance was stated for 2026-11-01/);
    const r = (await h.call('upsert_account_facts', { account_id: 'tfsa', facts: { balance_cents: null }, as_of_date: '2026-11-30' })) as { facts: object[] };
    expect(r.facts).toMatchObject([{ key: 'balance_cents', value: 100, as_of_date: '2026-10-31' }]);
    expect(await history(h)).toEqual([['2026-10-31', 100]]);
  });

  it('stating an older balance adds to the history without replacing the current one', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { ...tfsa, facts: { balance_cents: 300 }, as_of_date: '2026-11-30' });
    const r = (await h.call('upsert_account_facts', { account_id: 'tfsa', facts: { balance_cents: 100 }, as_of_date: '2026-06-30' })) as { facts: object[] };
    expect(r.facts).toMatchObject([{ key: 'balance_cents', value: 300, as_of_date: '2026-11-30' }]);
    expect(await history(h)).toEqual([
      ['2026-06-30', 100],
      ['2026-11-30', 300],
    ]);
  });
});

describe('opening and closing dates', () => {
  it('a closed account leaves net worth from that date, by name, and its later months are not missing', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', put(h, 'a.csv'));
    const gaps = async (): Promise<string[]> =>
      ((await h.call('get_coverage_gaps', { from: '2026-09-01', to: '2026-12-10' })) as { gaps: { missing_months: string[] }[] }).gaps[0]?.missing_months ?? [];
    expect(await gaps()).toEqual(['2026-09', '2026-10', '2026-12']);
    await h.call('upsert_account_facts', { account_id: 'td-chequing', facts: { opened_date: '2026-10-15', closed_date: '2026-11-20' } });
    expect(await gaps()).toEqual(['2026-10']);
    expect((await worth(h, '2026-11-19')).total_cents).toBe(9500);
    const w = await worth(h);
    expect([w.total_cents, w.excluded_accounts[0]?.reason]).toEqual([0, 'closed on 2026-11-20']);
    // null undoes it on the account itself, not only the fact.
    await h.call('upsert_account_facts', { account_id: 'td-chequing', facts: { opened_date: null, closed_date: null } });
    expect((await worth(h)).total_cents).toBe(9500);
    expect(await gaps()).toEqual(['2026-09', '2026-10', '2026-12']);
  });

  it('refuses a closing date that cannot be right, and stores nothing', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', put(h, 'a.csv'));
    const set = (facts: object): Promise<string> => h.callError('upsert_account_facts', { account_id: 'td-chequing', facts });
    expect(await set({ closed_date: '2026-12-11' })).toBe('closed_date 2026-12-11 is after today (2026-12-10)');
    expect(await set({ closed_date: '2026-11-02' })).toBe("closed_date 2026-11-02 is before the account's last stored transaction (2026-11-03)");
    expect(await set({ opened_date: '2026-12-02', closed_date: '2026-12-01' })).toBe('closed_date 2026-12-01 is before opened_date 2026-12-02');
    expect(h.ctx.db.prepare(`SELECT opened_date, closed_date FROM accounts`).get()).toEqual({ opened_date: null, closed_date: null });
  });

  it('a later file with transactions after the closing date says so', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', put(h, 'a.csv'));
    await h.call('upsert_account_facts', { account_id: 'td-chequing', facts: { closed_date: '2026-11-20' } });
    const r = (await h.call('ingest_statement', put(h, 'b.csv', '12/01/2026,SHOP,5.00,,90.00\n12/02/2026,SHOP,5.00,,85.00\n'))) as { warnings: { code: string }[] };
    expect(r.warnings.map((w) => w.code)).toContain('rows_after_closed_date');
  });

  it('a paid-off mortgage leaves the home in net worth', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { account_id: 'm', create_account: { institution: 'TD', kind: 'mortgage' }, facts: { balance_cents: -5000, property_assessed_value_cents: 80000 }, as_of_date: '2026-11-30' });
    expect((await worth(h)).total_cents).toBe(75000);
    await h.call('upsert_account_facts', { account_id: 'm', facts: { closed_date: '2026-12-05' } });
    const w = await worth(h);
    expect([w.total_cents, w.assets.map((a) => a.kind)]).toEqual([80000, ['property']]);
  });
});

describe('a statement for an account already entered by hand', () => {
  const enter = (h: Harness, account_id: string, kind: string, mask?: string): Promise<unknown> =>
    h.call('upsert_account_facts', { account_id, create_account: { institution: 'TD', kind, ...(mask ? { mask } : {}) }, facts: { balance_cents: 9500 } });
  const ids = async (h: Harness): Promise<string[]> => ((await h.call('list_accounts')) as { accounts: { account_id: string }[] }).accounts.map((a) => a.account_id);

  it('asks when the file does not say whose it is, and writes nothing', async () => {
    const h = await createHarness();
    await enter(h, 'my-savings', 'savings', '4455');
    const file = put(h, 'a.csv');
    const r = await h.call('ingest_statement', file);
    expect(r).toMatchObject({ status: 'account_unclear', candidate_accounts: [{ account_id: 'my-savings', kind: 'savings', mask: '4455' }], new_account_id: 'td-chequing' });
    expect(h.ctx.db.prepare(`SELECT COUNT(*) FROM ingest_batches`).pluck().get()).toBe(0);
    // The bank's savings and chequing exports look the same, so a savings account takes the file.
    expect(await h.call('ingest_statement', { ...file, account_id: 'my-savings' })).toMatchObject({ status: 'ok', account_id: 'my-savings' });
    expect(await ids(h)).toEqual(['my-savings']);
    expect((await worth(h)).total_cents).toBe(9500);
  });

  it('a file refused by the account it would go to names the one entered by hand', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', put(h, 'main.csv'));
    await enter(h, 'my-savings', 'savings', '4455');
    expect(await h.call('ingest_statement', put(h, 'sav.csv', '11/01/2026,DEPOSIT,,1.00,1.00\n11/30/2026,INTEREST,,1.00,2.00\n'))).toMatchObject({
      status: 'period_overlap',
      candidate_accounts: [{ account_id: 'my-savings' }],
    });
  });

  it('a new id stores it apart', async () => {
    const h = await createHarness();
    await enter(h, 'my-savings', 'savings');
    expect(await h.call('ingest_statement', { ...put(h, 'a.csv'), account_id: 'td-chequing' })).toMatchObject({ status: 'ok', account_id: 'td-chequing' });
  });

  it('other banks, other kinds and accounts that have statements are not candidates', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { account_id: 'rbc', create_account: { institution: 'RBC', kind: 'chequing' } });
    await enter(h, 'tfsa', 'tfsa');
    await h.call('ingest_statement', { ...put(h, 'old.csv', '10/02/2026,X,,1.00,1.00\n10/03/2026,Y,,1.00,2.00\n'), account_id: 'joint' });
    expect(await h.call('ingest_statement', put(h, 'a.csv'))).toMatchObject({ status: 'ok', account_id: 'td-chequing' });
  });

  const ofx = (acct: string): string =>
    `OFXHEADER:100\nDATA:OFXSGML\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>CAD<BANKACCTFROM><BANKID>004<ACCTID>${acct}<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST><DTSTART>20261101<DTEND>20261130` +
    `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261105<TRNAMT>-5.00<FITID>1<NAME>COFFEE SHOP</STMTTRN></BANKTRANLIST><LEDGERBAL><BALAMT>95.00<DTASOF>20261130</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  it('the same last 4 digits settle it without asking; a missing number is filled in', async () => {
    const h = await createHarness();
    const r0 = (await h.call('ingest_statement', { path: h.putStatement('x/probe.ofx', ofx('000111122')) })) as { account_id: string };
    const bank = (h.ctx.db.prepare(`SELECT institution FROM accounts WHERE account_id = ?`).get(r0.account_id) as { institution: string }).institution;
    const stated = (id: string, mask?: string): Promise<unknown> => h.call('upsert_account_facts', { account_id: id, create_account: { institution: bank, kind: 'chequing', ...(mask ? { mask } : {}) } });
    await stated('mine', '3344');
    expect(await h.call('ingest_statement', { path: h.putStatement('x/a.ofx', ofx('000113344').replace('-5.00', '-6.00')) })).toMatchObject({ status: 'ok', account_id: 'mine' });
    await stated('bare');
    expect(await h.call('ingest_statement', { path: h.putStatement('x/b.ofx', ofx('000115566').replace('-5.00', '-7.00')), account_id: 'bare' })).toMatchObject({ status: 'ok' });
    expect(h.ctx.db.prepare(`SELECT mask FROM accounts WHERE account_id = 'bare'`).pluck().get()).toBe('5566');
    await stated('other', '9999');
    const odd = (await h.call('ingest_statement', { path: h.putStatement('x/c.ofx', ofx('000117788').replace('-5.00', '-8.00')), account_id: 'other' })) as { warnings: { code: string }[] };
    expect(odd.warnings.map((w) => w.code)).toContain('account_number_differs');
  });
});
