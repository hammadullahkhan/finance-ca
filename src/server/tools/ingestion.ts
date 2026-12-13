import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { IngestError, ingestStatement } from '../../ingest/pipeline.js';
import { sha256 } from '../../ingest/natural-key.js';
import { PathError } from '../../ingest/paths.js';
import { rankParsers } from '../../ingest/registry.js';
import { MAX_STATEMENT_BYTES } from '../../ingest/types.js';
import { findBatchBySha, getBatch } from '../../store/repositories/batches.js';
import { INSTITUTIONS, STATEMENT_FORMATS } from '../../types.js';
import { defineTool, ToolError } from '../tool.js';
import { Categorizer } from '../../categorize/engine.js';
import type { FailedRow } from '../../ingest/types.js';
import { idInput, redactor, sensitiveInput, checkAccountIdHasNoNumber } from './shared.js';

export const ingestStatementTool = defineTool({
  name: 'ingest_statement',
  writes: true,
  description:
    'Parses one statement file from the statements directory and stores its transactions. Idempotent: the same file ' +
    'twice is a no-op (status "already_ingested"). Returns counts, the statement period, opening/closing balances and ' +
    '`balance_reconciles` — whether opening + sum of transactions equals closing. When it is false the parsed totals ' +
    'are untrustworthy. status "needs_bank" means the format could not be identified confidently: call again with ' +
    '`bank` and `format`. status "period_overlap" means the file covers dates already stored in that account and nothing ' +
    'was written: `replace_batch_id` replaces that batch if the file is the same account; if it is a different account ' +
    '(its export carries no account number), a new `account_id` stores it separately. status "matches_other_account" ' +
    'means most rows are already stored in another account (the same account in another format) and nothing was ' +
    'written; `allow_matching_account` stores it only if the user confirms it is a different account. status ' +
    '"account_unclear" means an account entered by hand may be the one this file belongs to and nothing was written: ' +
    'call again with `account_id`. Warnings include ' +
    '`balance_break` (balances do not continue from a neighbouring statement: rows missing between them) and ' +
    '`day_first_dates` / `date_order_assumed` (how slash dates were read).',
  inputSchema: {
    path: z
      .string()
      .min(1)
      .max(4096) // not-a-figure: path length
      .describe('Path of the file, relative to the data home (e.g. "statements/inbox/td-2026-11.csv") or absolute. Must be inside the statements directory.'),
    bank: z.enum(INSTITUTIONS).optional().describe('Institution, if auto-detection needs help.'),
    format: z.enum(STATEMENT_FORMATS).optional().describe('Statement format, if auto-detection needs help.'),
    account_id: idInput.optional().describe('Existing account to attach the transactions to. Created if new.'),
    replace_batch_id: idInput.optional().describe('After a "period_overlap" result: the stored batch to delete and replace with this file.'),
    allow_matching_account: z
      .boolean()
      .default(false)
      .describe('After a "matches_other_account" result, when the user confirms the file is a different account: store it anyway.'),
  },
  handler: async (ctx, args) => {
    if (args.account_id !== undefined) checkAccountIdHasNoNumber(args.account_id);
    try {
      return await ingestStatement(ctx, {
        path: args.path,
        bank: args.bank,
        format: args.format,
        accountId: args.account_id,
        replaceBatchId: args.replace_batch_id,
        allowMatchingAccount: args.allow_matching_account,
      });
    } catch (err) {
      if (err instanceof PathError || err instanceof IngestError) throw new ToolError(err.message);
      throw err;
    }
  },
});

export const getIngestReportTool = defineTool({
  name: 'get_ingest_report',
  description:
    'Returns full detail for one past ingest batch: source file, parser and version, period, balances, whether it ' +
    'reconciled, every warning, and the rows that failed to parse with their raw line. A failed line that looks like ' +
    'a sensitive (health) purchase has its text withheld (redacted: true) unless include_sensitive_detail is true; ' +
    'with the redact_merchants setting on, every failed line\'s text is withheld. Line numbers and reasons are always shown.',
  inputSchema: { batch_id: idInput, ...sensitiveInput },
  handler: (ctx, args) => {
    const b = getBatch(ctx.db, args.batch_id);
    if (!b) throw new ToolError(`no batch ${args.batch_id}`);
    // A failed row was never categorized, so redaction cannot rely on a stored category:
    // the line and each of its fields are categorized now, and any sensitive match hides it.
    const redact = redactor(ctx, args.include_sensitive_detail);
    const categorizer = Categorizer.load(ctx.db);
    const failed = (JSON.parse(b.failed_rows_json) as FailedRow[]).map((f) => {
      const hits = [f.raw, ...f.raw.split(/[,;\t|]/)].map((t) => redact(categorizer.categorize(t.trim()).category));
      const hide = redact.redactAll || hits.some((r) => r.redacted);
      return hide ? { line: f.line, raw: null, reason: f.reason, redacted: true } : { ...f, redacted: false };
    });
    return {
      batch_id: b.batch_id,
      account_id: b.account_id,
      source_path: b.source_path,
      parser_id: b.parser_id,
      period: b.period_from && b.period_to ? { from: b.period_from, to: b.period_to } : null,
      period_source: b.period_source,
      opening_balance_cents: b.opening_balance_cents,
      closing_balance_cents: b.closing_balance_cents,
      balance_reconciles: b.balance_reconciles === null ? null : b.balance_reconciles === 1,
      rows_parsed: b.rows_parsed,
      rows_inserted: b.rows_inserted,
      rows_failed: b.rows_failed,
      warnings: JSON.parse(b.warnings_json) as unknown,
      failed_rows: failed,
      // rows_failed counts every failed row; only the first ones are kept.
      failed_rows_truncated: b.rows_failed > failed.length,
      ingested_at: b.ingested_at,
    };
  },
});

/** Why the inbox may look empty, or hold files ingest_statement refuses: null when the folder is fine. */
function inboxProblem(home: string, inbox: string, statementsDir: string): string | null {
  // Relative to the data folder: the full path usually holds the user's name. The server's log has it.
  const shown = relative(home, inbox).split(sep).join('/') || '.';
  if (!existsSync(inbox)) return `the inbox folder ${shown} does not exist in the data folder, so an empty list means unknown, not up to date. The folder is missing, or --home names another data folder (the server's log line "ready" shows which)`;
  if (!statSync(inbox).isDirectory()) return `the inbox ${shown} is not a folder`;
  const rel = relative(statementsDir, inbox);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return 'inbox_dir is outside statements_dir in config/settings.json, so ingest_statement refuses its files';
  return null;
}

/** File types a statement comes as. Others in the inbox (photos, documents) are counted, never read. */
const STATEMENT_FILE = /\.(csv|ofx|qfx|qbo|pdf|txt)$/i;
const MAX_OTHER_LISTED = 20; // not-a-figure: other files named per call
const MAX_DEPTH = 5; // not-a-figure: inbox folder nesting walked
const MAX_FILES = 10000; // not-a-figure: inbox files walked

/** Files under dir, sorted, not following links (a junction or symlink is not a folder here); stops at MAX_FILES. */
function walk(dir: string, depth = 0, out: string[] = []): string[] {
  if (!existsSync(dir) || depth > MAX_DEPTH) return out;
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
    if (out.length >= MAX_FILES) break;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, depth + 1, out);
    else if (e.isFile() && !e.name.startsWith('.')) out.push(full);
  }
  return out;
}

export const listPendingStatementsTool = defineTool({
  name: 'list_pending_statements',
  description:
    'Lists files in the inbox directory that have not been ingested yet (compared by content hash, not name), with ' +
    'the bank and format detection thinks each one is and how confident it is. A file too large to be a statement is ' +
    'listed with too_large: true and not read. Only statement file types (csv, ofx, qfx, qbo, pdf, txt) are read; other ' +
    'files, such as screenshots, are only named in other_files (at most 20; other_files_count has them all): figures the user ' +
    'shows in the conversation instead (a screenshot of balances, a pay stub) are stored with upsert_account_facts or record_income_slip. inbox_problem, when not null, says why the folder cannot be relied on (it does ' +
    'not exist, for one). A file that could not be opened is listed with unreadable: true. At most `limit` are listed; truncated: true means pending_total is larger.',
  inputSchema: {
    limit: z.number().int().min(1).max(1000).default(100), // not-a-figure: files listed per call
  },
  handler: (ctx, a) => {
    const problem = inboxProblem(ctx.config.home, ctx.config.inboxDir, ctx.config.statementsDir);
    const walked = existsSync(ctx.config.inboxDir) && statSync(ctx.config.inboxDir).isDirectory() ? walk(ctx.config.inboxDir) : [];
    const files = walked.filter((f) => STATEMENT_FILE.test(f));
    const others = walked.filter((f) => !STATEMENT_FILE.test(f));
    let already = 0;
    const pending = files.flatMap((full): Record<string, unknown>[] => {
      const path = relative(ctx.config.home, full).split(sep).join('/');
      // One file locked by another program, or removed meanwhile, must not hide the others.
      const unreadable = [{ path, detected_bank: null, detected_type: null, detection_confidence: 0, size_bytes: null, too_large: false, unreadable: true }];
      let size: number;
      try {
        size = statSync(full).size;
      } catch {
        return unreadable;
      }
      if (size > MAX_STATEMENT_BYTES) {
        return [{ path, detected_bank: null, detected_type: null, detection_confidence: 0, size_bytes: size, too_large: true }];
      }
      let bytes: Buffer;
      try {
        bytes = readFileSync(full);
      } catch {
        return unreadable;
      }
      if (findBatchBySha(ctx.db, sha256(bytes))) {
        already++;
        return [];
      }
      const top = rankParsers({ bytes, filename: full.split(sep).pop() ?? full })[0];
      return [
        {
          path,
          detected_bank: top?.parser.institution ?? null,
          detected_type: top?.parser.format ?? null,
          detection_confidence: top?.detection.confidence ?? 0,
          size_bytes: size,
          too_large: false,
        },
      ];
    });
    return {
      inbox_problem: problem,
      pending: pending.slice(0, a.limit),
      pending_total: pending.length,
      truncated: pending.length > a.limit,
      already_ingested_count: already,
      other_files: others.slice(0, MAX_OTHER_LISTED).map((f) => relative(ctx.config.home, f).split(sep).join('/')),
      other_files_count: others.length,
      // The walk stops after MAX_FILES files (an inbox pointed at a large folder by mistake). Folders nested deeper
      // than MAX_DEPTH are not walked; real inboxes are one or two levels.
      walk_stopped_early: walked.length >= MAX_FILES,
    };
  },
});
