import { z } from 'zod';
import { deleteDocument, forgetDocumentFiles, getDocument } from '../../facts/documents.js';
import { refreshRecurring } from '../../analysis/recurring.js';
import { recategorizeAll } from '../../categorize/recategorize.js';
import { detectTransfers } from '../../categorize/transfers.js';
import type { DB } from '../../store/db.js';
import { getAccount } from '../../store/repositories/accounts.js';
import { deleteBatch, getBatch, rowsOtherBatchesHold } from '../../store/repositories/batches.js';
import { defineTool, ToolError } from '../tool.js';
import { idInput } from './shared.js';

interface Removal {
  account_id: string;
  statements: { batch_id: string; source_path: string; period: { from: string; to: string } | null }[];
  transactions_removed: number;
  /** Rows another stored statement of the account also holds: they stay, under that statement. */
  transactions_kept: number;
  stated_balances_removed: number;
  facts_removed: string[];
  beneficiaries_removed: number;
  account_removed: boolean;
}

const count = (db: DB, sql: string, ...params: string[]): number => db.prepare(sql).pluck().get(...params) as number;

function planBatch(db: DB, batchId: string): Removal {
  const b = getBatch(db, batchId);
  if (!b) throw new ToolError(`no batch ${batchId}; list_accounts shows the accounts, and ingest_statement or get_ingest_report names the batch of a file`);
  const kept = rowsOtherBatchesHold(db, batchId).length;
  return {
    account_id: b.account_id,
    statements: [{ batch_id: b.batch_id, source_path: b.source_path, period: b.period_from !== null && b.period_to !== null ? { from: b.period_from, to: b.period_to } : null }],
    transactions_removed: count(db, `SELECT COUNT(*) FROM transactions WHERE batch_id = ?`, batchId) - kept,
    transactions_kept: kept,
    stated_balances_removed: 0,
    facts_removed: [],
    beneficiaries_removed: 0,
    account_removed: false,
  };
}

function planAccount(db: DB, accountId: string): Removal {
  if (!getAccount(db, accountId)) throw new ToolError(`unknown account ${accountId}; list_accounts shows the ids`);
  const batches = db.prepare(`SELECT batch_id, source_path, period_from, period_to FROM ingest_batches WHERE account_id = ? ORDER BY period_from, batch_id`).all(accountId) as {
    batch_id: string;
    source_path: string;
    period_from: string | null;
    period_to: string | null;
  }[];
  return {
    account_id: accountId,
    statements: batches.map((b) => ({ batch_id: b.batch_id, source_path: b.source_path, period: b.period_from !== null && b.period_to !== null ? { from: b.period_from, to: b.period_to } : null })),
    transactions_removed: count(db, `SELECT COUNT(*) FROM transactions WHERE account_id = ?`, accountId),
    transactions_kept: 0,
    stated_balances_removed: count(db, `SELECT COUNT(*) FROM balances WHERE account_id = ? AND source = 'user_stated'`, accountId),
    facts_removed: db.prepare(`SELECT fact_key FROM account_facts WHERE account_id = ? ORDER BY fact_key`).pluck().all(accountId) as string[],
    beneficiaries_removed: count(db, `SELECT COUNT(*) FROM resp_beneficiaries WHERE account_id = ?`, accountId),
    account_removed: true,
  };
}

export const removeStoredDataTool = defineTool({
  name: 'remove_stored_data',
  writes: true,
  description:
    'Removes one ingested statement (batch_id), one receipt or bill (document_id) or one whole account (account_id): a file that is someone else\'s or went ' +
    'into the wrong account, or an account entered by mistake. Give exactly one. dry_run (default true) only returns what ' +
    'would go. Removing an account also removes its stated balances, facts and beneficiaries, which no file can restore. ' +
    'Files on disk are never touched and can be ingested again. An account closed or paid off is not a mistake: set its ' +
    'closed_date fact instead, which keeps its history.',
  inputSchema: {
    batch_id: idInput.optional().describe('The statement to remove (from ingest_statement or a coverage_warning).'),
    account_id: idInput.optional().describe('The account to remove, with everything stored for it.'),
    document_id: idInput.optional().describe('A receipt or bill stored with ingest_statement document.'),
    dry_run: z.boolean().default(true),
  },
  handler: (ctx, a) => {
    if ([a.batch_id, a.account_id, a.document_id].filter((x) => x !== undefined).length !== 1) throw new ToolError('give exactly one of batch_id, account_id and document_id');
    if (a.document_id !== undefined) {
      const d = getDocument(ctx.db, a.document_id);
      if (!d) throw new ToolError(`no document ${a.document_id}`);
      if (!a.dry_run) deleteDocument(ctx.db, d.document_id);
      return { dry_run: a.dry_run, removed: !a.dry_run, document: d };
    }
    const db = ctx.db;
    const removal = db
      .transaction((): Removal => {
        const plan = a.batch_id !== undefined ? planBatch(db, a.batch_id) : planAccount(db, a.account_id ?? '');
        if (a.dry_run) return plan;
        for (const s of plan.statements) deleteBatch(db, s.batch_id);
        if (plan.account_removed) {
          for (const table of ['balances', 'account_facts', 'resp_beneficiaries', 'accounts']) db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).run(plan.account_id);
          forgetDocumentFiles(db, `account_facts:${plan.account_id}`);
        }
        // Transfers paired with the removed rows, and recurring charges that counted them, are worked out again.
        recategorizeAll(db, { dryRun: false });
        detectTransfers(db);
        refreshRecurring(db, ctx.clock);
        return plan;
      })
      .immediate();
    return { dry_run: a.dry_run, removed: !a.dry_run, ...removal };
  },
});
