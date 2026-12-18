/**
 * Ingestion pipeline (doc 04 §4, doc 02 `ingest_statement`).
 *
 * file → path check → hash (idempotency) → detect → parse → overlap guard
 * → store in ONE SQLite transaction → reconcile flag.
 */
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { Categorizer, NO_ENRICHMENT, type Enrichment } from '../categorize/engine.js';
import { refreshRecurring } from '../analysis/recurring.js';
import { recategorizeAll } from '../categorize/recategorize.js';
import { detectTransfers, type TransferReport } from '../categorize/transfers.js';
import type { AppContext } from '../server/context.js';
import { ensureAccount, getAccount, listAccounts, makeAccountId, type AccountRow } from '../store/repositories/accounts.js';
import { DEDUPLICATED, deleteBatch, findBatchBySha, findOverlappingBatches, getBatch, insertBatch, insertBatchPage, insertSharedRow, updateBatchCounts, type BatchRow } from '../store/repositories/batches.js';
import { upsertStatementBalance } from '../store/repositories/balances.js';
import { insertTransaction, naturalKeysInRange } from '../store/repositories/transactions.js';
import { sumCents } from '../money.js';
import type { DB } from '../store/db.js';
import type { AccountKind, DateRange, Institution, StatementFormat } from '../types.js';
import { alignWithStored } from './align.js';
import { continuesStoredBatches } from './continues.js';
import { naturalKeys, sha256 } from './natural-key.js';
import { boundParseResult, MAX_FAILED_ROWS_KEPT } from './bounds.js';
import { addDays, localDate } from './dates.js';
import { maskLongNumbers, maskParseResult } from './mask.js';
import { monthEndBalances } from './month-ends.js';
import { resolveStatementPath } from './paths.js';
import { FORMATS_FOR_KIND, MIN_CONFIDENCE, PARSERS, resolveParser } from './registry.js';
import { extractPdfLayout, isPdf } from './pdf/layout.js';
import { MAX_STATEMENT_BYTES, type ParseResult, type ParserInput, type ParserWarning, type StatementParser } from './types.js';
import { findMatchingAccount, MATCH_WINDOW_DAYS, type AccountMatch } from './cross-account.js';
import { findBalanceBreaks } from '../analysis/balance-breaks.js';
import { PICTURE_FILE, transcriptionParser, type Transcription } from './transcription.js';
import { readTaxDocument, type TaxDocumentReading } from './tax-docs.js';
import { documentFileStored } from '../facts/documents.js';

export interface IngestRequest {
  path: string;
  bank?: Institution | undefined;
  format?: StatementFormat | undefined;
  accountId?: string | undefined;
  replaceBatchId?: string | undefined;
  /** Store the file even though most of its rows are already in another account (see cross-account.ts). */
  allowMatchingAccount?: boolean | undefined;
}

/** Derives merchant/category/transfer flag for a row. Defaults to the rule engine. */
export type Enricher = (rawDescription: string, transactionId: string) => Enrichment;
export const noEnrichment: Enricher = () => NO_ENRICHMENT;

export class IngestError extends Error {
  override name = 'IngestError';
}

interface OverlapInfo {
  batch_id: string;
  period: DateRange;
  source_path: string;
}

/** A parser that might fit, and how sure its detection is. */
type Candidate = { parser_id: string; institution: Institution; format: StatementFormat; confidence: number };

export type IngestResult =
  | {
      status: 'ok';
      batch_id: string;
      account_id: string;
      period: DateRange | null;
      period_source: ParseResult['periodSource'];
      transactions_parsed: number;
      transactions_inserted: number;
      transactions_skipped_duplicate: number;
      transactions_failed: number;
      opening_balance_cents: number | null;
      closing_balance_cents: number | null;
      /** null: the format has no opening balance, so reconciliation is not possible. */
      balance_reconciles: boolean | null;
      uncategorized_count: number;
      /** Transfer pairs found across all accounts after this ingest (doc 03 "Transfers"). */
      transfers_paired: number;
      transfers_ambiguous: number;
      replaced_batch_id: string | null;
      warnings: ParserWarning[];
    }
  | { status: 'already_ingested'; batch_id: string; account_id: string; source_path: string; ingested_at: string }
  | {
      status: 'needs_bank';
      message: string;
      candidates: Candidate[];
    }
  | {
      status: 'period_overlap';
      account_id: string;
      period: DateRange;
      overlapping_batches: OverlapInfo[];
      message: string;
      comparison?: { overlap: DateRange; rows_only_in_file: number; rows_only_stored: number };
      /** Accounts entered by hand, with no statement yet, that the file may be for instead. */
      candidate_accounts?: CandidateAccount[];
    }
  | ({ status: 'matches_other_account'; account_id: string; message: string } & AccountMatch)
  /** A T4 or notice of assessment: read, not stored. The tool stores it once it knows whose (payer, account_id). */
  | { status: 'tax_document'; reading: TaxDocumentReading; message: string }
  /**
   * For the assistant to read: a picture (the server has no OCR; `picture` is handed over when it can view one), or a
   * PDF with text that no statement format fits, such as a bill, a receipt or a slip other than a T4 (`text`).
   */
  | { status: 'needs_reading'; message: string; picture?: { mime_type: string; base64: string }; text?: string[]; text_truncated?: boolean; candidates?: readonly Candidate[] }
  /** Stored before as something other than a statement (a T4, a receipt). */
  | { status: 'already_stored'; stored_as: string; message: string }
  | {
      status: 'account_unclear';
      message: string;
      /** Accounts entered by hand that this file may belong to. */
      candidate_accounts: CandidateAccount[];
      /** What a new account for this file would be called. */
      new_account_id: string;
    };

interface CandidateAccount {
  account_id: string;
  kind: AccountKind;
  nickname: string | null;
  mask: string | null;
}
const toCandidate = (a: AccountRow): CandidateAccount => ({ account_id: a.account_id, kind: a.kind, nickname: a.nickname, mask: a.mask });

/** A bank exports chequing and savings accounts in one layout, so the file cannot say which of the two it is. */
const sameKind = (a: AccountKind, b: AccountKind): boolean => a === b || (DEPOSIT_KINDS.has(a) && DEPOSIT_KINDS.has(b));
const DEPOSIT_KINDS: ReadonlySet<AccountKind> = new Set<AccountKind>(['chequing', 'savings']);

/**
 * Accounts entered by hand (upsert_account_facts), with no statement yet, that
 * a file opening a new account may belong to. Stored apart, the same money
 * would be in net worth twice: once as stated, once from the statement.
 */
function handEnteredMatches(db: DB, hint: ParseResult['accountHint']): AccountRow[] {
  return listAccounts(db).filter(
    (a) =>
      // A file that names no bank (institution Other) may be any bank's.
      (a.institution === hint.institution || hint.institution === 'Other') &&
      sameKind(a.kind, hint.kind) &&
      (a.mask === null || hint.mask === undefined || a.mask === hint.mask) &&
      !db.prepare(`SELECT 1 FROM ingest_batches WHERE account_id = ? LIMIT 1`).get(a.account_id),
  );
}

/** Every bank and format a parser exists for, as "TD chequing_csv, TD credit_card_csv, ...". */
function supportedList(): string {
  return [...new Set(PARSERS.map((x) => (x.institution === 'Other' ? `${x.format} (any bank)` : `${x.institution} ${x.format}`)))].join(', ');
}

/**
 * The stored account a file with an account number belongs to, when its id is not the one the file would be given: one
 * the user named ("heloc"), or one opened by an OFX file that named no bank. Opened again, its balance would count twice.
 * Same last 4 digits, at the same bank; or where one side does not say its bank, an account OFX files feed. Only an
 * account of the very kind is certain: a credit union may give chequing and savings one number.
 */
function accountsOfNumber(db: DB, hint: ParseResult['accountHint']): AccountRow[] {
  if (hint.mask === undefined) return [];
  const same = listAccounts(db).filter((a) => a.mask === hint.mask && sameKind(a.kind, hint.kind));
  const atBank = same.filter((a) => a.institution === hint.institution);
  const readsOfx = db.prepare(`SELECT 1 FROM ingest_batches WHERE account_id = ? AND parser_id LIKE 'ofx@%' LIMIT 1`);
  return atBank.length > 0 ? atBank : same.filter((a) => (a.institution === 'Other' || hint.institution === 'Other') && readsOfx.get(a.account_id) !== undefined);
}

/** What to do with a file no parser reads. The file's own kind is the only thing known about it. */
function unrecognisedHint(path: string): string {
  if (PICTURE_FILE.test(path)) {
    return 'A picture: the server has no OCR. Read the statement in it and pass its figures to ingest_statement as transcription, with this file in pages; a pay stub or balance in a picture is stored with record_income_slip or upsert_account_facts.';
  }
  if (/\.(docx?|xlsx?)$/i.test(path)) {
    return 'This is not a bank export. Figures in a picture or document (a pay stub, a balance) are stored once they are in the conversation: record_income_slip for pay, upsert_account_facts for an account.';
  }
  return 'For another bank, its OFX, QFX or QBO download works; a pay stub or T4 is stored with record_income_slip.';
}

export async function ingestStatement(
  ctx: AppContext,
  req: IngestRequest,
  enricher?: Enricher,
  parsers: readonly StatementParser[] = PARSERS,
): Promise<IngestResult> {
  const { abs, display } = resolveStatementPath(req.path, ctx.config.pathsBase, ctx.config.statementsDir);
  const size = statSync(abs).size;
  if (size > MAX_STATEMENT_BYTES) {
    throw new IngestError(`${basename(abs)} is ${size} bytes; files over ${MAX_STATEMENT_BYTES} bytes are not read (a statement export is far smaller)`);
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(abs);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    throw new IngestError(
      `${basename(abs)} could not be opened (${typeof code === 'string' ? code : 'read error'}): another program has it open, it is not downloaded yet (a cloud folder), or this user may not read it. Nothing was stored.`,
    );
  }
  const hash = sha256(bytes);
  const before = alreadyIngested(ctx.db, [hash]);
  if (before) return before;
  if (documentFileStored(ctx.db, hash)) {
    const row = ctx.db.prepare(`SELECT stored_as FROM document_files WHERE sha256 = ?`).pluck().get(hash) as string;
    return { status: 'already_stored', stored_as: row, message: 'This file was stored before; nothing was written.' };
  }
  if (PICTURE_FILE.test(abs)) return pictureToRead(abs, bytes);

  // 2. Pick a parser; below the confidence bar, ask rather than guess.
  const input: ParserInput = { bytes, filename: basename(abs) };
  if (isPdf(bytes)) {
    try {
      input.pdf = await extractPdfLayout(bytes);
    } catch (err) {
      if (err instanceof Error && err.name === 'PasswordException') {
        throw new IngestError(
          `${basename(abs)} is password-protected, so its text cannot be read; nothing was stored. Download the statement again ` +
            "without a password, save an unprotected copy (print it to PDF), or use the bank's CSV or OFX export.",
        );
      }
      throw new IngestError(`could not read the text of ${basename(abs)}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Before any parser: a scan has no text for any of them, and "which bank?" would be the wrong question.
    if (input.pdf.lines.length === 0) {
      throw new IngestError(
        `${basename(abs)} has no text layer (a scanned image?), and OCR is not supported; nothing was stored. Download the ` +
          'statement from online banking as a PDF (those carry text), or as CSV or OFX, or read the pages and pass their ' +
          'figures as transcription.',
      );
    }
  }
  if (input.pdf) {
    const reading = readTaxDocument(input.pdf.lines.map((l) => l.text));
    if (reading) return { status: 'tax_document', reading, message: TAX_DOCUMENT_NEXT[reading.document] };
  }
  return storeStatement(ctx, { hashes: [hash], display, input }, req, enricher, parsers);
}

/** A T4 or notice of assessment read from a PDF's text, with the file's hash and shown path; null for any other file. */
export async function readTaxDocumentFile(ctx: AppContext, path: string): Promise<{ reading: TaxDocumentReading; hash: string; shown: string } | null> {
  const { abs, display } = resolveStatementPath(path, ctx.config.pathsBase, ctx.config.statementsDir);
  if (!/\.pdf$/i.test(abs) || statSync(abs).size > MAX_STATEMENT_BYTES) return null;
  const bytes = readFileSync(abs);
  if (!isPdf(bytes)) return null;
  let lines: string[];
  try {
    lines = (await extractPdfLayout(bytes)).lines.map((l) => l.text);
  } catch {
    return null;
  }
  const reading = readTaxDocument(lines);
  return reading ? { reading, hash: sha256(bytes), shown: maskLongNumbers(display) } : null;
}

const TAX_DOCUMENT_NEXT: Record<TaxDocumentReading['document'], string> = {
  t4: 'A T4 slip: figures read, nothing stored yet. Show them to the user; call again with payer (the employer, as a label) and person if two people file, to store them as record_income_slip does. Ask the user for anything in not_found.',
  notice_of_assessment:
    'A notice of assessment: figures read, nothing stored yet. Call again with account_id, the RRSP account (upsert_account_facts create_account makes one), to store rrsp_deduction_limit_cents as its cra_reported_room_cents for limit_year. unused_rrsp_contributions_cents are not room: say so if not zero.',
};

/** Lines of a PDF's text handed over, and characters: a bill or a slip is a page or two; more is a statement. */
const MAX_TEXT_LINES = 200; // not-a-figure: lines
const MAX_TEXT_CHARS = 12_000; // not-a-figure: characters

export const PDF_TEXT_NEXT =
  'No statement format fits this PDF, so nothing was stored; its text is in text (long numbers masked). A receipt or bill: ' +
  'call again with document, this file in pages. A pay stub or slip: record_income_slip. A statement from another bank: ' +
  'its rows as transcription, this file in pages, or bank and format if one of candidates is it. Anything else: tell the user it is not stored.';

function pdfToRead(lines: readonly string[], candidates: readonly Candidate[]): IngestResult {
  // A weak match is kept: it may be a statement after all, and bank and format then read it.
  const weak = candidates.length > 0 ? { candidates } : {};
  const text: string[] = [];
  let chars = 0;
  for (const line of lines) {
    const shown = maskLongNumbers(line).trim();
    if (shown === '') continue;
    if (text.length >= MAX_TEXT_LINES || chars + shown.length > MAX_TEXT_CHARS) return { status: 'needs_reading', message: PDF_TEXT_NEXT, text, text_truncated: true, ...weak };
    text.push(shown);
    chars += shown.length;
  }
  return { status: 'needs_reading', message: PDF_TEXT_NEXT, text, text_truncated: false, ...weak };
}

/** Kinds of picture the model can view, and the largest one handed over (encoded, it grows by a third). */
const VIEWABLE: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
export const MAX_PICTURE_BYTES = 3_500_000; // not-a-figure: byte count

function pictureToRead(abs: string, bytes: Buffer): IngestResult {
  const mime = VIEWABLE[abs.split('.').pop()?.toLowerCase() ?? ''];
  const what =
    'A picture: the server has no OCR. Read it, then store what it shows: a statement with transcription (pages: [this path]); a receipt or bill with document; a T4 with record_income_slip, or a notice of assessment with upsert_account_facts (source_file: this path).';
  if (mime === undefined) return { status: 'needs_reading', message: `${what} This kind of picture cannot be handed over: ask the user to attach it to the chat, or save it as JPEG or PNG.` };
  if (bytes.length > MAX_PICTURE_BYTES) return { status: 'needs_reading', message: `${what} It is over ${String(MAX_PICTURE_BYTES)} bytes, too large to hand over: ask the user to attach it to the chat, or save a smaller copy.` };
  return { status: 'needs_reading', message: `${what} The picture is attached to this result.`, picture: { mime_type: mime, base64: bytes.toString('base64') } };
}

/** 1. Idempotency: any of these contents was ingested before. */
function alreadyIngested(db: DB, hashes: readonly string[]): IngestResult | null {
  for (const h of hashes) {
    const existing = findBatchBySha(db, h);
    if (existing) {
      return {
        status: 'already_ingested',
        batch_id: existing.batch_id,
        account_id: existing.account_id,
        source_path: existing.source_path,
        ingested_at: existing.ingested_at,
      };
    }
  }
  return null;
}

export interface TranscriptionRequest {
  transcription: Transcription;
  /** The pictures it was read from, in the statements directory; none when they were shown in the conversation. */
  files: readonly string[];
  accountId?: string | undefined;
  replaceBatchId?: string | undefined;
  allowMatchingAccount?: boolean | undefined;
}

/** Most picture files one statement is read from: a page each. */
export const MAX_TRANSCRIPTION_FILES = 20; // not-a-figure: file count

/**
 * Stores a statement the assistant read from pictures (transcription.ts). Each file is a picture or a PDF with no text:
 * a file the server can read itself goes through ingestStatement, so the figures come from the bank, not a reading.
 */
export async function ingestTranscription(ctx: AppContext, req: TranscriptionRequest, enricher?: Enricher): Promise<IngestResult> {
  if (req.files.length > MAX_TRANSCRIPTION_FILES) throw new IngestError(`at most ${String(MAX_TRANSCRIPTION_FILES)} files make one statement`);
  const shown: string[] = [];
  const hashes: string[] = [];
  for (const f of req.files) {
    const { abs, display } = resolveStatementPath(f, ctx.config.pathsBase, ctx.config.statementsDir);
    if (statSync(abs).size > MAX_STATEMENT_BYTES) throw new IngestError(`${basename(abs)} is over ${MAX_STATEMENT_BYTES} bytes and is not read`);
    let bytes: Buffer;
    try {
      bytes = readFileSync(abs);
    } catch {
      throw new IngestError(`${basename(abs)} could not be opened (open in another program, or not downloaded yet). Nothing was stored.`);
    }
    if (!PICTURE_FILE.test(abs) && !isPdf(bytes)) {
      throw new IngestError(`${basename(abs)} is not a picture or a PDF; pass it as path, so the server reads the file itself`);
    }
    if (isPdf(bytes) && (await pdfHasText(bytes))) {
      throw new IngestError(`${basename(abs)} carries text, so the server reads it itself: pass it as path, not with transcription. Figures from the bank's own file beat a reading of its picture.`);
    }
    shown.push(display);
    hashes.push(sha256(bytes));
  }
  if (new Set(hashes).size < hashes.length) throw new IngestError('the same file is listed twice in files');
  const before = alreadyIngested(ctx.db, hashes);
  if (before) return before;
  // Read from the conversation, the figures themselves identify it: the same reading twice is the same statement.
  const own = sha256(`transcription\n${JSON.stringify(req.transcription)}`);
  const display = shown.length === 0 ? 'transcribed in the conversation' : shown.length === 1 ? (shown[0] ?? '') : `${shown[0] ?? ''} and ${String(shown.length - 1)} more page(s)`;
  const input: ParserInput = { bytes: Buffer.alloc(0), filename: shown.length === 0 ? 'the transcription' : basename(shown[0] ?? '') };
  const parser = transcriptionParser(req.transcription);
  const account = req.accountId !== undefined ? getAccount(ctx.db, req.accountId) : undefined;
  if (account && !sameKind(account.kind, req.transcription.kind)) {
    throw new IngestError(`account ${account.account_id} is a ${account.kind} account; this is a ${req.transcription.kind} statement`);
  }
  // Files: the first one's content is the batch's (as for any file), every other page is recorded beside it.
  return storeStatement(ctx, { hashes: hashes.length > 0 ? hashes : [own], display, input }, { path: '', ...req, bank: undefined, format: undefined }, enricher, [parser]);
}

/** A PDF whose text layer has lines. One that cannot be opened (password) has none the server can use. */
async function pdfHasText(bytes: Buffer): Promise<boolean> {
  try {
    return (await extractPdfLayout(bytes)).lines.length > 0;
  } catch {
    return false;
  }
}

interface Source {
  /** Content hashes: the first is the batch's own, the rest are further pages of the same statement. */
  hashes: readonly string[];
  display: string;
  input: ParserInput;
}

function storeStatement(
  ctx: AppContext,
  src: Source,
  req: IngestRequest,
  enricher: Enricher | undefined,
  parsers: readonly StatementParser[],
): IngestResult {
  const { display, input } = src;
  const hash = src.hashes[0] ?? '';
  // From here to the write, hold SQLite's write lock (BEGIN IMMEDIATE). Within
  // this process, reading a PDF yielded to the event loop; across processes
  // (Claude Desktop and a CLI client on one database) nothing is shared but the
  // file. Under the lock the duplicate and overlap checks see every committed
  // batch and nothing can commit between them and the write.
  return ctx.db
    .transaction((): IngestResult => {
      const during = alreadyIngested(ctx.db, src.hashes);
      if (during) return during;
      // Category rules are read here, after the only await, so a rule set meanwhile is used.
      const enrich: Enricher =
        enricher ??
        ((categorizer) => (raw: string, id: string) => categorizer.categorize(raw, id))(Categorizer.load(ctx.db));
      // An existing account narrows the candidates to formats for its kind (and
      // its bank), which settles ties between same-shaped chequing and card CSVs.
      const givenAccount = req.accountId !== undefined ? getAccount(ctx.db, req.accountId) : undefined;
      const kindFormats = givenAccount ? FORMATS_FOR_KIND[givenAccount.kind] : undefined;
      if (givenAccount && kindFormats && req.format !== undefined && !kindFormats.includes(req.format)) {
        throw new IngestError(`account ${givenAccount.account_id} is a ${givenAccount.kind} account; a ${req.format} file cannot belong to it`);
      }
      const pool = parsers.filter(
        (p) =>
          (!kindFormats || kindFormats.includes(p.format)) &&
          (!givenAccount || req.bank !== undefined || p.generic === true || p.institution === givenAccount.institution),
      );
      const resolution = resolveParser(input, { bank: req.bank, format: req.format }, pool);
      if (resolution.kind === 'needs_bank') {
        // A PDF that no format fits confidently, and no bank named: likely not a statement at all (a bill, a receipt, a slip).
        const unsure = req.bank === undefined && req.format === undefined && resolution.candidates.every((c) => c.confidence < MIN_CONFIDENCE);
        if (unsure && input.pdf) return pdfToRead(input.pdf.lines.map((l) => l.text), resolution.candidates);
        return {
          status: 'needs_bank',
          message:
            resolution.candidates.length === 0
              ? `No parser recognises this file. Supported: ${supportedList()}. ${unrecognisedHint(input.filename)}`
              : 'More than one format fits, or none fits confidently. Call again with `bank` and `format`.',
          candidates: resolution.candidates,
        };
      }
      const parser = resolution.parser;
      let parsed: ParseResult;
      try {
        // Rule 8: no full account/card number survives into storage, dedup keys or tool output.
        // Size bounds before anything is keyed or stored: the file is untrusted input.
        parsed = boundParseResult(maskParseResult(parser.parse(input)));
      } catch (err) {
        // A parser refuses a whole file only for a structural reason; say which.
        throw new IngestError(`${parser.id} could not read ${basename(input.filename)}: ${err instanceof Error ? err.message : String(err)}`);
      }

      // Every row failed: storing an empty batch would record the file's hash, so the same file would
      // answer "already_ingested" even after an upgrade that can read it. Nothing is stored. (A statement
      // with no transactions has no failed rows either and is stored: it still covers its period.)
      if (parsed.rows.length === 0 && parsed.failedRows.length > 0) {
        const reasons = [...new Set(parsed.failedRows.map((f) => f.reason.replace(/"(?:[^"\\]|\\.)*"/g, '(text withheld)')))].slice(0, 3);
        throw new IngestError(
          `${parser.id} could not read any row of ${basename(input.filename)} (${String(parsed.failedRows.length)} failed; for example: ${reasons.join('; ')}). Nothing was stored, so the file can be ingested again once it is readable (another bank or format?).`,
        );
      }

      // A statement holds no transactions after the day it was downloaded. A later date means one was misread
      // (day and month swapped, a two-digit year) and, stored, it would stretch the period over months that have not
      // happened, so coverage would hide their gaps. One day of slack: the bank's clock may be a time zone ahead.
      const latestAllowed = addDays(localDate(ctx.clock()), 1);
      const future = parsed.rows.filter((r) => r.txnDate > latestAllowed || (r.postedDate !== undefined && r.postedDate > latestAllowed));
      if (future.length > 0) {
        const first = future[0];
        const when = first ? (first.txnDate > latestAllowed ? first.txnDate : (first.postedDate ?? first.txnDate)) : '';
        throw new IngestError(
          `${String(future.length)} row(s) of ${basename(input.filename)} are dated after today (${localDate(ctx.clock())}), for example ${when}` +
            `${first?.line !== undefined ? ` on line ${String(first.line)}` : ''}. A statement holds no future transactions, so a date was ` +
            'probably misread (day and month swapped?). Nothing was stored.',
        );
      }

      // The same for the period a header states (OFX DTEND, a PDF's "statement period"): an end after today would make
      // coverage claim months that have not happened. Rows are already checked, so the period ends at today or its last row.
      if (parsed.period && parsed.period.to > latestAllowed) {
        const today = localDate(ctx.clock());
        if (parsed.period.from > latestAllowed) {
          throw new IngestError(
            `${basename(input.filename)} states a period from ${parsed.period.from}, after today (${today}); a date was probably misread. Nothing was stored.`,
          );
        }
        const lastRow = parsed.rows.reduce((m, r) => maxDate(m, r.txnDate), today);
        parsed.warnings.push({
          code: 'period_end_after_today',
          message: `the file states a period ending ${parsed.period.to}, after today (${today}); it is stored as ending ${lastRow}, so coverage does not claim days that have not happened.`,
        });
        parsed.period = { from: parsed.period.from, to: lastRow };
      }

      // 3. Account. The file's own word on its bank comes first, then the caller's, then the account it is put in.
      const unnamed = parsed.accountHint.institution === 'Other';
      const bank = unnamed ? (req.bank ?? givenAccount?.institution ?? 'Other') : parsed.accountHint.institution;
      if (unnamed && (bank !== 'Other' || givenAccount)) {
        parsed.accountHint.institution = bank;
        parsed.warnings = parsed.warnings.filter((w) => w.code !== 'institution_unknown');
      }
      const fileMask = parsed.accountHint.mask;
      let accountId = req.accountId ?? makeAccountId(parsed.accountHint.institution, parsed.accountHint.kind, fileMask);
      let known = getAccount(ctx.db, accountId);
      if (!known && req.accountId === undefined) {
        const numbered = accountsOfNumber(ctx.db, parsed.accountHint);
        const byHand = handEnteredMatches(ctx.db, parsed.accountHint);
        const candidates = [...byHand, ...numbered.filter((a) => !byHand.some((b) => b.account_id === a.account_id))];
        // Same bank, kind and last 4 digits: the account the user described, or one this account's files already feed.
        const ofKind = numbered.filter((a) => a.kind === parsed.accountHint.kind);
        const exact = ofKind.length > 0 ? ofKind : fileMask === undefined ? [] : byHand.filter((c) => c.mask === fileMask);
        if (exact.length === 1 && exact[0]) {
          known = exact[0];
          accountId = known.account_id;
        } else if (candidates.length > 0) {
          return {
            status: 'account_unclear',
            message:
              'This file would open a new account, but candidate_accounts may be the same one (entered by hand with no statement yet, or with the same last 4 digits), and the file does not say. Nothing was written. Call again with account_id set to one of candidate_accounts, or to new_account_id if it is a different account; storing the same account twice would count its balance twice.',
            candidate_accounts: candidates.map(toCandidate),
            new_account_id: accountId,
          };
        }
      }
      if (known && !sameKind(known.kind, parsed.accountHint.kind)) {
        throw new IngestError(`account ${accountId} is a ${known.kind} account but this file is a ${parsed.accountHint.kind} statement`);
      }

      if (req.replaceBatchId !== undefined) {
        const target = getBatch(ctx.db, req.replaceBatchId);
        if (!target) throw new IngestError(`replace_batch_id ${req.replaceBatchId} does not exist`);
        if (target.account_id !== accountId) {
          throw new IngestError(`replace_batch_id ${req.replaceBatchId} belongs to ${target.account_id}, not ${accountId}`);
        }
        // Replacing deletes the target's transactions; a file covering other dates is not its replacement (a wrong
        // batch id), and storing it would lose them with nothing in their place.
        const tFrom = target.period_from;
        const tTo = target.period_to;
        if (tFrom !== null && tTo !== null && (!parsed.period || parsed.period.to < tFrom || parsed.period.from > tTo)) {
          const covers = parsed.period ? `${parsed.period.from} to ${parsed.period.to}` : 'no dates';
          throw new IngestError(
            `replace_batch_id ${req.replaceBatchId} covers ${tFrom} to ${tTo}, and this file covers ${covers}; they do not overlap, so it is not a replacement and replacing would delete that batch's transactions with nothing in their place. Nothing was changed. Ingest it without replace_batch_id, or pass the id of the batch it replaces.`,
          );
        }
      }

      // 4. Overlap guard (doc 02 "Period overlap", doc 03 "Known limitation").
      let keys = naturalKeys(parsed.rows);
      // Position in the file → id of the stored transaction it is.
      let already = new Map<number, string>();
      const warnings: ParserWarning[] = [...parsed.warnings];
      if (known && fileMask !== undefined && known.mask !== null && known.mask !== fileMask) {
        // Not refused: a replaced card keeps its account and gets a new number.
        warnings.push({
          code: 'account_number_differs',
          message: `this file is for an account ending ${fileMask}, and ${accountId} ends ${known.mask}: a replaced card, or another account's file.`,
        });
      }
      const closed = known?.closed_date;
      if (closed && parsed.rows.some((r) => r.txnDate > closed)) {
        warnings.push({
          code: 'rows_after_closed_date',
          message: `this file holds transactions after ${closed}, the date on file for the closing of ${accountId}; net worth leaves the account out from that date. The date may be wrong, or the file another account's.`,
        });
      }

      if (parsed.period) {
        const overlapping = findOverlappingBatches(ctx.db, accountId, parsed.period.from, parsed.period.to).filter(
          (b) => b.batch_id !== req.replaceBatchId,
        );
        if (overlapping.length > 0) {
          const info = overlapping.map(toOverlapInfo);
          if (parsed.periodSource === 'statement') {
            return {
              status: 'period_overlap',
              account_id: accountId,
              period: parsed.period,
              overlapping_batches: info,
              message: 'This statement covers dates already stored. Nothing was written. To replace a stored batch, call again with replace_batch_id.',
            };
          }
          // Date-range export: within each stored batch's overlap with this file,
          // the rows must match exactly. Compared per batch, so a gap between two
          // stored batches is not mistaken for missing rows.
          const period = parsed.period;
          const windows: DateRange[] = overlapping.map((b) => ({
            from: maxDate(period.from, b.period_from ?? period.from),
            to: minDate(period.to, b.period_to ?? period.to),
          }));
          const inWindow = (d: string): boolean => windows.some((w) => d >= w.from && d <= w.to);
          const stored = new Map(windows.flatMap((w) => [...naturalKeysInRange(ctx.db, accountId, w.from, w.to, req.replaceBatchId)]));
          const inFile = new Set(parsed.rows.flatMap((r, i) => (inWindow(r.txnDate) ? [keys[i] ?? ''] : [])));
          const overlap: DateRange = { from: minDate(...windows.map((w) => w.from)), to: maxDate(...windows.map((w) => w.to)) };
          const onlyInFile = [...inFile].filter((k) => !stored.has(k)).length;
          const onlyStored = [...stored.keys()].filter((k) => !inFile.has(k)).length;
          const continues = continuesStoredBatches(ctx.db, parsed, overlapping);
          const matches = onlyInFile === 0 && onlyStored === 0;
          const carriesOnFrom = matches && !continues ? overlapping.filter((b) => continuesStoredBatches(ctx.db, parsed, [b])) : [];
          // Days that differ, or look-alikes the dates cannot settle: the running balance may say which rows are stored.
          const aligned = !continues && (!matches || carriesOnFrom.length > 0) ? alignWithStored(ctx.db, parsed, overlapping) : null;
          if (aligned) {
            already = aligned;
            const taken = naturalKeysInRange(ctx.db, accountId, period.from, period.to, req.replaceBatchId);
            const fresh = parsed.rows.flatMap((_r, i) => (aligned.has(i) ? [] : [i]));
            const freshKeys = naturalKeys(fresh.flatMap((i) => parsed.rows[i] ?? []), taken);
            keys = parsed.rows.map(() => '');
            fresh.forEach((i, k) => (keys[i] = freshKeys[k] ?? ''));
            warnings.push({
              code: DEDUPLICATED,
              message: `${String(aligned.size)} of the file's rows were already stored and were skipped. The files were cut in the middle of shared days (${overlap.from} to ${overlap.to}), so the running balance was used to tell which rows both hold.`,
            });
          } else if (carriesOnFrom.length > 0) {
            // One stored file ends where this one starts (by balance), so a purchase that looks the same in both was
            // made twice; another file shares rows with it. Skipping the look-alikes would lose one, so it is refused.
            return {
              status: 'period_overlap',
              account_id: accountId,
              period: parsed.period,
              overlapping_batches: info,
              message:
                `By its balance this file carries on exactly from ${carriesOnFrom.map((b) => b.batch_id).join(', ')}, so a same-day purchase that looks identical in both was made twice, but it also overlaps ` +
                `${overlapping.filter((b) => !carriesOnFrom.includes(b)).map((b) => b.batch_id).join(', ')}. Nothing was written. Replace the overlapped batch with this file (replace_batch_id) if this file covers all its dates.`,
            };
          } else if (matches && !continues) {
            already = new Map(keys.flatMap((k, i) => { const id = stored.get(k); return id === undefined ? [] : [[i, id]]; }));
            warnings.push({
              code: DEDUPLICATED,
              message: `${inFile.size} rows from ${overlap.from} to ${overlap.to} were already stored and were skipped.`,
            });
          } else if (continues) {
            keys = naturalKeys(parsed.rows, naturalKeysInRange(ctx.db, accountId, period.from, period.to, req.replaceBatchId));
            warnings.push({
              code: 'continues_stored_statement',
              message: `This file shares dates with a stored one (${overlap.from} to ${overlap.to}), but its balance carries on exactly from it, so these are different transactions (bought in one statement cycle, posted in the next). All were stored.`,
            });
          } else {
            const candidates = req.accountId === undefined ? handEnteredMatches(ctx.db, parsed.accountHint) : [];
            return {
              status: 'period_overlap',
              ...(candidates.length > 0 ? { candidate_accounts: candidates.map(toCandidate) } : {}),
              account_id: accountId,
              period: parsed.period,
              overlapping_batches: info,
              comparison: { overlap, rows_only_in_file: onlyInFile, rows_only_stored: onlyStored },
              message:
                'This export overlaps stored data and the overlapping dates do not match row for row. Nothing was written. To replace a stored batch, call again with replace_batch_id. If this file is a different account (one without an account number in its export), call again with account_id set to a new id instead: replace_batch_id would delete the stored batch.',
            };
          }
        }
      }

      // 4b. The same account stored under another id (another format of the same download)?
      if (req.allowMatchingAccount !== true) {
        const fresh = parsed.rows.filter((_r, i) => !already.has(i));
        const match = findMatchingAccount(ctx.db, accountId, fresh);
        if (match) {
          return {
            status: 'matches_other_account',
            account_id: accountId,
            ...match,
            message:
              `${String(match.matching_rows)} of the file's ${String(match.compared_rows)} new rows have the same amounts and dates (within ${String(MATCH_WINDOW_DAYS)} days) as rows already stored in ${match.other_account_id}: probably the same account downloaded in another format, which would count every row twice. Nothing was written. If it really is a different account, call again with allow_matching_account: true.`,
          };
        }
      }

      // 5. Reconciliation: opening + Σ amounts === closing (doc 04 §2).
      const total = sumCents(parsed.rows.map((r) => r.amountCents));
      // null = the format carries no opening balance (OFX), so the check is not possible: reported, not flagged.
      const reconciles: boolean | null =
        parsed.reconciliation === 'not_possible'
          ? null
          : parsed.openingBalanceCents !== null && parsed.closingBalanceCents !== null && parsed.openingBalanceCents + total === parsed.closingBalanceCents;
      if (reconciles === null) {
        warnings.push({
          code: 'reconciliation_not_possible',
          message: parsed.closingBalanceCents === null
              ? 'This file gives no opening and closing balance, so opening + transactions = closing cannot be checked. A missed or duplicated row would not be detected.'
              : 'This format gives a closing balance but no opening balance, so opening + transactions = closing cannot be checked on this file alone. Once the statement before it is stored, a missed or duplicated row shows as a balance_break.',
        });
      } else if (!reconciles) {
        warnings.push({
          code: 'balance_does_not_reconcile',
          message: 'opening balance + sum of transactions does not equal the closing balance. Totals that include this batch are unreliable.',
        });
      }

      // 6. Store everything in one transaction.
      const batchId = `b_${hash.slice(0, 16)}`;
      let inserted = 0;
      let skipped = 0;
      let uncategorized = 0;

      ctx.db.transaction(() => {
        if (req.replaceBatchId !== undefined) deleteBatch(ctx.db, req.replaceBatchId);
        const hint = parsed.accountHint;
        ensureAccount(ctx.db, ctx.clock, { accountId, institution: hint.institution, kind: hint.kind, mask: hint.mask ?? null });
        // An account entered by hand without its last 4 digits gets them from its statement.
        if (hint.mask !== undefined) ctx.db.prepare(`UPDATE accounts SET mask = ? WHERE account_id = ? AND mask IS NULL`).run(hint.mask, accountId);
        // One opened by a file that named no bank takes the name from the first file that does.
        if (parser.generic === true) ctx.db.prepare(`UPDATE accounts SET institution = ? WHERE account_id = ? AND institution = 'Other'`).run(hint.institution, accountId);

        const batch: BatchRow = {
          batch_id: batchId,
          account_id: accountId,
          // Rule 8: bank downloads are often named with the account number; the stored path keeps its last 4 only.
          source_path: maskLongNumbers(display),
          source_sha256: hash,
          parser_id: `${parser.id}@${parser.version}`,
          parser_version: parser.version,
          period_from: parsed.period?.from ?? null,
          period_to: parsed.period?.to ?? null,
          period_source: parsed.periodSource,
          opening_balance_cents: parsed.openingBalanceCents,
          closing_balance_cents: parsed.closingBalanceCents,
          balance_reconciles: reconciles === null ? null : reconciles ? 1 : 0,
          rows_parsed: parsed.rows.length,
          rows_inserted: 0,
          rows_failed: parsed.failedRows.length,
          warnings_json: JSON.stringify(warnings),
          failed_rows_json: JSON.stringify(parsed.failedRows.slice(0, MAX_FAILED_ROWS_KEPT)),
          ingested_at: ctx.clock(),
        };
        insertBatch(ctx.db, batch);
        for (const page of src.hashes.slice(1)) insertBatchPage(ctx.db, page, batchId);

        parsed.rows.forEach((row, i) => {
          const nk = keys[i] ?? '';
          const storedId = already.get(i);
          if (storedId !== undefined) {
            insertSharedRow(ctx.db, batchId, storedId);
            skipped++;
            return;
          }
          const id = `t_${sha256(`${accountId}|${nk}`).slice(0, 20)}`;
          const e = enrich(row.rawDescription, id);
          const ok = insertTransaction(ctx.db, {
            id,
            account_id: accountId,
            batch_id: batchId,
            txn_date: row.txnDate,
            posted_date: row.postedDate ?? null,
            amount_cents: row.amountCents,
            raw_description: row.rawDescription,
            natural_key: nk,
            ...e,
          });
          if (ok) {
            inserted++;
            if (e.category === null) uncategorized++;
          } else {
            insertSharedRow(ctx.db, batchId, id);
            skipped++;
          }
        });
        updateBatchCounts(ctx.db, batchId, inserted);

        if (parsed.balanceAsOf) {
          const today = localDate(ctx.clock());
          upsertStatementBalance(ctx.db, accountId, parsed.balanceAsOf.date > today ? today : parsed.balanceAsOf.date, parsed.balanceAsOf.cents, batchId);
        }
        if (parsed.period && parsed.closingBalanceCents !== null) {
          upsertStatementBalance(ctx.db, accountId, parsed.period.to, parsed.closingBalanceCents, batchId);
          if (reconciles === true) {
            for (const m of monthEndBalances(parsed.period, parsed.closingBalanceCents, parsed.rows)) {
              upsertStatementBalance(ctx.db, accountId, m.date, m.balanceCents, batchId, 'statement_month_end');
            }
          }
        }
      }).immediate();

      // A replaced batch may have unpaired rows in other accounts: rebuild their
      // rule-derived state before pairing again.
      if (req.replaceBatchId !== undefined && enricher === undefined) recategorizeAll(ctx.db, { dryRun: false });
      const transfers: TransferReport = enricher === undefined ? detectTransfers(ctx.db) : { paired: 0, ambiguous: 0 };
      if (enricher === undefined) refreshRecurring(ctx.db, ctx.clock);

      // Does this batch's balance continue from the one before it, and into the one after?
      // Reported here and by get_coverage_gaps / coverage_warning; not stored, since it depends on other batches.
      const breaks = findBalanceBreaks(ctx.db, { accountIds: [accountId] }).filter((b) => b.earlier_batch_id === batchId || b.later_batch_id === batchId);
      const breakWarnings: ParserWarning[] = breaks.map((b) => ({
        code: 'balance_break',
        message: `The closing balance of ${b.earlier_batch_id} (${b.between.from}) and the opening balance of ${b.later_batch_id} (${b.between.to}) differ by ${String(b.difference_cents)} cents: transactions between them are missing, or one of the files is another account.`,
      }));

      return {
        status: 'ok',
        batch_id: batchId,
        account_id: accountId,
        period: parsed.period,
        period_source: parsed.periodSource,
        transactions_parsed: parsed.rows.length,
        transactions_inserted: inserted,
        transactions_skipped_duplicate: skipped,
        transactions_failed: parsed.failedRows.length,
        opening_balance_cents: parsed.openingBalanceCents,
        closing_balance_cents: parsed.closingBalanceCents,
        balance_reconciles: reconciles,
        uncategorized_count: uncategorized,
        transfers_paired: transfers.paired,
        transfers_ambiguous: transfers.ambiguous,
        replaced_batch_id: req.replaceBatchId ?? null,
        warnings: [...warnings, ...breakWarnings],
      };
    })
    .immediate();
}

function toOverlapInfo(b: BatchRow): OverlapInfo {
  return { batch_id: b.batch_id, period: { from: b.period_from ?? '', to: b.period_to ?? '' }, source_path: b.source_path };
}

const maxDate = (...ds: string[]): string => ds.reduce((a, b) => (b > a ? b : a));
const minDate = (...ds: string[]): string => ds.reduce((a, b) => (b < a ? b : a));
