import { mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { showPath } from '../src/show-path.js';
import { ingestStatement, type IngestResult } from '../src/ingest/pipeline.js';
import { normalizeDescription } from '../src/ingest/natural-key.js';
import { MAX_STATEMENT_BYTES, type StatementParser } from '../src/ingest/types.js';
import { countTransactions } from '../src/store/repositories/transactions.js';
import { createHarness } from './helpers/harness.js';

const FIX = join(import.meta.dirname, 'fixtures', 'td-chequing-csv');
const typical = readFileSync(join(FIX, 'typical.csv'), 'utf8');
const typicalLines = typical.trimEnd().split('\n');
/** Lines [from, to) of typical.csv — a contiguous slice keeps the running balance valid. */
const slice = (from: number, to: number): string => typicalLines.slice(from, to).join('\n') + '\n';

type Ok = Extract<IngestResult, { status: 'ok' }>;

describe('ingest_statement', () => {
  it('ingests a TD chequing export end to end and reconciles', async () => {
    const h = await createHarness();
    const path = h.putStatement('inbox/td-chequing-2026-11.csv', typical);
    const r = (await h.call('ingest_statement', { path })) as Ok;
    expect(r).toMatchObject({
      status: 'ok',
      account_id: 'td-chequing',
      period: { from: '2026-11-01', to: '2026-11-30' },
      period_source: 'derived_from_rows',
      transactions_parsed: 15,
      transactions_inserted: 15,
      transactions_skipped_duplicate: 0,
      transactions_failed: 0,
      opening_balance_cents: 250000,
      closing_balance_cents: 546002,
      balance_reconciles: true,
      // Default rules categorize payroll ×2, the Visa payment, ATM, the fee and interest, and the shops whose name says what they sell.
      uncategorized_count: 3, // FAKE PHARMACY #3 is caught by the pharmacy keyword rule
      transfers_paired: 0, // no card account ingested yet
    });
    expect(r.warnings).toEqual([]);
  });

  it('re-ingesting the same file inserts zero rows (Phase 1 exit criterion)', async () => {
    const h = await createHarness();
    const path = h.putStatement('chequing-a.csv', typical);
    await h.call('ingest_statement', { path });
    const again = (await h.call('ingest_statement', { path })) as IngestResult;
    expect(again.status).toBe('already_ingested');
    // Same bytes under another name are the same file.
    const renamed = h.putStatement('chequing-copy-of-a.csv', typical);
    expect(((await h.call('ingest_statement', { path: renamed })) as IngestResult).status).toBe('already_ingested');
    expect(countTransactions(h.ctx.db)).toBe(15);
  });

  it('keeps two identical same-day charges', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('chequing-a.csv', typical) });
    const n = h.ctx.db
      .prepare(`SELECT COUNT(*) AS n FROM transactions WHERE txn_date = '2026-11-02' AND amount_cents = -450`)
      .get() as { n: number };
    expect(n.n).toBe(2);
  });

  describe('overlapping date-range exports (doc 02 "Period overlap")', () => {
    it('deduplicates matching overlap and inserts only the new dates (Phase 1 exit criterion)', async () => {
      const h = await createHarness();
      await h.call('ingest_statement', { path: h.putStatement('chequing-first.csv', slice(0, 10)) }); // Nov 1–19
      const r = (await h.call('ingest_statement', { path: h.putStatement('chequing-second.csv', slice(5, 15)) })) as Ok; // Nov 7–30
      expect(r.status).toBe('ok');
      expect(r.transactions_inserted).toBe(5);
      expect(r.transactions_skipped_duplicate).toBe(5);
      expect(r.balance_reconciles).toBe(true);
      expect(r.warnings.map((w) => w.code)).toContain('period_overlap_deduplicated');
      expect(countTransactions(h.ctx.db)).toBe(15);
    });

    it('compares each stored batch separately when an export spans two of them with a gap between', async () => {
      const h = await createHarness();
      await h.call('ingest_statement', { path: h.putStatement('chequing-a.csv', slice(0, 5)) }); // Nov 1–5
      await h.call('ingest_statement', { path: h.putStatement('chequing-b.csv', slice(10, 15)) }); // Nov 20–30
      const r = (await h.call('ingest_statement', { path: h.putStatement('chequing-c.csv', slice(3, 12)) })) as Ok; // Nov 3–22
      expect(r.status).toBe('ok');
      expect(r.transactions_inserted).toBe(5); // the gap, Nov 7–19
      expect(r.transactions_skipped_duplicate).toBe(4);
      expect(countTransactions(h.ctx.db)).toBe(15);

      // The same span with one row changed inside the SECOND batch's window is refused.
      const h2 = await createHarness();
      await h2.call('ingest_statement', { path: h2.putStatement('chequing-a.csv', slice(0, 5)) });
      await h2.call('ingest_statement', { path: h2.putStatement('chequing-b.csv', slice(10, 15)) });
      const changed = slice(3, 12).replace('FAKE GROCER #12 TORONTO ON,112.37', 'FAKE GROCER #99 TORONTO ON,112.37');
      const r2 = (await h2.call('ingest_statement', { path: h2.putStatement('chequing-c.csv', changed) })) as IngestResult;
      expect(r2.status).toBe('period_overlap');
      expect(countTransactions(h2.ctx.db)).toBe(10);
    });

    it('refuses an overlap that does not match row for row, and writes nothing', async () => {
      const h = await createHarness();
      await h.call('ingest_statement', { path: h.putStatement('chequing-first.csv', slice(0, 10)) });
      const altered = slice(5, 15).replace('EXAMPLE UTILITY BILL PAY', 'EXAMPLE UTILITY CORRECTED');
      const r = (await h.call('ingest_statement', { path: h.putStatement('chequing-second.csv', altered) })) as Extract<
        IngestResult,
        { status: 'period_overlap' }
      >;
      expect(r.status).toBe('period_overlap');
      expect(r.comparison).toEqual({ overlap: { from: '2026-11-07', to: '2026-11-19' }, rows_only_in_file: 1, rows_only_stored: 1 });
      expect(r.overlapping_batches).toHaveLength(1);
      expect(countTransactions(h.ctx.db)).toBe(10);
    });

    it('replace_batch_id swaps the stored batch for the new file in one step', async () => {
      const h = await createHarness();
      const first = (await h.call('ingest_statement', { path: h.putStatement('chequing-first.csv', slice(0, 10)) })) as Ok;
      const altered = slice(5, 15).replace('EXAMPLE UTILITY BILL PAY', 'EXAMPLE UTILITY CORRECTED');
      const path = h.putStatement('chequing-second.csv', altered);
      const r = (await h.call('ingest_statement', { path, replace_batch_id: first.batch_id })) as Ok;
      expect(r.status).toBe('ok');
      expect(r.replaced_batch_id).toBe(first.batch_id);
      expect(countTransactions(h.ctx.db)).toBe(10);
      expect(await h.callError('get_ingest_report', { batch_id: first.batch_id })).toMatch(/no batch/);
    });

    it('rejects a replace_batch_id that does not exist', async () => {
      const h = await createHarness();
      const path = h.putStatement('chequing-a.csv', typical);
      expect(await h.callError('ingest_statement', { path, replace_batch_id: 'b_nope' })).toMatch(/does not exist/);
    });
  });

  it('a statement with a printed period refuses ANY overlap without replace_batch_id', async () => {
    const h = await createHarness();
    const fake: StatementParser = {
      id: 'fake-statement',
      version: 1,
      institution: 'Other',
      format: 'chequing_pdf',
      detect: () => ({ confidence: 1, reason: 'test' }),
      parse: (input) => ({
        accountHint: { institution: 'Other', kind: 'chequing', mask: '0000' },
        period: input.filename.startsWith('nov') ? { from: '2026-11-01', to: '2026-11-30' } : { from: '2026-11-15', to: '2026-12-14' },
        periodSource: 'statement',
        openingBalanceCents: 0,
        closingBalanceCents: -100,
        rows: [{ txnDate: '2026-11-20', amountCents: -100, rawDescription: 'SAME ROW' }],
        failedRows: [],
        warnings: [],
      }),
    };
    const nov = h.putStatement('nov.pdf', 'a');
    const dec = h.putStatement('dec.pdf', 'b');
    expect((await ingestStatement(h.ctx, { path: nov }, undefined, [fake])).status).toBe('ok');
    // Even though the overlapping row is identical, a printed period must not be silently merged.
    expect((await ingestStatement(h.ctx, { path: dec }, undefined, [fake])).status).toBe('period_overlap');
    expect(countTransactions(h.ctx.db)).toBe(1);
  });

  it('a malformed file is stored but flagged, and the report lists every failed row', async () => {
    const h = await createHarness();
    const path = h.putStatement('chequing-bad.csv', readFileSync(join(FIX, 'malformed.csv')));
    // Too damaged to detect on its own shape…
    expect(((await h.call('ingest_statement', { path })) as IngestResult).status).toBe('needs_bank');
    // …but once the user names the bank and format, it is parsed and its bad lines reported.
    const r = (await h.call('ingest_statement', { path, bank: 'TD', format: 'chequing_csv' })) as Ok;
    expect(r.status).toBe('ok');
    expect(r.balance_reconciles).toBe(false);
    expect(r.transactions_failed).toBe(4);
    expect(r.warnings.map((w) => w.code)).toContain('balance_does_not_reconcile');
    const report = (await h.call('get_ingest_report', { batch_id: r.batch_id })) as { failed_rows: { line: number }[]; balance_reconciles: boolean };
    expect(report.balance_reconciles).toBe(false);
    expect(report.failed_rows.map((f) => f.line)).toEqual([2, 3, 5, 6]);
  });

  it('asks instead of guessing when chequing and card both fit', async () => {
    const h = await createHarness();
    const path = h.putStatement('export.csv', slice(0, 2)); // same shape for both; no filename hint, too few rows for the balance to tell
    const r = (await h.call('ingest_statement', { path })) as Extract<IngestResult, { status: 'needs_bank' }>;
    expect(r.status).toBe('needs_bank');
    expect(r.candidates.map((c) => c.format).sort()).toEqual(['chequing_csv', 'credit_card_csv']);
    expect(countTransactions(h.ctx.db)).toBe(0);
    const ok = (await h.call('ingest_statement', { path, bank: 'TD', format: 'chequing_csv' })) as IngestResult;
    expect(ok.status).toBe('ok');
  });

  it('an existing account_id settles the tie by the account kind', async () => {
    const h = await createHarness();
    const first = (await h.call('ingest_statement', { path: h.putStatement('chequing-a.csv', slice(0, 5)) })) as Ok;
    const r = (await h.call('ingest_statement', { path: h.putStatement('export.csv', slice(5, 15)), account_id: first.account_id })) as Ok;
    expect(r.status).toBe('ok');
    expect(r.account_id).toBe('td-chequing');
  });

  it('a card-named file of this shape is ingested as a credit card account', async () => {
    const h = await createHarness();
    const card = readFileSync(join(import.meta.dirname, 'fixtures', 'td-credit-card-csv', 'typical.csv'));
    const r = (await h.call('ingest_statement', { path: h.putStatement('td-visa-2026-11.csv', card) })) as Ok;
    expect(r).toMatchObject({ status: 'ok', account_id: 'td-credit-card', balance_reconciles: true, closing_balance_cents: -33682 });
  });

  it('refuses an account whose kind does not match the file', async () => {
    const h = await createHarness();
    h.ctx.db
      .prepare(`INSERT INTO accounts (account_id, institution, kind, created_at) VALUES ('my-card', 'TD', 'credit_card', 'x')`)
      .run();
    const path = h.putStatement('chequing-a.csv', typical);
    // Named format that cannot belong to the account: a clear error.
    expect(await h.callError('ingest_statement', { path, account_id: 'my-card', format: 'chequing_csv' })).toMatch(
      /credit_card account; a chequing_csv file cannot belong/,
    );
    // No format named: only card formats are considered, and a chequing-named file is not a confident match.
    const r = (await h.call('ingest_statement', { path, account_id: 'my-card' })) as IngestResult;
    expect(r.status).toBe('needs_bank');
    expect(countTransactions(h.ctx.db)).toBe(0);
  });

  describe('path safety (doc 06 §4)', () => {
    it.each(['config/settings.json', 'statements/../config/settings.json', '../outside.csv'])('rejects %s', async (p) => {
      const h = await createHarness();
      h.putStatement('chequing-a.csv', typical);
      expect(await h.callError('ingest_statement', { path: p })).toMatch(/outside the statements directory|not found/);
    });

    it('gives the same answer for a missing and an existing file outside, so existence cannot be probed', async () => {
      const h = await createHarness();
      h.putStatement('chequing-a.csv', typical);
      const real = await h.callError('ingest_statement', { path: 'config/settings.json' });
      const missing = await h.callError('ingest_statement', { path: 'config/no-such-file.json' });
      expect(real).toMatch(/outside the statements directory/);
      expect(missing).toMatch(/outside the statements directory/);
      expect(await h.callError('ingest_statement', { path: 'statements/no-such.csv' })).toMatch(/file not found/);
    });

    it('accepts a file whose name starts with two dots', async () => {
      const h = await createHarness();
      const path = h.putStatement('..chequing-2026-11.csv', typical);
      expect(((await h.call('ingest_statement', { path, bank: 'TD', format: 'chequing_csv' })) as IngestResult).status).toBe('ok');
    });

    it('a link inside statements/ pointing outside is neither listed nor ingested', async () => {
      const h = await createHarness();
      const home = h.ctx.config.home;
      const outsideDir = join(home, 'config');
      writeFileSync(join(outsideDir, 'secret.csv'), typical);
      mkdirSync(join(home, 'statements'), { recursive: true });
      // A directory junction needs no privilege on Windows; a file symlink may, so it is tried and skipped if refused.
      symlinkSync(outsideDir, join(home, 'statements', 'linked-dir'), 'junction');
      let fileLink = true;
      try {
        symlinkSync(join(outsideDir, 'secret.csv'), join(home, 'statements', 'linked.csv'), 'file');
      } catch {
        fileLink = false;
      }
      expect(await h.callError('ingest_statement', { path: 'statements/linked-dir/secret.csv' })).toMatch(/outside the statements directory/);
      if (fileLink) expect(await h.callError('ingest_statement', { path: 'statements/linked.csv' })).toMatch(/outside the statements directory/);
      const pending = (await h.call('list_pending_statements')) as { pending: { path: string }[] };
      expect(pending.pending.map((p) => p.path)).toEqual([]);
    });

    it('refuses a folder with a plain message', async () => {
      const h = await createHarness();
      h.putStatement('inbox/chequing-a.csv', typical);
      expect(await h.callError('ingest_statement', { path: 'statements/inbox' })).toMatch(/not a file: statements\/inbox/);
    });
  });
});

describe('list_pending_statements', () => {
  it('lists inbox files not yet ingested, by content', async () => {
    const h = await createHarness();
    const path = h.putStatement('inbox/td-chequing-2026-11.csv', typical);
    const before = (await h.call('list_pending_statements')) as { pending: { path: string; detected_bank: string; detection_confidence: number }[]; already_ingested_count: number };
    expect(before.pending).toEqual([
      expect.objectContaining({ path: 'statements/inbox/td-chequing-2026-11.csv', detected_bank: 'TD', detection_confidence: 0.95 }),
    ]);
    await h.call('ingest_statement', { path });
    const after = (await h.call('list_pending_statements')) as { pending: unknown[]; already_ingested_count: number };
    expect(after).toEqual({ inbox_folder: showPath(join(h.home, 'statements', 'inbox')), inbox_problem: null, pending: [], pending_total: 0, truncated: false, already_ingested_count: 1, other_files: [], other_files_count: 0, walk_stopped_early: false });
  });

  it('a file over the size cap is listed as too_large and refused by ingest, without being read', async () => {
    const h = await createHarness();
    const path = h.putStatement('inbox/huge.csv', '');
    truncateSync(join(h.home, path), MAX_STATEMENT_BYTES + 1); // extends with zeros
    const list = (await h.call('list_pending_statements')) as { pending: unknown[] };
    expect(list.pending).toEqual([
      { path: 'statements/inbox/huge.csv', detected_bank: null, detected_type: null, detection_confidence: 0, size_bytes: MAX_STATEMENT_BYTES + 1, too_large: true },
    ]);
    expect(await h.callError('ingest_statement', { path })).toMatch(/huge\.csv is \d+ bytes; files over \d+ bytes are not read/);
  });
});

describe('normalizeDescription', () => {
  it.each([
    ['longo’s  #27   brampton on', 'LONGO’S #27 BRAMPTON ON'],
    ['PAYMENT REF# 123456789', 'PAYMENT'],
    ['E-TRANSFER 0012345678', 'E-TRANSFER'],
    ['STORE #12', 'STORE #12'], // short store numbers are kept
  ])('%j → %j', (raw, out) => {
    expect(normalizeDescription(raw)).toBe(out);
  });
});
