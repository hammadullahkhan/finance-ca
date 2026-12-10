/** The parser contract (doc 04 §1). Every parser implements StatementParser. */
import type { AccountKind, DateRange, Institution, IsoDate, PeriodSource, StatementFormat } from '../types.js';

export interface ParserInput {
  bytes: Buffer;
  filename: string;
  /** Pre-extracted text layer, for PDFs. */
  text?: string;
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
  rows: ParsedRow[];
  failedRows: FailedRow[];
  warnings: ParserWarning[];
}

export interface StatementParser {
  readonly id: string;
  /** Bump on ANY behaviour change, and update the golden files in the same commit. */
  readonly version: number;
  readonly institution: Institution;
  readonly format: StatementFormat;
  /** Cheap check; must not do a full parse. */
  detect(input: ParserInput): DetectionResult;
  /** Pure: same bytes in, same result out. Never touches the database. */
  parse(input: ParserInput): ParseResult;
}
