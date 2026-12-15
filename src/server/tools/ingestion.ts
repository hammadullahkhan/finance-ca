import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { IngestError, ingestStatement } from '../../ingest/pipeline.js';
import { showPath } from '../../show-path.js';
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

const pathInput = z.string().min(1).max(4096); // not-a-figure: path length

/** Files per ingest_statement call: PDFs take a moment each, and a client gives a call about a minute. */
const MAX_FILES_PER_CALL = 25;

export const ingestStatementTool = defineTool({
  name: 'ingest_statement',
  writes: true,
  description:
    'Parses a statement file from the statements directory and stores its transactions; paths takes several, stored in ' +
    'order, with one result each (status error: that file only could not be read). The same file twice is a no-op ' +
    '(already_ingested). balance_reconciles says whether opening + transactions = closing; when it is false the totals are ' +
    'untrustworthy. Any other status than ok wrote nothing, and its message says what to pass next: needs_bank (bank and ' +
    'format), period_overlap (replace_batch_id to replace the stored batch if it is the same account, or a new account_id ' +
    'if it is another whose export carries no number), matches_other_account (allow_matching_account, only once the user ' +
    'confirms it is a different account), account_unclear (account_id). Those follow-ups are for one file: pass it as path.',
  inputSchema: {
    path: pathInput
      .optional()
      .describe('Path of the file, relative to the data home (e.g. "statements/inbox/td-2026-11.csv") or absolute. Must be inside the statements directory.'),
    paths: z
      .array(pathInput)
      .min(1)
      .max(MAX_FILES_PER_CALL)
      .optional()
      .describe(`Instead of path: up to ${MAX_FILES_PER_CALL} files, such as list_pending_statements' paths. bank, format, account_id, replace_batch_id and allow_matching_account are for one file and refused with this.`),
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
    if (args.path !== undefined && args.paths !== undefined) throw new ToolError('pass path (one file) or paths (several), not both');
    if (args.path === undefined) {
      if (args.paths === undefined) throw new ToolError('pass path (one file) or paths (several)');
      const forOne = [
        ...(['bank', 'format', 'account_id', 'replace_batch_id'] as const).filter((k) => args[k] !== undefined),
        ...(args.allow_matching_account ? ['allow_matching_account'] : []),
      ];
      if (forOne.length > 0) throw new ToolError(`${forOne.join(', ')} apply to one file: pass that file as path`);
      const results: Record<string, unknown>[] = [];
      for (const path of args.paths) {
        try {
          results.push({ path, ...(await ingestStatement(ctx, { path, allowMatchingAccount: false })) });
        } catch (err) {
          // One file that cannot be read must not lose the results of the others; storage failures still stop the call.
          if (err instanceof PathError || err instanceof IngestError) results.push({ path, status: 'error', message: err.message });
          else throw err;
        }
      }
      const counts: Record<string, number> = {};
      for (const r of results) counts[String(r['status'])] = (counts[String(r['status'])] ?? 0) + 1;
      return { counts, results };
    }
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
    'Returns full detail for one ingested file: source, parser, period, balances, every warning, and the rows that could ' +
    'not be read with their raw line (withheld, redacted: true, when it looks like a health purchase, unless ' +
    'include_sensitive_detail is true).',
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
  const shown = relative(home, inbox).split(sep).join('/') || '.';
  if (!existsSync(inbox)) return `the inbox folder ${shown} does not exist in the data folder, so an empty list means unknown, not up to date. The folder is missing, or the server was set up with another data folder than the user means (inbox_folder shows where it looks)`;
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
    'Lists files in the inbox that have not been ingested yet (compared by content, not name), with the bank and format ' +
    'each looks like. inbox_folder is where the user puts downloaded files. inbox_problem, when not null, says why an empty list may be wrong. other_files names files of other ' +
    'types, which are never read: figures shown in the conversation instead (a screenshot of balances, a pay stub) are ' +
    'stored with upsert_account_facts or record_income_slip.',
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
      inbox_folder: showPath(ctx.config.inboxDir),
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
