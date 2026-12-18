import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { IngestError, ingestStatement, ingestTranscription, MAX_TRANSCRIPTION_FILES, readTaxDocumentFile } from '../../ingest/pipeline.js';
import { documentFileStored, documentId, paidBy, putDocument, type StoredDocument } from '../../facts/documents.js';
import { addDays, localDate } from '../../ingest/dates.js';
import { maskLongNumbers } from '../../ingest/mask.js';
import { IMAGES } from '../tool.js';
import { recordIncomeSlipTool } from './income.js';
import { upsertAccountFactsTool } from './facts.js';
import { getAccount } from '../../store/repositories/accounts.js';
import { markFileStored, readSourceFile } from './source-file.js';
import { PICTURE_FILE, TRANSCRIBABLE_KINDS } from '../../ingest/transcription.js';
import { MAX_INPUT_CENTS } from '../../money.js';
import { showPath } from '../../show-path.js';
import { sha256 } from '../../ingest/natural-key.js';
import { PathError } from '../../ingest/paths.js';
import { rankParsers } from '../../ingest/registry.js';
import { MAX_STATEMENT_BYTES } from '../../ingest/types.js';
import { findBalanceBreaks } from '../../analysis/balance-breaks.js';
import type { AppContext } from '../context.js';
import { findBatchBySha, getBatch } from '../../store/repositories/batches.js';
import { INSTITUTIONS, STATEMENT_FORMATS } from '../../types.js';
import { defineTool, ToolError } from '../tool.js';
import { Categorizer } from '../../categorize/engine.js';
import type { FailedRow } from '../../ingest/types.js';
import { categoryNameInput, centsInput, idInput, isoDateSchema, redactor, sensitiveInput, checkAccountIdHasNoNumber } from './shared.js';

const pathInput = z.string().min(1).max(4096); // not-a-figure: path length

/** Files per ingest_statement call: PDFs take a moment each, and a client gives a call about a minute. */
const MAX_FILES_PER_CALL = 25;
/** all_pending stops starting new files after this long and says where to go on from. */
const ALL_PENDING_BUDGET_MS = 40_000; // not-a-figure: milliseconds
/** Files that need a decision, listed in an all_pending summary; the rest are counted. */
const MAX_ATTENTION_LISTED = 40; // not-a-figure: files listed per call
/** Rows in one transcribed statement: a busy account's month is a few hundred. */
const MAX_TRANSCRIBED_ROWS = 2000; // not-a-figure: row count

const signedCents = z.number().int().min(-MAX_INPUT_CENTS).max(MAX_INPUT_CENTS);

/** A receipt or bill read by the assistant (src/facts/documents.ts). */
const documentInput = z.object({
  kind: z.enum(['receipt', 'bill']),
  date: isoDateSchema,
  payee: z.string().trim().min(1).max(80), // not-a-figure: character count
  amount_cents: centsInput.describe('Total paid (receipt) or due (bill), positive.'),
  due_date: isoDateSchema.optional(),
  category: categoryNameInput.optional(),
  pages: z.array(pathInput).min(1).max(MAX_TRANSCRIPTION_FILES).optional().describe('The files read.'),
});

/** A statement read from pictures by the assistant (src/ingest/transcription.ts). */
const transcriptionInput = z.object({
  kind: z.enum(TRANSCRIBABLE_KINDS),
  bank: z.enum(INSTITUTIONS).optional(),
  account_last4: z.string().regex(/^\d{4}$/).optional(),
  period: z.object({ from: isoDateSchema, to: isoDateSchema }),
  opening_balance_cents: signedCents,
  closing_balance_cents: signedCents,
  rows: z
    .array(z.object({ date: isoDateSchema, posted_date: isoDateSchema.optional(), description: z.string().min(1).max(200), amount_cents: signedCents })) // not-a-figure: character count
    .max(MAX_TRANSCRIBED_ROWS),
  pages: z.array(pathInput).min(1).max(MAX_TRANSCRIPTION_FILES).optional().describe('The picture files read, in page order. Leave out when shown in the conversation.'),
});

export const ingestStatementTool = defineTool({
  name: 'ingest_statement',
  writes: true,
  description:
    'Parses statement files and stores their transactions; paths: several, one result each (error: that file only). ' +
    'The same file twice is a no-op ' +
    '(already_ingested). balance_reconciles says whether opening + transactions = closing; when it is false the totals are ' +
    'untrustworthy. Any other status than ok wrote nothing, and its message says what to pass next: needs_bank (bank and ' +
    'format), period_overlap (replace_batch_id to replace the stored batch if it is the same account, or a new account_id ' +
    'if it is another whose export carries no number), matches_other_account (allow_matching_account, only once the user ' +
    'confirms it is a different account), account_unclear (account_id). Those follow-ups are for one file: pass it as path. ' +
    'all_pending: true loads every waiting file and returns a summary: dates stored per account, files that need a decision, ' +
    'balance breaks left. While next_cursor is not null, call again with it as cursor. ' +
    'A photo or scanned PDF (no text) is read by you: pass its figures as transcription, signed (money out and a card balance owed are negative), every row; stored only if opening + rows = closing to the cent. ' +
    'A picture, or a PDF that is no statement, returns needs_reading with it or its text; a T4 or notice of assessment PDF, tax_document (stored when called again with payer or account_id); a receipt or bill: document.',
  inputSchema: {
    path: pathInput
      .optional()
      .describe('Path of the file, relative to the data home (e.g. "inbox/td-2026-11.csv") or absolute. Must be inside the statements directory.'),
    paths: z
      .array(pathInput)
      .min(1)
      .max(MAX_FILES_PER_CALL)
      .optional()
      .describe(`Instead of path: up to ${MAX_FILES_PER_CALL} files. The one-file follow-ups below are refused with it.`),
    all_pending: z
      .boolean()
      .default(false)
      .describe('Instead of path or paths: every file waiting in the inbox.'),
    cursor: pathInput.optional().describe('With all_pending: the last next_cursor.'),
    bank: z.enum(INSTITUTIONS).optional().describe('Institution, if auto-detection needs help.'),
    format: z.enum(STATEMENT_FORMATS).optional().describe('Statement format, if auto-detection needs help.'),
    account_id: idInput.optional().describe('Existing account to attach the transactions to. Created if new.'),
    replace_batch_id: idInput.optional().describe('After a "period_overlap" result: the stored batch to delete and replace with this file.'),
    allow_matching_account: z
      .boolean()
      .default(false)
      .describe('After a "matches_other_account" result, when the user confirms the file is a different account: store it anyway.'),
    transcription: transcriptionInput.optional().describe('Instead of path: one statement read from pictures.'),
    document: documentInput.optional().describe('Instead of path: a receipt or bill you read.'),
    payer: z.string().trim().min(1).max(60).optional().describe('After tax_document for a T4: the employer, as a label.'), // not-a-figure: character count
    person: z.string().trim().min(1).max(40).optional().describe('With payer, when two people file: "me", "spouse".'), // not-a-figure: character count
  },
  handler: async (ctx, args) => {
    if (args.document !== undefined) {
      const extra = (['path', 'paths', 'cursor', 'bank', 'format', 'account_id', 'replace_batch_id', 'transcription', 'payer', 'person'] as const).filter((k) => args[k] !== undefined);
      if (extra.length > 0 || args.all_pending) throw new ToolError(`${[...extra, ...(args.all_pending ? ['all_pending'] : [])].join(', ')} do not go with document`);
      return storeDocument(ctx, args.document);
    }
    if ((args.payer !== undefined || args.person !== undefined) && args.path === undefined) throw new ToolError('payer and person go with path: the T4 to store');
    if (args.person !== undefined && args.payer === undefined) throw new ToolError('person goes with payer');
    if (args.transcription !== undefined) {
      const extra = [
        ...(['path', 'paths', 'cursor', 'bank', 'format'] as const).filter((k) => args[k] !== undefined),
        ...(args.all_pending ? ['all_pending'] : []),
      ];
      if (extra.length > 0) throw new ToolError(`${extra.join(', ')} do not go with transcription (the pictures go in transcription.pages, the bank in transcription.bank)`);
      if (args.account_id !== undefined) checkAccountIdHasNoNumber(args.account_id);
      const { pages, ...transcription } = args.transcription;
      try {
        return await ingestTranscription(ctx, {
          transcription,
          files: pages ?? [],
          accountId: args.account_id,
          replaceBatchId: args.replace_batch_id,
          allowMatchingAccount: args.allow_matching_account,
        });
      } catch (err) {
        if (err instanceof PathError || err instanceof IngestError) throw new ToolError(err.message);
        throw err;
      }
    }
    if (args.cursor !== undefined && !args.all_pending) throw new ToolError('cursor goes with all_pending: true');
    if (args.all_pending) {
      if (args.path !== undefined || args.paths !== undefined) throw new ToolError('pass all_pending, path or paths, not two of them');
      const forOne = [
        ...(['bank', 'format', 'account_id', 'replace_batch_id'] as const).filter((k) => args[k] !== undefined),
        ...(args.allow_matching_account ? ['allow_matching_account'] : []),
      ];
      if (forOne.length > 0) throw new ToolError(`${forOne.join(', ')} apply to one file: pass that file as path`);
      return ingestAllPending(ctx, args.cursor);
    }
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
          results.push({ path, ...withoutPicture(await ingestStatement(ctx, { path, allowMatchingAccount: false })) });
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
      // A T4 or notice of assessment to store: payer says whose T4, account_id which RRSP the room is for.
      if (args.payer !== undefined || args.account_id !== undefined) {
        const tax = await readTaxDocumentFile(ctx, args.path);
        if (tax) return storeTaxDocument(ctx, tax, args.path, args.payer, args.person, args.account_id);
        if (args.payer !== undefined) throw new ToolError('payer goes with a T4 slip, and this file is not one');
      }
      const r = await ingestStatement(ctx, {
        path: args.path,
        bank: args.bank,
        format: args.format,
        accountId: args.account_id,
        replaceBatchId: args.replace_batch_id,
        allowMatchingAccount: args.allow_matching_account,
      });
      if (r.status === 'needs_reading' && r.picture) {
        return { ...withoutPicture(r), picture_attached: true, [IMAGES]: [{ data: r.picture.base64, mimeType: r.picture.mime_type }] };
      }
      return r;
    } catch (err) {
      if (err instanceof PathError || err instanceof IngestError) throw new ToolError(err.message);
      throw err;
    }
  },
});

/** For a list of results: no picture, and no PDF text, which the file's own call (path) returns. */
const PDF_TEXT_BRIEF = 'No statement format fits this PDF (a bill, a receipt, a slip?); nothing stored. ingest_statement with it as path returns its text to read.';

const withoutPicture = <T extends object>(r: T): Omit<T, 'picture'> => {
  const rest = { ...r } as T & { picture?: unknown; text?: unknown; text_truncated?: unknown; candidates?: unknown; message?: unknown };
  delete rest.picture;
  if (rest.text !== undefined) {
    delete rest.text;
    delete rest.text_truncated;
    delete rest.candidates;
    rest.message = PDF_TEXT_BRIEF;
  }
  return rest;
};

type TaxFile = NonNullable<Awaited<ReturnType<typeof readTaxDocumentFile>>>;

/** Stores a T4 (as record_income_slip does) or a notice of assessment's RRSP limit (as upsert_account_facts does). */
async function storeTaxDocument(ctx: AppContext, tax: TaxFile, path: string, payer?: string, person?: string, accountId?: string): Promise<Record<string, unknown>> {
  const { reading } = tax;
  if (documentFileStored(ctx.db, tax.hash)) return { status: 'already_stored', message: 'This file was stored before; nothing was written.' };
  const refuse = (why: string, tool: string): never => {
    throw new ToolError(`${why}. Nothing was stored: read the document with the user and store it with ${tool} (source_file: this path).`);
  };
  if (reading.problem !== null) refuse(`the figures read do not hold together: ${reading.problem}`, reading.document === 't4' ? 'record_income_slip' : 'upsert_account_facts');
  const f = reading.figures;
  if (reading.document === 't4') {
    if (payer === undefined) throw new ToolError('this is a T4: pass payer (the employer, as a label) to store it');
    const income = f['employment_income_cents'];
    const tax22 = f['income_tax_deducted_cents'];
    if (reading.tax_year === null || income === undefined || tax22 === undefined) refuse(`the tax year, box 14 or box 22 was not found (not_found: ${reading.not_found.join(', ') || 'tax_year'})`, 'record_income_slip');
    const stored = recordIncomeSlipTool.handler(ctx, {
      tax_year: reading.tax_year ?? 0,
      payer,
      person,
      kind: 't4',
      employment_income_cents: income ?? 0,
      income_tax_deducted_cents: tax22 ?? 0,
      cpp_cents: f['cpp_cents'] ?? 0,
      cpp2_cents: f['cpp2_cents'] ?? 0,
      ei_cents: f['ei_cents'] ?? 0,
      ppip_cents: f['ppip_cents'] ?? 0,
      rpp_cents: f['rpp_cents'] ?? 0,
      union_dues_cents: f['union_dues_cents'] ?? 0,
      source_file: path,
    }) as Record<string, unknown>;
    return { status: 'ok', stored: 't4', ...stored, other_boxes: reading.other_boxes };
  }
  if (accountId === undefined) throw new ToolError('this is a notice of assessment: pass account_id, the RRSP account the room is for');
  const account = getAccount(ctx.db, accountId);
  if (!account) throw new ToolError(`no account ${accountId}: make it with upsert_account_facts create_account (kind rrsp) first`);
  if (account.kind !== 'rrsp') throw new ToolError(`${accountId} is a ${account.kind} account; the deduction limit belongs on an RRSP account`);
  const limit = f['rrsp_deduction_limit_cents'];
  if (limit === undefined || reading.limit_year === null) refuse('the RRSP deduction limit was not found', 'upsert_account_facts');
  const asOf = `${String(reading.limit_year)}-01-01`;
  if (asOf > localDate(ctx.clock())) refuse(`the limit is for ${String(reading.limit_year)}, which has not started`, 'upsert_account_facts');
  const stored = upsertAccountFactsTool.handler(ctx, { account_id: accountId, facts: { cra_reported_room_cents: limit ?? 0 }, as_of_date: asOf, source: 'document', source_file: path }) as Record<string, unknown>;
  return {
    status: 'ok',
    stored: 'notice_of_assessment',
    tax_year: reading.tax_year,
    limit_year: reading.limit_year,
    read: f,
    ...stored,
    ...(f['fhsa_participation_room_cents'] !== undefined ? { note: 'fhsa_participation_room_cents was read but not stored: it belongs on the FHSA account (upsert_account_facts cra_reported_room_cents).' } : {}),
  };
}

/** Stores a receipt or bill the model read; the same one again replaces it. */
function storeDocument(ctx: AppContext, d: z.infer<typeof documentInput>): Record<string, unknown> {
  const now = ctx.clock();
  const today = localDate(now);
  if (d.date > today) throw new ToolError(`date ${d.date} is after today (${today}); a date was probably misread`);
  if (d.kind === 'receipt' && d.due_date !== undefined) throw new ToolError('due_date is for a bill');
  if (d.due_date !== undefined && d.due_date < d.date) throw new ToolError(`due_date ${d.due_date} is before the bill's date ${d.date}`);
  if (d.category !== undefined && ctx.db.prepare(`SELECT 1 FROM categories WHERE name = ?`).get(d.category) === undefined) {
    throw new ToolError(`no category ${d.category}: list_categories names them`);
  }
  const payee = maskLongNumbers(d.payee);
  const files = (d.pages ?? []).map((p) => readSourceFile(ctx, p));
  const doc: StoredDocument = {
    document_id: documentId(d.kind, d.date, payee, d.amount_cents),
    kind: d.kind,
    doc_date: d.date,
    payee,
    amount_cents: d.amount_cents,
    category: d.category ?? Categorizer.load(ctx.db).categorize(payee).category,
    due_date: d.due_date ?? null,
    source_path: files[0]?.shown ?? null,
    created_at: now,
  };
  ctx.db.transaction(() => {
    putDocument(ctx.db, doc);
    for (const f of files) markFileStored(ctx, f, `document:${doc.document_id}`);
  }).immediate();
  return { status: 'ok', stored: d.kind, document: doc, paid_by: paidBy(ctx.db, doc, addDays) };
}

interface AccountLoaded {
  account_id: string;
  files: number;
  from: string | null;
  to: string | null;
  transactions_inserted: number;
}

/**
 * Every file waiting in the inbox, in walk order, until ALL_PENDING_BUDGET_MS has passed. Returns a summary rather than
 * one result per file: years of statements are hundreds of files, and only the ones that need a decision are worth
 * reading. Balance breaks are found once all are in, so a gap that a later file in the same run closes is not reported.
 */
async function ingestAllPending(ctx: AppContext, cursor: string | undefined): Promise<Record<string, unknown>> {
  const started = performance.now();
  const waiting = pendingFiles(ctx).filter((p) => cursor === undefined || p.path > cursor);
  const counts: Record<string, number> = {};
  const accounts = new Map<string, AccountLoaded>();
  const attention: Record<string, unknown>[] = [];
  let unreconciled = 0;
  let uncategorized = 0;
  let done = 0;
  let nextCursor: string | null = null;
  const count = (status: string): void => {
    counts[status] = (counts[status] ?? 0) + 1;
  };
  for (const file of waiting) {
    if (done > 0 && performance.now() - started > ALL_PENDING_BUDGET_MS) {
      nextCursor = waiting[done - 1]?.path ?? null;
      break;
    }
    done++;
    if (file.problem !== null) {
      count('error');
      attention.push({ path: file.path, status: 'error', message: file.problem });
      continue;
    }
    if (file.picture) {
      count('needs_reading');
      attention.push({ path: file.path, status: 'needs_reading', message: PICTURE_NEXT });
      continue;
    }
    let r: Awaited<ReturnType<typeof ingestStatement>>;
    try {
      r = await ingestStatement(ctx, { path: file.path, allowMatchingAccount: false });
    } catch (err) {
      if (!(err instanceof PathError || err instanceof IngestError)) throw err;
      count('error');
      attention.push({ path: file.path, status: 'error', message: err.message });
      continue;
    }
    count(r.status);
    if (r.status === 'already_ingested' || r.status === 'already_stored') continue;
    if (r.status !== 'ok') {
      const { status, ...rest } = withoutPicture(r);
      attention.push({ path: file.path, status, ...rest });
      continue;
    }
    const a = accounts.get(r.account_id) ?? { account_id: r.account_id, files: 0, from: null, to: null, transactions_inserted: 0 };
    a.files++;
    a.transactions_inserted += r.transactions_inserted;
    if (r.period) {
      if (a.from === null || r.period.from < a.from) a.from = r.period.from;
      if (a.to === null || r.period.to > a.to) a.to = r.period.to;
    }
    accounts.set(r.account_id, a);
    uncategorized += r.uncategorized_count;
    if (r.balance_reconciles === false || r.transactions_failed > 0) {
      if (r.balance_reconciles === false) unreconciled++;
      attention.push({
        path: file.path,
        status: 'ok',
        batch_id: r.batch_id,
        account_id: r.account_id,
        balance_reconciles: r.balance_reconciles,
        transactions_failed: r.transactions_failed,
        message:
          r.balance_reconciles === false
            ? 'Stored, but opening + transactions does not equal closing: totals that use it carry a coverage_warning. get_ingest_report shows why.'
            : 'Stored, but some lines could not be read: get_ingest_report shows them.',
      });
    }
  }
  const touched = [...accounts.keys()];
  const breaks = touched.length === 0 ? [] : findBalanceBreaks(ctx.db, { accountIds: touched });
  return {
    files_done: done,
    files_left: waiting.length - done,
    next_cursor: nextCursor,
    counts,
    accounts: [...accounts.values()].sort((x, y) => (x.account_id < y.account_id ? -1 : 1)),
    statements_not_adding_up: unreconciled,
    uncategorized_count: uncategorized,
    needs_attention: attention.slice(0, MAX_ATTENTION_LISTED),
    needs_attention_total: attention.length,
    balance_breaks: breaks.map((b) => ({ account_id: b.account_id, between: b.between, difference_cents: b.difference_cents, earlier_batch_id: b.earlier_batch_id, later_batch_id: b.later_batch_id })),
  };
}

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
  if (!existsSync(inbox)) return `the inbox folder ${shown} does not exist, so an empty list means unknown, not up to date. The folder is missing, or the server was set up with another data folder than the user means (inbox_folder shows where it looks)`;
  if (!statSync(inbox).isDirectory()) return `the inbox ${shown} is not a folder`;
  const rel = relative(statementsDir, inbox);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return 'inbox_dir is outside statements_dir in config/settings.json, so ingest_statement refuses its files';
  return null;
}

/** File types a statement comes as. Pictures (PICTURE_FILE) are listed for the assistant to read; other files are counted, never read. */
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

interface PendingFile {
  path: string;
  full: string;
  size: number | null;
  /** Why the file cannot be read as it is: too large, or locked or gone. */
  problem: string | null;
  tooLarge: boolean;
  bytes: Buffer | null;
  /** A photo or screenshot: only the assistant can read it (transcription). */
  picture: boolean;
}

/** Statement files in the inbox not stored yet (compared by content), in walk order; also how many were stored and the other files. */
function inboxFiles(ctx: AppContext): { pending: PendingFile[]; already: number; others: string[]; walked: number } {
  const inbox = ctx.config.inboxDir;
  const walked = existsSync(inbox) && statSync(inbox).isDirectory() ? walk(inbox) : [];
  const isRead = (f: string): boolean => STATEMENT_FILE.test(f) || PICTURE_FILE.test(f);
  const others = walked.filter((f) => !isRead(f));
  let already = 0;
  const pending = walked.filter(isRead).flatMap((full): PendingFile[] => {
    const path = relative(ctx.config.pathsBase, full).split(sep).join('/');
    const picture = PICTURE_FILE.test(full);
    // One file locked by another program, or removed meanwhile, must not hide the others.
    const unreadable: PendingFile[] = [{ path, full, size: null, problem: 'the file could not be opened (open in another program, or removed)', tooLarge: false, bytes: null, picture }];
    let size: number;
    try {
      size = statSync(full).size;
    } catch {
      return unreadable;
    }
    if (size > MAX_STATEMENT_BYTES) {
      return [{ path, full, size, problem: `the file is ${size} bytes; files over ${MAX_STATEMENT_BYTES} bytes are not read`, tooLarge: true, bytes: null, picture }];
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(full);
    } catch {
      return unreadable;
    }
    const h = sha256(bytes);
    if (findBatchBySha(ctx.db, h) || documentFileStored(ctx.db, h)) {
      already++;
      return [];
    }
    return [{ path, full, size, problem: null, tooLarge: false, bytes, picture }];
  });
  return { pending, already, others, walked: walked.length };
}

const pendingFiles = (ctx: AppContext): PendingFile[] => inboxFiles(ctx).pending;

const PICTURE_NEXT = 'A picture: the server has no OCR. ingest_statement with this path hands it to you to read; then store a statement as transcription, a receipt or bill as document, with this file in pages.';

export const listPendingStatementsTool = defineTool({
  name: 'list_pending_statements',
  description:
    'Lists files in the inbox that have not been ingested yet (compared by content, not name), with the bank and format ' +
    'each looks like. inbox_folder is where the user puts downloaded files. inbox_problem, when not null, says why an empty list may be wrong. needs_reading: a picture ' +
      'you read (ingest_statement transcription). other_files names files of other types, which are never read: figures in ' +
      'them (a pay stub, a balance) are stored with upsert_account_facts or record_income_slip.',
  inputSchema: {
    limit: z.number().int().min(1).max(1000).default(100), // not-a-figure: files listed per call
  },
  handler: (ctx, a) => {
    const problem = inboxProblem(ctx.config.pathsBase, ctx.config.inboxDir, ctx.config.statementsDir);
    const { pending: files, already, others, walked } = inboxFiles(ctx);
    const pending = files.map((p): Record<string, unknown> => {
      if (p.bytes === null) {
        return { path: p.path, detected_bank: null, detected_type: null, detection_confidence: 0, size_bytes: p.size, too_large: p.tooLarge, ...(p.tooLarge ? {} : { unreadable: true }) };
      }
      if (p.picture) return { path: p.path, detected_bank: null, detected_type: null, detection_confidence: 0, size_bytes: p.size, too_large: false, needs_reading: true };
      const top = rankParsers({ bytes: p.bytes, filename: p.full.split(sep).pop() ?? p.full })[0];
      return {
        path: p.path,
        detected_bank: top?.parser.institution ?? null,
        detected_type: top?.parser.format ?? null,
        detection_confidence: top?.detection.confidence ?? 0,
        size_bytes: p.size,
        too_large: false,
      };
    });
    return {
      inbox_folder: showPath(ctx.config.inboxDir),
      inbox_problem: problem,
      ...(ctx.config.storageWarning === null ? {} : { storage_warning: ctx.config.storageWarning }),
      pending: pending.slice(0, a.limit),
      pending_total: pending.length,
      truncated: pending.length > a.limit,
      already_ingested_count: already,
      other_files: others.slice(0, MAX_OTHER_LISTED).map((f) => relative(ctx.config.pathsBase, f).split(sep).join('/')),
      other_files_count: others.length,
      // The walk stops after MAX_FILES files (an inbox pointed at a large folder by mistake). Folders nested deeper
      // than MAX_DEPTH are not walked; real inboxes are one or two levels.
      walk_stopped_early: walked >= MAX_FILES,
    };
  },
});
