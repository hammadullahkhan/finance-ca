/**
 * Receipts and bills the assistant read (doc 02 `ingest_statement` `document`), and the files stored as something other
 * than a statement: a T4, a notice of assessment, a receipt. A file recorded here is no longer waiting in the inbox.
 */
import { sha256 } from '../ingest/natural-key.js';
import type { DB } from '../store/db.js';

export type DocumentKind = 'receipt' | 'bill';

export interface StoredDocument {
  document_id: string;
  kind: DocumentKind;
  doc_date: string;
  payee: string;
  /** What the receipt or bill says was paid or is due: positive, as printed. */
  amount_cents: number;
  category: string | null;
  due_date: string | null;
  source_path: string | null;
  created_at: string;
}

/** The same receipt recorded twice is one: its id comes from what it says, not from when it was recorded. */
export const documentId = (kind: DocumentKind, date: string, payee: string, amountCents: number): string =>
  `d_${sha256(`${kind}|${date}|${payee.trim().toLowerCase()}|${String(amountCents)}`).slice(0, 16)}`;

export function putDocument(db: DB, d: StoredDocument): void {
  db.prepare(
    `INSERT INTO documents (document_id, kind, doc_date, payee, amount_cents, category, due_date, source_path, created_at)
     VALUES (@document_id, @kind, @doc_date, @payee, @amount_cents, @category, @due_date, @source_path, @created_at)
     ON CONFLICT (document_id) DO UPDATE SET category = excluded.category, due_date = excluded.due_date,
       source_path = COALESCE(excluded.source_path, documents.source_path)`,
  ).run(d);
}

export const getDocument = (db: DB, id: string): StoredDocument | undefined =>
  db.prepare(`SELECT * FROM documents WHERE document_id = ?`).get(id) as StoredDocument | undefined;

export function listDocuments(db: DB, kind: DocumentKind, from: string, to: string): StoredDocument[] {
  return db.prepare(`SELECT * FROM documents WHERE kind = ? AND doc_date BETWEEN ? AND ? ORDER BY doc_date, document_id`).all(kind, from, to) as StoredDocument[];
}

export function deleteDocument(db: DB, id: string): void {
  db.prepare(`DELETE FROM document_files WHERE stored_as = ?`).run(`document:${id}`);
  db.prepare(`DELETE FROM documents WHERE document_id = ?`).run(id);
}

/** Records that a file was stored as `storedAs` ("income_slip:…", "account_facts:…", "document:…"). */
export function recordDocumentFile(db: DB, hash: string, storedAs: string, sourcePath: string, now: string): void {
  db.prepare(
    `INSERT INTO document_files (sha256, stored_as, source_path, stored_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (sha256) DO UPDATE SET stored_as = excluded.stored_as, stored_at = excluded.stored_at`,
  ).run(hash, storedAs, sourcePath, now);
}

export const documentFileStored = (db: DB, hash: string): boolean => db.prepare(`SELECT 1 FROM document_files WHERE sha256 = ?`).get(hash) !== undefined;

/** Forgets the files of something removed, so they show as waiting again. */
export function forgetDocumentFiles(db: DB, storedAs: string): void {
  db.prepare(`DELETE FROM document_files WHERE stored_as = ?`).run(storedAs);
}

/**
 * The transaction a receipt or bill was paid by: money out of the same amount, on or after its date and within
 * PAID_WITHIN_DAYS of it (of the due date, for a bill). The earliest such row; null when none is stored.
 */
export const PAID_WITHIN_DAYS = 10;
export function paidBy(db: DB, d: StoredDocument, addDays: (date: string, n: number) => string): { transaction_id: string; date: string } | null {
  const until = addDays(d.due_date !== null && d.due_date > d.doc_date ? d.due_date : d.doc_date, PAID_WITHIN_DAYS);
  // A card swipe can post a day or two before the receipt's printed date.
  const row = db
    .prepare(
      `SELECT id, txn_date FROM transactions WHERE amount_cents = ? AND is_transfer = 0 AND txn_date BETWEEN ? AND ?
       ORDER BY txn_date, id LIMIT 1`,
    )
    .get(-d.amount_cents, addDays(d.doc_date, -2), until) as { id: string; txn_date: string } | undefined;
  return row ? { transaction_id: row.id, date: row.txn_date } : null;
}
