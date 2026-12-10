/**
 * Every tool, called with boundary and adversarial arguments built from its
 * own input schema, either answers or fails with a ToolError / validation
 * message. An unexpected exception (a bug) is logged by the server with
 * console.error, so the test fails if console.error is ever called.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

interface Prop {
  type?: string | string[];
  enum?: unknown[];
  items?: Prop;
  properties?: Record<string, Prop>;
  anyOf?: Prop[];
}

const DATES = ['2026-11-15', '1900-01-01', '9999-12-31', '2024-02-29'];
const NUMBERS = [0, 1, -1, 2147483648, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, 0.5];
const STRINGS = ['', 'x'.repeat(5000), '%', '_', "'; DROP TABLE transactions; --", '..\\..\\x', 'Groceries', 'NOT-A-THING'];

function samples(name: string, p: Prop): unknown[] {
  if (p.enum) return p.enum;
  if (p.anyOf) return p.anyOf.flatMap((x) => samples(name, x));
  const t = Array.isArray(p.type) ? p.type[0] : p.type;
  switch (t) {
    case 'string':
      return /date|from|to|as_of/.test(name) ? [...DATES, ...STRINGS.slice(0, 2)] : STRINGS;
    case 'integer':
    case 'number':
      return NUMBERS;
    case 'boolean':
      return [true, false];
    case 'array':
      return [[], p.items ? samples(name, p.items).slice(0, 3) : []];
    case 'object':
      return [{}];
    default:
      return [null];
  }
}

describe('tool inputs: boundary and adversarial values', () => {
  let h: Harness;
  const errors: unknown[][] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    errors.push(a);
  });

  beforeAll(async () => {
    h = await createHarness();
    const csv = readFileSync(join(import.meta.dirname, 'fixtures', 'td-chequing-csv', 'typical.csv'));
    await h.call('ingest_statement', { path: h.putStatement('td.csv', csv) });
    errors.length = 0; // ignore anything logged during setup
  });
  afterAll(() => spy.mockRestore());

  it('no tool throws an unexpected error', async () => {
    const { tools } = await h.client.listTools();
    const accounts = (await h.call('list_accounts')) as { accounts: { account_id: string }[] };
    const accountId = accounts.accounts[0]?.account_id;
    const failures: string[] = [];
    let calls = 0;
    for (const tool of tools) {
      const props = (tool.inputSchema.properties ?? {}) as Record<string, Prop>;
      const required = new Set((tool.inputSchema.required as string[] | undefined) ?? []);
      const base: Record<string, unknown> = {};
      for (const [k, p] of Object.entries(props)) {
        if (!required.has(k)) continue;
        base[k] = k === 'account_id' && accountId ? accountId : samples(k, p)[0];
      }
      const variants: Record<string, unknown>[] = [base];
      for (const [k, p] of Object.entries(props)) for (const v of samples(k, p)) variants.push({ ...base, [k]: v });
      if ('from' in props && 'to' in props) variants.push({ ...base, from: '2026-12-31', to: '2026-01-01' });
      for (const args of variants) {
        errors.length = 0;
        calls++;
        await h.client.callTool({ name: tool.name, arguments: args });
        if (errors.length > 0) failures.push(`${tool.name} ${JSON.stringify(args).slice(0, 200)} → ${String(errors[0]?.[1] ?? errors[0]?.[0])}`);
      }
    }
    expect(calls).toBeGreaterThan(200);
    expect(failures).toEqual([]);
  }, 120_000);

  it('facts and money inputs past the cap are refused, and the largest allowed values still work', async () => {
    const big = 10_000_000_000_000; // MAX_INPUT_CENTS ($100 billion)
    errors.length = 0;
    // Facts: magnitude cap, real dates only.
    await h.call('upsert_account_facts', { account_id: 'mtg', create_account: { institution: 'TD', kind: 'mortgage', mask: '0001' }, facts: {} });
    expect(await h.callError('upsert_account_facts', { account_id: 'mtg', facts: { balance_cents: Number.MAX_SAFE_INTEGER } })).toMatch(/at most/);
    expect(await h.callError('upsert_account_facts', { account_id: 'mtg', facts: { balance_cents: -Number.MAX_SAFE_INTEGER } })).toMatch(/at most/);
    expect(await h.callError('upsert_account_facts', { account_id: 'mtg', facts: { term_end_date: '2026-02-30' } })).toMatch(/real date/);
    // Tool inputs: one past the cap is a validation error.
    expect(await h.callError('estimate_tax', { tax_year: 2026, employment_income_cents: big + 1 })).toMatch(/too big/i);
    // At the cap, every input at once: still exact integer arithmetic.
    for (const k of ['balance_cents', 'property_assessed_value_cents']) {
      await h.call('upsert_account_facts', { account_id: 'mtg', facts: { [k]: k === 'balance_cents' ? -big : big } });
    }
    await h.call('get_net_worth', {});
    await h.call('estimate_tax', {
      tax_year: 2026,
      employment_income_cents: big,
      other_income_cents: big,
      rrsp_deduction_cents: 0,
      additional_credit_amounts_cents: big,
    });
    expect(errors).toEqual([]);
  });
});
