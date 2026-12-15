import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { localDate } from '../../ingest/dates.js';
import { plainCents } from '../../money.js';
import { showPath } from '../../show-path.js';
import { defineTool, ToolError } from '../tool.js';
import { coverageWarning, SENSITIVE_SQL, TXN_FROM } from './shared.js';
import { rowsNotSearched, transactionFilterInput, transactionWhere } from './transactions.js';

/** Rows per file: years of every account is a few tens of thousands; more means a filter was left out. */
const MAX_EXPORT_ROWS = 200_000; // not-a-figure: rows per file

/** Excel and others run a cell starting with one of these as a formula; statement text is never trusted. */
const FORMULA_START = /^[=+\-@\t\r]/;

const COLUMNS = ['date', 'posted_date', 'account_id', 'amount', 'merchant', 'category', 'parent_category', 'description', 'is_transfer', 'redacted', 'transaction_id'] as const;

/** One CSV field: a text cell that would start a formula gets a leading apostrophe, and any field with a comma, quote or line break is quoted. */
function cell(value: string, text: boolean): string {
  const safe = text && FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

interface Row {
  id: string;
  account_id: string;
  txn_date: string;
  posted_date: string | null;
  amount_cents: number;
  raw_description: string;
  merchant: string | null;
  category: string | null;
  parent: string | null;
  is_transfer: number;
  sensitive: number;
}

export const exportTransactionsTool = defineTool({
  name: 'export_transactions',
  writesFile: true,
  description:
    'Writes the transactions matching the filters (the same as query_transactions) to a new CSV file in the data ' +
    "folder's exports folder, oldest first, for a spreadsheet; returns its path and row count, not the rows. Health rows " +
    'have merchant and description blank unless include_sensitive_detail is true. Amounts are dollars, money out negative.',
  inputSchema: transactionFilterInput,
  handler: (ctx, a) => {
    const { w, notSearched, redactAll } = transactionWhere(ctx, a);
    const count = ctx.db.prepare(`SELECT COUNT(*) ${TXN_FROM} ${w.toSql()}`).pluck().get(...w.params) as number;
    if (count > MAX_EXPORT_ROWS) throw new ToolError(`${String(count)} transactions match, more than one file holds (${String(MAX_EXPORT_ROWS)}); narrow it with from and to. Nothing was written.`);
    const base = { rows: count, ...rowsNotSearched(notSearched, redactAll), coverage_warning: coverageWarning(ctx, a.from, a.to, a.account_ids) };
    if (count === 0) return { file: null, ...base };

    const rows = ctx.db
      .prepare(
        `SELECT t.id, t.account_id, t.txn_date, t.posted_date, t.amount_cents, t.raw_description, t.merchant, t.category, c.parent,
                t.is_transfer, ${SENSITIVE_SQL} AS sensitive
         ${TXN_FROM} ${w.toSql()} ORDER BY t.txn_date, t.id`,
      )
      .all(...w.params) as Row[];
    let redacted = 0;
    const lines = rows.map((r) => {
      const hideSensitive = r.sensitive === 1 && !a.include_sensitive_detail;
      const hide = hideSensitive || redactAll;
      if (hide) redacted++;
      const text = (v: string | null): string => cell(v ?? '', true);
      return [
        r.txn_date,
        r.posted_date !== null && r.posted_date !== r.txn_date ? r.posted_date : '',
        text(r.account_id),
        plainCents(r.amount_cents),
        text(hide ? null : r.merchant),
        text(hideSensitive ? (r.parent ?? r.category) : r.category),
        text(hideSensitive ? null : r.parent),
        text(hide ? null : r.raw_description),
        r.is_transfer === 1 ? 'yes' : '',
        hide ? 'yes' : '',
        r.id,
      ].join(',');
    });
    // A byte order mark and CRLF: what Excel needs to read accents and line ends correctly.
    const content = `\uFEFF${[COLUMNS.join(','), ...lines].join('\r\n')}\r\n`;

    const dir = join(ctx.config.filesDir, 'exports');
    mkdirSync(dir, { recursive: true });
    const day = localDate(ctx.clock());
    // A new file each time ('wx' never overwrites): an earlier export may be open in a spreadsheet.
    for (let n = 1; ; n++) {
      const file = join(dir, n === 1 ? `transactions-${day}.csv` : `transactions-${day}-${String(n)}.csv`);
      try {
        writeFileSync(file, content, { flag: 'wx' });
      } catch (err) {
        if ((err as { code?: unknown }).code === 'EEXIST') continue;
        throw err;
      }
      return {
        file: showPath(file),
        ...base,
        first_date: rows[0]?.txn_date ?? null,
        last_date: rows[rows.length - 1]?.txn_date ?? null,
        columns: COLUMNS,
        ...(redacted > 0 ? { redacted_rows: redacted } : {}),
      };
    }
  },
});
