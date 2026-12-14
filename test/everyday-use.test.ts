/**
 * Gaps found by using the server for a full session as its owner would:
 * a car loan known only by its payment, an update that never loaded, files in
 * the inbox nobody mentioned, and a rule needed for every pizza place.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { Categorizer } from '../src/categorize/engine.js';
import { annuityPayment, annuityPrincipal } from '../src/money.js';
import { OUTDATED_NOTICE, programStamp, watchProgram } from '../src/server/freshness.js';
import { createServer } from '../src/server/register.js';
import { createHarness, type Harness } from './helpers/harness.js';

interface Summary {
  kind: string;
  compounding: string | null;
  current_balance_cents: number | null;
  scheduled_balance_today_cents: number | null;
  balance_source: string | null;
  payoff_date: string | null;
  requires_user_input: string[];
  notes: string[];
}

describe('a car or personal loan', () => {
  const car = (h: Harness, facts: Record<string, unknown>): Promise<unknown> =>
    h.call('upsert_account_facts', { account_id: 'car', create_account: { institution: 'Other', kind: 'loan' }, facts });
  const summary = async (h: Harness): Promise<Summary> => (await h.call('get_mortgage_summary', { account_id: 'car' })) as Summary;
  // 30,000.00 over 60 months at 6%: the payment is annuityPayment's, checked against the closed formula in money.test.ts.
  const PRINCIPAL = 3_000_000;
  const payment = annuityPayment(PRINCIPAL, 0.005, 60);

  it('annuityPrincipal undoes annuityPayment, to the rounding of the payment', () => {
    for (const rate of [0, 0.0025, 0.005, 0.01]) {
      for (const n of [1, 12, 84]) expect(Math.abs(annuityPrincipal(annuityPayment(PRINCIPAL, rate, n), rate, n) - PRINCIPAL)).toBeLessThanOrEqual(n);
    }
    expect(() => annuityPrincipal(100, 0.01, 0)).toThrow(/periods/);
  });

  it('works out the balance from the payment, rate, length and start date alone', async () => {
    const h = await createHarness();
    await car(h, { payment_cents: payment, rate_percent: 6, payment_frequency: 'monthly', amortization_months: 60, term_start_date: '2026-05-01' });
    const s = await summary(h);
    expect(s).toMatchObject({ kind: 'loan', compounding: 'monthly', balance_source: 'computed_from_payment_rate_and_length', payoff_date: '2031-05-01', requires_user_input: [] });
    expect(s.notes.join(' ')).toMatch(/the lender states the balance/);
    expect(Math.abs((s.current_balance_cents ?? 0) + PRINCIPAL)).toBeLessThan(60);
    // Seven payments by 2026-12-10: the same balance as a loan whose principal was stated.
    const t = await createHarness();
    await car(t, { original_principal_cents: PRINCIPAL, rate_percent: 6, payment_cents: payment, payment_frequency: 'monthly', term_start_date: '2026-05-01' });
    const stated = await summary(t);
    expect(stated.balance_source).toBe('original_principal_at_term_start');
    const full = (await h.call('project_mortgage', { account_id: 'car', schedule: 'full' })) as { baseline: { payments: number; schedule: { payment_cents: number }[] } };
    expect([full.baseline.schedule.length, full.baseline.payments]).toEqual([60, 53]);
    // The last payment also takes the few cents of rounding.
    expect(Math.abs((full.baseline.schedule.at(-1)?.payment_cents ?? 0) - payment)).toBeLessThan(100);
    expect(Math.abs((stated.scheduled_balance_today_cents ?? 0) - (s.scheduled_balance_today_cents ?? 1e9))).toBeLessThan(60);
    // Closed form of the balance after 7 payments.
    const left = Math.round((payment * (1 - 1.005 ** -53)) / 0.005);
    expect(Math.abs((s.scheduled_balance_today_cents ?? 0) + left)).toBeLessThan(10);
  });

  it('takes the length from the first and last day', async () => {
    const h = await createHarness();
    await car(h, { payment_cents: payment, rate_percent: 6, payment_frequency: 'monthly', term_start_date: '2026-05-02', term_end_date: '2031-05-01' });
    expect(Math.abs(((await summary(h)).current_balance_cents ?? 0) + PRINCIPAL)).toBeLessThan(60);
  });

  it('a balance the lender stated wins, and what is missing is named', async () => {
    const h = await createHarness();
    await car(h, { payment_cents: payment, payment_frequency: 'monthly', amortization_months: 60, term_start_date: '2026-05-01' });
    const s = await summary(h);
    expect(s.scheduled_balance_today_cents).toBeNull();
    expect(s.requires_user_input).toContain('rate_percent');
    await car(h, { rate_percent: 6, balance_cents: -2_500_000 });
    expect(await summary(h)).toMatchObject({ current_balance_cents: -2_500_000, balance_source: 'user_stated', requires_user_input: [] });
  });

  it('project_mortgage runs it, without talk of a renewal', async () => {
    const h = await createHarness();
    await car(h, { payment_cents: payment, rate_percent: 6, payment_frequency: 'monthly', term_start_date: '2026-05-01', term_end_date: '2031-05-01' });
    const r = (await h.call('project_mortgage', { account_id: 'car', extra_monthly_cents: 10000, schedule: 'none' })) as { months_saved_vs_baseline: number; notes: string[] };
    expect(r.months_saved_vs_baseline).toBeGreaterThan(0);
    expect(r.notes.join(' ')).not.toMatch(/renewal/i);
  });

  it('is never taken for the mortgage: it has to be named', async () => {
    const h = await createHarness();
    await car(h, { balance_cents: -100 });
    expect(await h.callError('get_mortgage_summary')).toMatch(/no mortgage account.*Loans and lines of credit are reported when account_id names one: car/);
    await h.call('upsert_account_facts', { account_id: 'tfsa', create_account: { institution: 'TD', kind: 'tfsa' }, facts: { balance_cents: 100 } });
    expect(await h.callError('get_mortgage_summary', { account_id: 'tfsa' })).toMatch(/not a mortgage, loan or line of credit account/);
  });
});

describe('an update the running server has not loaded', () => {
  it('notices a changed program, not one being replaced', () => {
    const stamps: (string | null)[] = ['1|a', '1|a', null, '1|b'];
    const outdated = watchProgram(() => stamps.shift() ?? null);
    expect([outdated(), outdated(), outdated()]).toEqual([false, false, true]);
    expect(programStamp()).toMatch(/^\d+\.\d+\.\d+.*\|\d/);
  });

  it('says so beside every answer, and leaves the answer itself alone', async () => {
    const h = await createHarness();
    const connect = async (outdated: boolean): Promise<Client> => {
      const server = createServer(h.ctx, undefined, () => outdated);
      const client = new Client({ name: 'test', version: '0' });
      const [c, s] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(s), client.connect(c)]);
      return client;
    };
    const texts = async (c: Client, args: Record<string, unknown> = {}): Promise<string[]> =>
      ((await c.callTool({ name: 'list_pending_statements', arguments: args })).content as { text: string }[]).map((x) => x.text);
    const [old, current] = [await connect(true), await connect(false)];
    const answer = await texts(old);
    expect(answer).toEqual([...(await texts(current)), OUTDATED_NOTICE]);
    expect(() => JSON.parse(answer[0] ?? '') as unknown).not.toThrow();
  });
});

describe('files in the inbox that are not statements', () => {
  it('are named, up to a limit, so a screenshot put there is not silently ignored', async () => {
    const h = await createHarness();
    for (let i = 10; i < 35; i++) h.putStatement(`inbox/shot-${String(i)}.png`, 'x');
    const r = (await h.call('list_pending_statements')) as { other_files: string[]; other_files_count: number; pending: unknown[] };
    expect(r).toMatchObject({ pending: [], other_files_count: 25 });
    expect(r.other_files).toHaveLength(20);
    expect(r.other_files[0]).toBe('statements/inbox/shot-10.png');
  });
});

describe('shops whose name says what they sell', () => {
  const category = async (): Promise<(d: string) => string | null> => {
    const c = Categorizer.load((await createHarness()).ctx.db);
    return (d) => c.categorize(d).category;
  };

  it('are categorized without a rule each', async () => {
    const cat = await category();
    const expected: [string, string][] = [
      ['FAKETOWN PIZZA', 'Dining'],
      ['SQ *SAMPLE DONUTS CO', 'Dining'],
      ['SAMPLE NAAN AND KABOB', 'Dining'],
      ['FAKE FISH & CHIPS', 'Dining'],
      ['CRÊPERIE FICTIVE', 'Dining'],
      ['SAMPLE COFFEE CO', 'Coffee'],
      ['AIRPORT TIM HORTONS T9', 'Coffee'],
      ['FAKE STREET FOOD', 'Dining'],
      ['FAKE SUPERMARKET #3', 'Groceries'],
      ['ÉPICERIE FICTIVE', 'Groceries'],
      ['SAMPLE CAR WASH', 'Auto Maintenance'],
      ['FAKE-TOWN PARKING', 'Parking'],
      ['SAMPLE CONSERVATION AREA', 'Entertainment'],
    ];
    expect(expected.map(([d]) => [d, cat(d)])).toEqual(expected);
  });

  it('pay, deposits and transfers naming such a business are not purchases there', async () => {
    const cat = await category();
    for (const d of ['FAKETOWN PIZZA     PAY', 'SAMPLE RESTAURANT DEPOSIT', 'SEND E-TFR PIZZA', 'SAMPLE CAR WASH LOAN']) {
      expect([d, cat(d)]).not.toEqual([d, expect.stringMatching(/Dining|Auto/)]);
    }
  });

  it("knows TD's own wording for pay, fund purchases and fees", async () => {
    const cat = await category();
    expect(['SAMPLE EMPLOYER  PAY', 'SAMPLE MUTUAL FUNDS', 'O.D.P. FEE', 'OTHER BANK FEES', 'ATM WITHDRAWAL FEE', 'FX ATM W/D FEE'].map(cat)).toEqual(['Payroll', 'Investments', 'Bank Fees', 'Bank Fees', 'Bank Fees', 'Bank Fees']);
    expect(cat('ATM W/D 1234')).toBe('Cash Withdrawal');
    expect(cat('FAKE MARLOW APPLE PAY')).toBeNull();
  });

  it('only whole words count, and health words and known shops win', async () => {
    const cat = await category();
    expect(cat('PIZZAZZ HAIR')).toBeNull();
    expect(cat('FAKE HOSPITAL PARKING')).toBe('Practitioners');
    expect(cat('CANADIAN TIRE #12 CAR WASH')).not.toBe('Auto Maintenance');
  });

  it('a rule of the user wins', async () => {
    const h = await createHarness();
    h.putStatement('inbox/a.csv', '11/02/2026,FAKETOWN PIZZA,5.00,,95.00\n11/03/2026,FAKE MARLOW,5.00,,90.00\n');
    await h.call('ingest_statement', { path: 'statements/inbox/a.csv', bank: 'TD', format: 'chequing_csv' });
    const r = (await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'Faketown', category: 'Gifts' })) as { preview: { from_category: string; to_category: string }[] };
    expect(r.preview).toMatchObject([{ from_category: 'Dining', to_category: 'Gifts' }]);
  });
});
