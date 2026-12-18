/**
 * Privacy sweep (CLAUDE.md "Privacy rules", doc 06 §3.1): with default
 * arguments, no tool's output contains a health-category merchant. The data
 * is built so that recurring, bills, anomalies and category previews all have
 * a pharmacy row to show. A new tool or field that forgets redaction fails
 * here.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'csv-parse/sync';
import { csvErrorReason } from '../src/ingest/parsers/shared/csv-error.js';
import { createHarness } from './helpers/harness.js';

const SECRET = /REXALL/i;

function csv(): string {
  const lines: string[] = [];
  let bal = 500000;
  const add = (d: string, desc: string, cents: number): void => {
    bal += cents;
    const f = (c: number): string => (Math.abs(c) / 100).toFixed(2);
    lines.push(`${d},${desc},${cents < 0 ? f(cents) : ''},${cents > 0 ? f(cents) : ''},${f(bal)}`);
  };
  for (let m = 1; m <= 8; m++) {
    const mm = String(m).padStart(2, '0');
    add(`${mm}/01/2026`, 'PAYROLL SAMPLE EMPLOYER', 300000);
    add(`${mm}/05/2026`, 'REXALL #1234 TORONTO ON', -4250); // monthly prescription: recurring
    add(`${mm}/09/2026`, 'FAKE GROCER #12 TORONTO ON', -8000 - m);
  }
  add('08/05/2026', 'REXALL #1234 TORONTO ON', -4250); // same-day duplicate: anomaly
  add('08/20/2026', 'REXALL #9999 OTTAWA ON', -98000); // unusually large: anomaly
  // A pharmacy line that fails to parse: never categorized, so redaction must not rely on its category.
  lines.push('08/25/2026,REXALL #1234 TORONTO ON,4X.50,,123.45');
  return lines.join('\n') + '\n';
}

type H = Awaited<ReturnType<typeof createHarness>>;
const range = { from: '2026-01-01', to: '2026-08-31' };

/** Seeds the data, calls every tool, and returns "tool: context" for each output matching `secret`. */
async function sweep(h: H, secret: RegExp): Promise<string[]> {
    const r = (await h.call('ingest_statement', { path: h.putStatement('td.csv', csv()), bank: 'TD', format: 'chequing_csv' })) as { account_id: string; batch_id: string; transactions_failed: number };
    expect(r.transactions_failed).toBe(1); // the pharmacy line that fails to parse
    const acct = r.account_id;
    // Seed one more thing for the tools that read facts.
    await h.call('upsert_account_facts', {
      account_id: 'home',
      create_account: { institution: 'TD', kind: 'mortgage' },
      as_of_date: '2026-01-01',
      facts: { original_principal_cents: 50000000, term_start_date: '2026-01-01', amortization_months: 300, rate_percent: 5, rate_type: 'fixed', payment_frequency: 'monthly', term_end_date: '2030-12-31' },
    });
    await h.call('upsert_account_facts', { account_id: 'tfsa', create_account: { institution: 'TD', kind: 'tfsa', mask: '0002' }, facts: { cra_reported_room_cents: 100000 }, as_of_date: '2026-01-01' });

    // A user rule whose pattern is the pharmacy's name: list_categories with include_rules must not show it. And one to remove.
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'REXALL', category: 'Pharmacy', apply_to_existing: false });
    // A pharmacy receipt and bill stored as documents: the receipts and bills listings must hide the name too.
    await h.call('ingest_statement', { document: { kind: 'receipt', date: '2026-03-05', payee: 'REXALL #1234 TORONTO ON', amount_cents: 4250, category: 'Pharmacy' } });
    await h.call('ingest_statement', { document: { kind: 'bill', date: '2026-04-01', due_date: '2026-04-20', payee: 'REXALL #1234 TORONTO ON', amount_cents: 4250, category: 'Pharmacy' } });
    const removable = (await h.call('set_category_rule', { match_type: 'merchant_exact', pattern: 'NO SUCH SHOP', category: 'Groceries', apply_to_existing: false })) as { rule_id: string };

    const overrides: Record<string, Record<string, unknown>> = {
      ingest_statement: { path: 'inbox/td.csv' },
      get_ingest_report: { batch_id: r.batch_id },
      get_balance_history: { account_id: acct },
      find_anomalies: range,
      get_cash_flow: range,
      get_spending_summary: { ...range, group_by: 'merchant' },
      query_transactions: { ...range, limit: 1000 },
      get_coverage_gaps: range,
      list_categories: { include_rules: true },
      list_accounts: { include_statements: true },
      remove_stored_data: { batch_id: r.batch_id, dry_run: true },
      set_category_rule: { match_type: 'description_regex', pattern: '.', category: 'Pharmacy', apply_to_existing: false },
      recategorize: { dry_run: true },
      remove_category_rule: { rule_id: removable.rule_id, apply_to_existing: false },
      estimate_tax: { tax_year: 2026, employment_income_cents: 3600000 },
      list_potential_deductions: { tax_year: 2026, include_receipts: true },
      upsert_account_facts: { account_id: acct, facts: {} },
      record_income_slip: { tax_year: 2026, payer: 'Acme', kind: 't4', employment_income_cents: 3600000, income_tax_deducted_cents: 500000 },
      remove_income_slip: { tax_year: 2026, payer: 'Acme' },
      get_mortgage_summary: {},
      project_mortgage: {},
      get_bills: range,
      get_registered_room: { account_type: 'tfsa' },
    };
    const { tools } = await h.client.listTools();
    const leaks: string[] = [];
    for (const t of tools) {
      const res = await h.client.callTool({ name: t.name, arguments: overrides[t.name] ?? {} });
      const text = (res.content as { text: string }[]).map((c) => c.text).join('\n');
      // A tool that errors shows nothing, so it would pass without being swept.
      if (res.isError) leaks.push(`${t.name}: call failed, so it was not swept: ${text.slice(0, 120)}`);
      if (secret.test(text)) leaks.push(`${t.name}: ${text.slice(Math.max(0, text.search(secret) - 80), text.search(secret) + 40)}`);
    }
    // A tool that writes a file (export_transactions) answers with its path: the file is what to sweep.
    const exports = join(h.ctx.config.home, 'exports');
    const written = existsSync(exports) ? readdirSync(exports) : [];
    if (written.length === 0) leaks.push('export_transactions wrote no file, so its output was not swept');
    for (const f of written) if (secret.test(readFileSync(join(exports, f), 'utf8'))) leaks.push(`exports/${f} holds a hidden merchant`);
    return leaks;
}

describe('no tool reveals a sensitive merchant by default', () => {
  it('sweeps every tool', async () => {
    const h = await createHarness();
    expect(await sweep(h, SECRET)).toEqual([]);

    // The sweep is meaningful: the same data, asked for explicitly, does show the merchant.
    const detail = await h.client.callTool({ name: 'query_transactions', arguments: { ...range, include_sensitive_detail: true } });
    expect((detail.content as { text: string }[])[0]?.text).toMatch(SECRET);
    // ...and the pharmacy rows did reach the analysis tools, redacted.
    const recurring = (await h.call('get_recurring_charges', {})) as { recurring: { category: string | null; redacted: boolean }[] };
    expect(recurring.recurring).toContainEqual(expect.objectContaining({ category: 'Health', redacted: true }));
    const anomalies = (await h.call('find_anomalies', range)) as { anomalies: { reason: string; redacted: boolean }[] };
    expect(anomalies.anomalies.filter((x) => x.redacted).map((x) => x.reason).sort()).toEqual(['possible_duplicate_charge', 'recurring_amount_jump']);
    // ...and the pharmacy receipt and bill were listed, without the name.
    const bills = (await h.call('get_bills', range)) as { bills_on_file: { payee: string | null; category: string }[] };
    expect(bills.bills_on_file).toEqual([expect.objectContaining({ payee: null, category: 'Health' })]);
    const deductions = (await h.call('list_potential_deductions', { tax_year: 2026, include_receipts: true })) as { potential_deductions: { receipts?: { payee: string | null }[] }[] };
    expect(deductions.potential_deductions.flatMap((d) => d.receipts ?? [])).toEqual([expect.objectContaining({ payee: null })]);
    // ...and the failed pharmacy line is withheld by default but shown on request, with its line number either way.
    const batch = (h.ctx.db.prepare('SELECT batch_id FROM ingest_batches').get() as { batch_id: string }).batch_id;
    const quiet = (await h.call('get_ingest_report', { batch_id: batch })) as { failed_rows: { line: number; raw: string | null; redacted: boolean }[] };
    expect(quiet.failed_rows).toEqual([expect.objectContaining({ line: 27, raw: null, redacted: true })]);
    const shown = (await h.call('get_ingest_report', { batch_id: batch, include_sensitive_detail: true })) as { failed_rows: { raw: string }[] };
    expect(shown.failed_rows[0]?.raw).toMatch(SECRET);
  });

  it('with redact_merchants on, no merchant of any kind appears', async () => {
    const h = await createHarness({ redact_merchants: true });
    expect(await sweep(h, /REXALL|FAKE GROCER|SAMPLE EMPLOYER/i)).toEqual([]);
  });
});

describe('parser error text carries no field content', () => {
  it('csv-parse messages lose quoted text but keep the reason and line', () => {
    for (const text of ['a,b\nREXALL"X,1\n', 'a,b\n"REXALL"X,1\n']) {
      let reason = '';
      try {
        parse(text);
      } catch (e) {
        reason = csvErrorReason(e);
      }
      expect(reason).toMatch(/^file is not valid CSV: Invalid (Opening|Closing) Quote/);
      expect(reason).toMatch(/line 2/);
      expect(reason).not.toMatch(/REXALL|"X"/);
    }
  });

  it('a TD file with a broken quote says so without the merchant', async () => {
    const h = await createHarness();
    const out = await h
      .call('ingest_statement', { path: h.putStatement('td.csv', '11/01/2026,REXALL"1234,42.50,,100.00\n'), bank: 'TD', format: 'chequing_csv' })
      .then((r) => JSON.stringify(r))
      .catch((e: unknown) => String(e));
    expect(out).not.toMatch(SECRET);
    const reports = (h.ctx.db.prepare('SELECT failed_rows_json AS f FROM ingest_batches').all() as { f: string }[]).map((r) => r.f).join('');
    expect(reports).not.toMatch(SECRET);
  });
});
