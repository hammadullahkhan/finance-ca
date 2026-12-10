/**
 * Privacy sweep (CLAUDE.md "Privacy rules", doc 06 §3.1): with default
 * arguments, no tool's output contains a health-category merchant. The data
 * is built so that recurring, bills, anomalies and category previews all have
 * a pharmacy row to show. A new tool or field that forgets redaction fails
 * here.
 */
import { describe, expect, it } from 'vitest';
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
  return lines.join('\n') + '\n';
}

type H = Awaited<ReturnType<typeof createHarness>>;
const range = { from: '2026-01-01', to: '2026-08-31' };

/** Seeds the data, calls every tool, and returns "tool: context" for each output matching `secret`. */
async function sweep(h: H, secret: RegExp): Promise<string[]> {
    const r = (await h.call('ingest_statement', { path: h.putStatement('td.csv', csv()), bank: 'TD', format: 'chequing_csv' })) as { account_id: string };
    const acct = r.account_id;
    // Seed one more thing for the tools that read facts.
    await h.call('upsert_account_facts', { account_id: 'tfsa', create_account: { institution: 'TD', kind: 'tfsa', mask: '0002' }, facts: { cra_reported_room_cents: 100000 }, as_of_date: '2026-01-01' });

    const overrides: Record<string, Record<string, unknown>> = {
      ingest_statement: { path: 'statements/td.csv' },
      get_ingest_report: {},
      get_balance_history: { account_id: acct },
      find_anomalies: range,
      get_cash_flow: range,
      get_spending_summary: { ...range, group_by: 'merchant' },
      query_transactions: { ...range, limit: 1000 },
      get_coverage_gaps: range,
      set_category_rule: { match_type: 'description_regex', pattern: '.', category: 'Pharmacy', apply_to_existing: false },
      recategorize: { dry_run: true },
      estimate_tax: { tax_year: 2026, employment_income_cents: 3600000 },
      list_potential_deductions: { tax_year: 2026 },
      upsert_account_facts: { account_id: acct, facts: {} },
      get_mortgage_summary: {},
      project_mortgage: {},
      get_bills: range,
    };
    const { tools } = await h.client.listTools();
    const leaks: string[] = [];
    for (const t of tools) {
      const res = await h.client.callTool({ name: t.name, arguments: overrides[t.name] ?? {} });
      const text = (res.content as { text: string }[]).map((c) => c.text).join('\n');
      if (secret.test(text)) leaks.push(`${t.name}: ${text.slice(Math.max(0, text.search(secret) - 80), text.search(secret) + 40)}`);
    }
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
  });

  it('with redact_merchants on, no merchant of any kind appears', async () => {
    const h = await createHarness({ redact_merchants: true });
    expect(await sweep(h, /REXALL|FAKE GROCER|SAMPLE EMPLOYER/i)).toEqual([]);
  });
});
