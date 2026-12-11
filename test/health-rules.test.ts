/**
 * Health categories are sensitive: a charge they miss shows its merchant. These
 * check the default rules catch common English and Quebec French descriptions,
 * do not catch look-alikes, and that a database stored before a rule existed is
 * re-derived at startup (so an upgrade redacts old rows without recategorize).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { Categorizer } from '../src/categorize/engine.js';
import { refreshRecurring } from '../src/analysis/recurring.js';
import { recategorizeAll } from '../src/categorize/recategorize.js';
import { detectTransfers } from '../src/categorize/transfers.js';
import { createHarness } from './helpers/harness.js';

const CASES: [string, string][] = [
  ['UNIPRIX 123 MONTREAL QC', 'Pharmacy'],
  ['FAMILIPRIX LAVAL QC', 'Pharmacy'],
  ['PHARMACIE A. TREMBLAY QUEBEC QC', 'Pharmacy'],
  ['COSTCO PHARMACY #552', 'Pharmacy'],
  ['SMILE DENTAL CENTRE TORONTO ON', 'Dental'],
  ['CLINIQUE DENTAIRE ST-LAURENT', 'Dental'],
  ['DR LEE ORTHODONTICS', 'Dental'],
  ['CENTRE DE DENTUROLOGIE', 'Dental'],
  ['SPECSAVERS ANCASTER', 'Vision'],
  ['CLINIQUE D OPTOMÉTRIE', 'Vision'],
  ['OPTOMETRIST DR PATEL', 'Vision'],
  ['LUNETTERIE NEW LOOK', 'Vision'],
  ['CORE PHYSIOTHERAPY OTTAWA', 'Practitioners'],
  ['WELLNESS CHIROPRACTIC', 'Practitioners'],
  ['CLINIQUE MÉDICALE DU QUARTIER', 'Practitioners'],
  ['PSYCHOLOGUE M GAGNON', 'Practitioners'],
  ['MASSOTHÉRAPIE ZEN', 'Practitioners'],
  ['LIFELABS ONTARIO', 'Practitioners'],
  ['HÔPITAL GÉNÉRAL STATIONNEMENT', 'Practitioners'],
];

const NOT_HEALTH = ['BEST BUY TELEVISION', 'DENTONIA PARK GOLF', 'PHYSICAL GRAFFITEA', 'METRO 123 TORONTO', 'ACCIDENTAL CAFE', 'TRIDENT MARINE'];
const HEALTH = new Set(['Pharmacy', 'Dental', 'Vision', 'Practitioners']);

describe('health default rules', () => {
  it('catch English and French descriptions', async () => {
    const cat = Categorizer.load((await createHarness()).ctx.db);
    const got = CASES.map(([d]) => [d, cat.categorize(d).category]);
    expect(got).toEqual(CASES);
  });

  it('leave look-alikes alone', async () => {
    const cat = Categorizer.load((await createHarness()).ctx.db);
    expect(NOT_HEALTH.filter((d) => HEALTH.has(cat.categorize(d).category ?? ''))).toEqual([]);
  });

  it('a stored row is re-derived when a newer version adds a rule', async () => {
    const h0 = await createHarness();
    const dbPath = join(h0.home, 'data', 'finance.db');
    const h = await createHarness({}, { dbPath });
    const csv = '11/03/2026,SMILE DENTAL CENTRE TORONTO ON,180.00,,820.00\n11/04/2026,FAKE GROCER #12,20.00,,800.00\n';
    await h.call('ingest_statement', { path: h.putStatement('td.csv', csv), bank: 'TD', format: 'chequing_csv' });
    // An older version: no dental rule, so the row is stored uncategorized.
    h.ctx.db.prepare(`DELETE FROM category_rules WHERE rule_id = 'd_kw_dental'`).run();
    recategorizeAll(h.ctx.db, { dryRun: false });
    const cat = (): unknown => h.ctx.db.prepare(`SELECT category FROM transactions WHERE raw_description LIKE 'SMILE%'`).pluck().get();
    expect(cat()).toBeNull();
    h.ctx.db.close();

    const app = createApp(h.home, { dbPath, clock: () => '2026-12-11T00:00:00.000Z' });
    expect(app.db.prepare(`SELECT category FROM transactions WHERE raw_description LIKE 'SMILE%'`).pluck().get()).toBe('Dental');
    app.db.close();
  });

  it('the startup re-derivation leaves the same state as an applied recategorize', async () => {
    const h0 = await createHarness();
    const dbPath = join(h0.home, 'data', 'finance.db');
    const h = await createHarness({}, { dbPath });
    const F = join(import.meta.dirname, 'fixtures');
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', readFileSync(join(F, 'td-chequing-csv', 'typical.csv'))), bank: 'TD', format: 'chequing_csv' });
    // A monthly prescription on another account: a recurring charge whose stored category comes from its rows.
    const rx = ['07', '08', '09', '10', '11'].map((m, i) => `${m}/05/2026,REXALL #1234 TORONTO ON,42.50,,${(1000 - 42.5 * (i + 1)).toFixed(2)}`).join('\n');
    await h.call('ingest_statement', { path: h.putStatement('td-savings.csv', rx + '\n'), bank: 'TD', format: 'chequing_csv', account_id: 'td-other' });
    await h.call('ingest_statement', { path: h.putStatement('td-visa.csv', readFileSync(join(F, 'td-credit-card-csv', 'typical.csv'))), bank: 'TD', format: 'credit_card_csv' });
    // An older version without the card-payment and pharmacy keywords, fully applied.
    h.ctx.db.prepare(`DELETE FROM category_rules WHERE rule_id IN ('d_kw_card_payment', 'd_kw_pharmacy', 'd_alias_rexall')`).run();
    await h.call('recategorize', { dry_run: false });
    h.ctx.db.close();

    const state = (db: typeof h.ctx.db): unknown => [
      db.prepare('SELECT id, merchant, category, is_transfer, transfer_source, transfer_pair_id FROM transactions ORDER BY id').all(),
      db.prepare('SELECT * FROM recurring_charges ORDER BY 1').all(),
      db.prepare('SELECT * FROM recurring_members ORDER BY 1, 2').all(),
    ];
    const clock = (): string => '2026-12-11T00:00:00.000Z';
    const app = createApp(h.home, { dbPath, clock });
    const afterStart = state(app.db);
    recategorizeAll(app.db, { dryRun: false });
    detectTransfers(app.db);
    refreshRecurring(app.db, clock);
    expect(afterStart).toEqual(state(app.db));
    expect(app.db.prepare(`SELECT category FROM recurring_charges WHERE merchant = 'Rexall'`).pluck().get()).toBe('Pharmacy');
    app.db.close();
  });
});
