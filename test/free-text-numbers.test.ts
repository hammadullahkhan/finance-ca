/**
 * Rule 8 for text the model types: a full account or card number in a
 * nickname, a text fact, a beneficiary label or a rule pattern keeps only its
 * last 4 digits, as statement text does. A rule pattern masked that way still
 * matches the masked description. An account_id carrying one is refused.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

describe('full numbers in typed text', () => {
  it('masks a nickname, a text fact and a beneficiary label', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { account_id: 'chq', create_account: { institution: 'TD', kind: 'chequing' }, nickname: 'Main 1234567890123' });
    await h.call('upsert_account_facts', { account_id: 'home', create_account: { institution: 'TD', kind: 'mortgage' }, facts: { lender: 'TD acct 9876543210987' } });
    await h.call('upsert_account_facts', { account_id: 'resp', create_account: { institution: 'Other', kind: 'resp' }, beneficiaries: [{ label: 'kid 4520 1234 1234 1234', birth_year: 2018 }] });
    const stored = JSON.stringify([
      h.ctx.db.prepare('SELECT nickname FROM accounts').pluck().all(),
      h.ctx.db.prepare('SELECT fact_value FROM account_facts').pluck().all(),
      h.ctx.db.prepare('SELECT label FROM resp_beneficiaries').pluck().all(),
    ]);
    expect(stored).toBe(JSON.stringify([['Main …0123', null, null], ['TD acct …0987'], ['kid …1234']]));
  });

  it('masks a rule pattern, which then matches the masked statement row', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.csv', '11/03/2026,TFR-TO 123456789012,500.00,,500.00\n11/04/2026,COFFEE,4.50,,495.50\n'), bank: 'TD', format: 'chequing_csv' });
    const r = (await h.call('set_category_rule', { match_type: 'description_regex', pattern: 'TFR-TO 123456789012', category: 'Transfers' })) as { transactions_affected: number };
    expect(h.ctx.db.prepare('SELECT pattern FROM category_rules WHERE is_user_defined = 1').pluck().get()).toBe('TFR-TO …9012');
    expect(r.transactions_affected).toBe(1);
  });

  it('refuses an account_id holding a long number', async () => {
    const h = await createHarness();
    expect(await h.callError('upsert_account_facts', { account_id: 'chq-1234567890', create_account: { institution: 'TD', kind: 'chequing' } })).toMatch(
      /^account_id chq-1234567890 holds a long number/,
    );
    expect(await h.callError('ingest_statement', { path: h.putStatement('x.csv', '11/03/2026,X,1.00,,9.00\n'), bank: 'TD', format: 'chequing_csv', account_id: 'td-12345678901' })).toMatch(/holds a long number/);
    await h.call('upsert_account_facts', { account_id: 'td-chequing-4417', create_account: { institution: 'TD', kind: 'chequing' } });
  });

  it('stores a statement path with an account number in its name masked', async () => {
    const h = await createHarness();
    const r = (await h.call('ingest_statement', { path: h.putStatement('TD_Chequing_1234567890123.csv', '11/03/2026,COFFEE,4.50,,995.50\n'), bank: 'TD', format: 'chequing_csv' })) as { batch_id: string };
    expect(h.ctx.db.prepare('SELECT source_path FROM ingest_batches').pluck().get()).toBe('statements/TD_Chequing_…0123.csv');
    const report = JSON.stringify(await h.call('get_ingest_report', { batch_id: r.batch_id }));
    expect(report).not.toMatch(/1234567890123/);
  });

  it('refuses a new category name holding an account number, and stores nothing', async () => {
    const h = await createHarness();
    const err = await h.callError('set_category_rule', { match_type: 'merchant_contains', pattern: 'TFR-TO', category: 'Transfer to 1234567890123', create_category: true });
    expect(err).toMatch(/category name "Transfer to …0123" holds a long number/);
    expect(err).not.toMatch(/1234567890123/);
    expect(h.ctx.db.prepare("SELECT COUNT(*) FROM categories WHERE name LIKE 'Transfer to%'").pluck().get()).toBe(0);
    const ok = (await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'TFR-TO', category: 'Transfer to …0123', create_category: true })) as { rule_id: string };
    expect(ok.rule_id).toMatch(/^r_/);
  });
});
