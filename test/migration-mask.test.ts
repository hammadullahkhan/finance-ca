/**
 * Migration 6 masks full account numbers already stored in typed text, from
 * before rule 8 covered it: nicknames, string facts, beneficiary labels,
 * user rule patterns and stored statement paths.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { userRuleId } from '../src/categorize/engine.js';
import { LATEST_SCHEMA_VERSION, openDatabase, schemaVersion } from '../src/store/db.js';
import { createHarness } from './helpers/harness.js';

describe('migration 6', () => {
  it('masks full numbers stored before rule 8 covered typed text', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'mcf-m6-')), 'finance.db');
    const h = await createHarness({}, { dbPath });
    await h.call('upsert_account_facts', { account_id: 'chq', create_account: { institution: 'TD', kind: 'chequing' }, nickname: 'x' });
    await h.call('upsert_account_facts', { account_id: 'home', create_account: { institution: 'TD', kind: 'mortgage' }, facts: { lender: 'x' } });
    await h.call('upsert_account_facts', { account_id: 'resp', create_account: { institution: 'Other', kind: 'resp' }, beneficiaries: [{ label: 'x', birth_year: 2018 }] });
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'x', category: 'Transfers' });
    await h.call('ingest_statement', { path: h.putStatement('a.csv', '11/03/2026,COFFEE,4.50,,995.50\n'), bank: 'TD', format: 'chequing_csv', account_id: 'chq' });
    // As an older version stored them.
    const db = h.ctx.db;
    db.prepare(`UPDATE accounts SET nickname = 'Main 1234567890123' WHERE account_id = 'chq'`).run();
    db.prepare(`UPDATE account_facts SET fact_value = 'TD acct 9876543210987' WHERE fact_key = 'lender'`).run();
    db.prepare(`UPDATE resp_beneficiaries SET label = 'kid 4520 1234 1234 1234'`).run();
    const oldId = 'r_unmasked00';
    db.prepare(`UPDATE category_rules SET rule_id = ?, pattern = 'TFR-TO 123456789012' WHERE is_user_defined = 1`).run(oldId);
    db.prepare(`UPDATE transactions SET category_source = ?, transfer_source = ?`).run(`rule:${oldId}`, `rule:${oldId}`);
    // A twin: the same rule already stored with the masked pattern (added after the fix).
    const twinPattern = 'TFR-FROM …5555';
    db.prepare(`INSERT INTO category_rules (rule_id, match_type, pattern, category, priority, is_user_defined, created_at) VALUES (?, 'merchant_contains', ?, 'Transfers', 10, 1, '2026-12-10')`).run(userRuleId('merchant_contains', twinPattern, 'Transfers'), twinPattern);
    db.prepare(`INSERT INTO category_rules (rule_id, match_type, pattern, category, priority, is_user_defined, created_at) VALUES ('r_twin_old00', 'merchant_contains', 'TFR-FROM 99995555', 'Transfers', 10, 1, '2026-12-01')`).run();
    db.prepare(`UPDATE ingest_batches SET source_path = 'statements/TD_1234567890123.csv'`).run();
    db.exec('DROP TABLE income_slips; DROP TABLE shared_rows; DROP TABLE batch_pages; DROP TABLE documents; DROP TABLE document_files'); // migrations 7, 10, 13 and 14 add them
    db.prepare(`UPDATE schema_meta SET value = '5' WHERE key = 'schema_version'`).run();
    db.close();

    const after = openDatabase(dbPath);
    expect(schemaVersion(after)).toBe(LATEST_SCHEMA_VERSION);
    expect([
      after.prepare(`SELECT nickname FROM accounts WHERE account_id = 'chq'`).pluck().get(),
      after.prepare(`SELECT fact_value FROM account_facts WHERE fact_key = 'lender'`).pluck().get(),
      after.prepare(`SELECT label FROM resp_beneficiaries`).pluck().get(),
      after.prepare(`SELECT pattern FROM category_rules WHERE rule_id = ?`).pluck().get(userRuleId('merchant_contains', 'TFR-TO …9012', 'Transfers')),
      after.prepare(`SELECT source_path FROM ingest_batches`).pluck().get(),
    ]).toEqual(['Main …0123', 'TD acct …0987', 'kid …1234', 'TFR-TO …9012', 'statements/TD_…0123.csv']);
    // Transactions follow the rule to its new id; the twin rows became one rule.
    const newId = userRuleId('merchant_contains', 'TFR-TO …9012', 'Transfers');
    expect(after.prepare('SELECT DISTINCT category_source FROM transactions').pluck().all()).toEqual([`rule:${newId}`]);
    expect(after.prepare('SELECT DISTINCT transfer_source FROM transactions').pluck().all()).toEqual([`rule:${newId}`]);
    expect(after.prepare("SELECT COUNT(*) FROM category_rules WHERE pattern LIKE 'TFR-FROM%'").pluck().get()).toBe(1);
    after.close();
  });
});
