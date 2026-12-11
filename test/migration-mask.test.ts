/**
 * Migration 6 masks full account numbers already stored in typed text, from
 * before rule 8 covered it: nicknames, string facts, beneficiary labels,
 * user rule patterns and stored statement paths.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase, schemaVersion } from '../src/store/db.js';
import { createHarness } from './helpers/harness.js';

describe('migration 6', () => {
  it('masks full numbers stored before rule 8 covered typed text', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'mcf-m6-')), 'finance.db');
    const h = await createHarness({}, { dbPath });
    await h.call('upsert_account_facts', { account_id: 'chq', create_account: { institution: 'TD', kind: 'chequing' }, nickname: 'x' });
    await h.call('upsert_account_facts', { account_id: 'home', create_account: { institution: 'TD', kind: 'mortgage' }, facts: { lender: 'x' } });
    await h.call('upsert_account_facts', { account_id: 'resp', create_account: { institution: 'Other', kind: 'resp' }, beneficiaries: [{ label: 'x', birth_year: 2018 }] });
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'x', category: 'Transfers' });
    await h.call('ingest_statement', { path: h.putStatement('a.csv', '11/03/2026,COFFEE,4.50,,995.50\n'), bank: 'TD', format: 'chequing_csv' });
    // As an older version stored them.
    const db = h.ctx.db;
    db.prepare(`UPDATE accounts SET nickname = 'Main 1234567890123' WHERE account_id = 'chq'`).run();
    db.prepare(`UPDATE account_facts SET fact_value = 'TD acct 9876543210987' WHERE fact_key = 'lender'`).run();
    db.prepare(`UPDATE resp_beneficiaries SET label = 'kid 4520 1234 1234 1234'`).run();
    db.prepare(`UPDATE category_rules SET pattern = 'TFR-TO 123456789012' WHERE is_user_defined = 1`).run();
    db.prepare(`UPDATE ingest_batches SET source_path = 'statements/TD_1234567890123.csv'`).run();
    db.prepare(`UPDATE schema_meta SET value = '5' WHERE key = 'schema_version'`).run();
    db.close();

    const after = openDatabase(dbPath);
    expect(schemaVersion(after)).toBe(6);
    expect([
      after.prepare(`SELECT nickname FROM accounts WHERE account_id = 'chq'`).pluck().get(),
      after.prepare(`SELECT fact_value FROM account_facts WHERE fact_key = 'lender'`).pluck().get(),
      after.prepare(`SELECT label FROM resp_beneficiaries`).pluck().get(),
      after.prepare(`SELECT pattern FROM category_rules WHERE is_user_defined = 1`).pluck().get(),
      after.prepare(`SELECT source_path FROM ingest_batches`).pluck().get(),
    ]).toEqual(['Main …0123', 'TD acct …0987', 'kid …1234', 'TFR-TO …9012', 'statements/TD_…0123.csv']);
    after.close();
  });
});
