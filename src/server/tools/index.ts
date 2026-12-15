import type { ToolDef } from '../tool.js';
import { listAccountsTool } from './accounts.js';
import { findAnomaliesTool, getBalanceHistoryTool, getCashFlowTool, getCoverageGapsTool, getRecurringChargesTool } from './analysis.js';
import { getUncategorizedTool, recategorizeTool, removeCategoryRuleTool, setCategoryRuleTool } from './categorization.js';
import { getBillsTool } from './bills.js';
import { upsertAccountFactsTool } from './facts.js';
import { getIncomeAndTaxSummaryTool, recordIncomeSlipTool, removeIncomeSlipTool } from './income.js';
import { getMortgageSummaryTool, projectMortgageTool } from './mortgage.js';
import { getNetWorthTool } from './networth.js';
import { estimateTaxTool, listPotentialDeductionsTool } from './tax.js';
import { getRegisteredRoomTool, getRespStatusTool } from './registered.js';
import { getIngestReportTool, ingestStatementTool, listPendingStatementsTool } from './ingestion.js';
import { listCategoriesTool } from './list-categories.js';
import { removeStoredDataTool } from './remove-stored-data.js';
import { getSpendingSummaryTool, queryTransactionsTool } from './transactions.js';
import { exportTransactionsTool } from './export.js';

const tools = [
  // A. Ingestion
  listPendingStatementsTool,
  ingestStatementTool,
  getIngestReportTool,
  removeStoredDataTool,
  // B. Accounts & balances
  listAccountsTool,
  getBalanceHistoryTool,
  getCoverageGapsTool,
  // C. Transactions & spending
  queryTransactionsTool,
  exportTransactionsTool,
  getSpendingSummaryTool,
  getRecurringChargesTool,
  findAnomaliesTool,
  getCashFlowTool,
  // D. Categorization
  listCategoriesTool,
  getUncategorizedTool,
  setCategoryRuleTool,
  removeCategoryRuleTool,
  recategorizeTool,
  // E. Bills & mortgage
  getMortgageSummaryTool,
  projectMortgageTool,
  getBillsTool,
  // F. Registered accounts & tax
  getRegisteredRoomTool,
  getRespStatusTool,
  estimateTaxTool,
  listPotentialDeductionsTool,
  getIncomeAndTaxSummaryTool,
  // G. Facts the server cannot parse
  upsertAccountFactsTool,
  recordIncomeSlipTool,
  removeIncomeSlipTool,
  // H. Net worth
  getNetWorthTool,
];

/** Every tool the server exposes (doc 02). Order is the order clients list them. */
export const ALL_TOOLS: readonly ToolDef[] = tools as unknown as readonly ToolDef[];
