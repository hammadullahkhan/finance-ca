/**
 * The tool list is sent to the model in every chat, so its size is a cost the user pays each time, and what it leaves
 * out the model learns only from an error.
 */
import { expect, it } from 'vitest';
import { FACT_KEYS } from '../src/facts/keys.js';
import { createHarness } from './helpers/harness.js';

it('the tool list stays small', async () => {
  const { tools } = await (await createHarness()).client.listTools();
  // 42,000 for 29 tools; export_transactions, the 30th and last the count allows (doc 02), repeats query_transactions' filters.
  // ingest_statement's all_pending (years of statements in one call, a summary back) adds about 400, and get_coverage_gaps'
  // by_year and possible_continuations (years of statements at a glance, a replaced card) about 250 more. ingest_statement's
  // transcription (a photo or scan read by the model, the only way in for a statement on paper) about 1,500: its rows
  // need a schema, since a figure in the wrong field is refused only once the whole statement has been read.
  // T4s and notices of assessment read from their PDFs, receipts and bills (payer, person, document, source_file,
  // document_id) about 1,850: tax documents and receipts had no way in but typing every figure.
  // T4 boxes 20 and 44 stored on slips and taken off income in estimate_tax (rpp_cents, union_dues_cents,
  // other_deductions_cents) about 420: without them the estimate is too high for anyone with a pension plan or a union.
  expect(JSON.stringify(tools).length).toBeLessThan(49_300);
  expect(tools.filter((t) => (t.description?.length ?? 0) > 1_500).map((t) => t.name)).toEqual([]);
});

it('upsert_account_facts names every fact, the values it takes and the sign of a balance', async () => {
  const { tools } = await (await createHarness()).client.listTools();
  const text = tools.find((t) => t.name === 'upsert_account_facts')?.description ?? '';
  for (const [key, s] of Object.entries(FACT_KEYS)) {
    expect(text).toContain(key);
    if (s.values) expect(text).toContain(`${key} (${s.values.join('|')})`);
  }
  expect(text).toContain('balance_cents (money owed is negative)');
});
