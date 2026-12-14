import type { PdfLayout } from './pdf/layout.js';
/** The parser contract (doc 04 §1). Every parser implements StatementParser. */
import type { AccountKind, DateRange, Institution, IsoDate, PeriodSource, StatementFormat } from '../types.js';

/** Bytes a parser's detect() reads from the start of a file. */
export const SNIFF_BYTES = 4096; // not-a-figure: byte count, not money

/** Largest file the server reads (50 MiB). Real statements are kilobytes; this keeps a stray huge file from exhausting memory. */
export const MAX_STATEMENT_BYTES = 50 * 1024 * 1024; // not-a-figure: byte count, not money

export interface ParserInput {
  bytes: Buffer;
  filename: string;
  /** Text layer of a PDF, grouped into lines (src/ingest/pdf/layout.ts); set by the pipeline before detection. */
  pdf?: PdfLayout;
}

export interface DetectionResult {
  /** 0..1. Below 0.6 the pipeline asks the user instead of guessing. */
  confidence: number;
  reason: string;
}

export interface ParsedRow {
  txnDate: IsoDate;
  postedDate?: IsoDate;
  /** NEGATIVE = money out, normalized by the parser. Integer cents. */
  amountCents: number;
  rawDescription: string;
  /** Running balance after this row, when the format has one. Used for per-row checks only. */
  balanceCents?: number;
  /** 1-based line in the source file, for warnings. */
  line?: number;
}

export interface FailedRow {
  line: number;
  raw: string;
  reason: string;
}

export interface ParserWarning {
  code: string;
  message: string;
  line?: number;
}

export interface ParseResult {
  accountHint: {
    institution: Institution;
    kind: AccountKind;
    /** Last 4 digits ONLY (CLAUDE.md rule 8). */
    mask?: string;
  };
  period: DateRange | null;
  periodSource: PeriodSource;
  openingBalanceCents: number | null;
  closingBalanceCents: number | null;
  /** A balance the file states for a day other than its last one (OFX gives the balance at download). Stored under its own date. */
  balanceAsOf?: { date: IsoDate; cents: number };
  rows: ParsedRow[];
  failedRows: FailedRow[];
  warnings: ParserWarning[];
  /** 'not_possible' when the format has no opening balance (OFX): the pipeline reports it instead of flagging a failure. */
  reconciliation?: 'not_possible';
}

export interface StatementParser {
  readonly id: string;
  /** Bump on ANY behaviour change, and update the golden files in the same commit. */
  readonly version: number;
  readonly institution: Institution;
  readonly format: StatementFormat;
  /** True for a format any institution can produce (OFX): a named bank does not rule it out. */
  readonly generic?: boolean;
  /** Cheap check; must not do a full parse. */
  detect(input: ParserInput): DetectionResult;
  /** Pure: same bytes in, same result out. Never touches the database. */
  parse(input: ParserInput): ParseResult;
}
