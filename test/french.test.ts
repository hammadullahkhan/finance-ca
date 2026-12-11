/**
 * Quebec exports describe the same movements in French. A missed card payment
 * or transfer is counted as spending (on top of the card purchases it pays), so
 * the default keywords carry French forms; and a merchant printed with and
 * without accents is one merchant.
 */
import { describe, expect, it } from 'vitest';
import { Categorizer } from '../src/categorize/engine.js';
import { normalizeMerchant } from '../src/categorize/merchants.js';
import { createHarness } from './helpers/harness.js';

const CASES: [string, string][] = [
  ['PAIEMENT VISA TD', 'Credit Card Payment'],
  ['PAIEMENT - MERCI', 'Credit Card Payment'],
  ['PAIEMENT REÇU', 'Credit Card Payment'],
  ['VIREMENT ENTRE COMPTES', 'Transfers'],
  ['VIREMENT À 1234', 'Transfers'],
  ['TRANSFERT DU COMPTE 5678', 'Transfers'],
  ['DÉPÔT DIRECT EMPLOYEUR', 'Payroll'],
  ['PAIE ACME INC', 'Payroll'],
  ['FRAIS MENSUELS', 'Bank Fees'],
  ['FRAIS DE SERVICE', 'Bank Fees'],
  ['INTÉRÊTS', 'Interest'],
  ['INTERETS CREDITEURS', 'Interest'],
  ['RETRAIT GAB', 'Cash Withdrawal'],
  ['RETRAIT AU GUICHET', 'Cash Withdrawal'],
  ['ALLOCATION CANADIENNE POUR ENFANTS', 'Benefits'],
  ['CRÉDIT TPS', 'Benefits'],
  ['PRESTATION ASSURANCE-EMPLOI', 'Benefits'],
  ['PAIEMENT HYPOTHÉCAIRE', 'Mortgage/Rent'],
  ['TAXES MUNICIPALES', 'Property Tax'],
  ['TAXE FONCIÈRE', 'Property Tax'],
  ['COTISATION REER', 'Investments'],
  ['CELI DÉPÔT', 'Investments'],
];

// Must not be caught: an Interac e-transfer to another person is spending, not a move between own accounts.
const NOT: [string, string | null][] = [
  ['VIREMENT INTERAC ENVOYÉ', 'Transfers'],
  ['PAIEMENT FACTURE HYDRO-QUÉBEC', 'Credit Card Payment'],
  ['FRAIS DE LIVRAISON UBER', 'Bank Fees'],
];

describe('French bank wording', () => {
  it('is categorized like the English', async () => {
    const cat = Categorizer.load((await createHarness()).ctx.db);
    expect(CASES.map(([d]) => [d, cat.categorize(d).category])).toEqual(CASES);
  });

  it('does not catch look-alikes', async () => {
    const cat = Categorizer.load((await createHarness()).ctx.db);
    expect(NOT.filter(([d, wrong]) => cat.categorize(d).category === wrong)).toEqual([]);
  });

  it('a French Visa payment is not counted as spending', async () => {
    const h = await createHarness();
    const csv = '11/02/2026,IGA EXTRA #8 MONTRÉAL QC,60.00,,940.00\n11/10/2026,PAIEMENT VISA TD,300.00,,640.00\n';
    await h.call('ingest_statement', { path: h.putStatement('td.csv', csv), bank: 'TD', format: 'chequing_csv' });
    const s = (await h.call('get_spending_summary', { from: '2026-11-01', to: '2026-11-30', group_by: 'category' })) as { grand_total_cents: number };
    expect(s.grand_total_cents).toBe(-6000);
  });

  it('a merchant printed with and without accents is one merchant', () => {
    const pairs: [string, string][] = [
      ['CAFÉ DÉPÔT MONTRÉAL QC', 'CAFE DEPOT MONTREAL QC'],
      ['BOULANGERIE GÉNÉRALE #12 QUÉBEC QC', 'BOULANGERIE GENERALE #12 QUEBEC QC'],
      ['SQ *ÉPICERIE LA FOURMI', 'SQ *EPICERIE LA FOURMI'],
    ];
    for (const [a, b] of pairs) expect(normalizeMerchant(a)).toBe(normalizeMerchant(b));
    expect(normalizeMerchant('CAFÉ DÉPÔT MONTRÉAL QC')).toBe('Cafe Depot');
  });
});

describe('accented text in rules and filters', () => {
  it('a merchant rule or filter written with accents matches the folded merchant', async () => {
    const h = await createHarness();
    const csv = '11/02/2026,CAFÉ DÉPÔT MONTRÉAL QC,4.50,,995.50\n11/03/2026,CAFE DEPOT MONTREAL QC,4.75,,990.75\n';
    await h.call('ingest_statement', { path: h.putStatement('td.csv', csv), bank: 'TD', format: 'chequing_csv' });
    const r = (await h.call('set_category_rule', { match_type: 'merchant_exact', pattern: 'Café Dépôt', category: 'Dining' })) as { transactions_affected: number };
    expect(r.transactions_affected).toBe(2);
    const q = (await h.call('query_transactions', { from: '2026-11-01', to: '2026-11-30', merchant_contains: 'café' })) as { returned: number };
    expect(q.returned).toBe(2);
  });
});
