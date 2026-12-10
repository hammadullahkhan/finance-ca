import type { ToolDef } from '../tool.js';
import { listAccountsTool } from './accounts.js';
import { getIngestReportTool, ingestStatementTool, listPendingStatementsTool } from './ingestion.js';
import { listCategoriesTool } from './list-categories.js';
import { getSpendingSummaryTool, queryTransactionsTool } from './transactions.js';

const tools = [
  // A. Ingestion
  listPendingStatementsTool,
  ingestStatementTool,
  getIngestReportTool,
  // B. Accounts & balances
  listAccountsTool,
  // C. Transactions & spending
  queryTransactionsTool,
  getSpendingSummaryTool,
  // D. Categorization
  listCategoriesTool,
];

/** Every tool the server exposes (doc 02). Order is the order clients list them. */
export const ALL_TOOLS: readonly ToolDef[] = tools as unknown as readonly ToolDef[];
