/**
 * Generic OFX / QFX parser (doc 04 §3, task 4.4), any institution, any
 * account kind. Handles OFX 1.x (SGML: closing tags optional) and 2.x (XML).
 *
 * OFX is a published standard, so unlike the bank CSVs this is not from
 * memory. Conventions taken from it:
 *   - TRNAMT is signed from the account holder's side: money out is negative,
 *     which is already our convention (card purchases negative too);
 *   - LEDGERBAL is the closing balance, also signed (a card balance owed is
 *     negative);
 *   - there is no opening balance, so reconciliation is reported as not
 *     possible rather than failed;
 *   - a download is a date-range export: overlapping downloads are
 *     de-duplicated by natural key (period_source derived_from_rows).
 *
 * The account number (ACCTID) is never stored: only its last 4 digits.
 */
import { parseCents } from '../../money.js';
import type { AccountKind, Institution } from '../../types.js';
import { isoDate } from '../dates.js';
import { decodeText } from './shared/decode.js';
import { SNIFF_BYTES, type FailedRow, type ParsedRow, type ParserWarning, type StatementParser } from '../types.js';

/** Value of the first <TAG> in `s`: up to the next tag (SGML) or its closing tag (XML). */
function tag(s: string, name: string): string | undefined {
  const m = new RegExp(`<${name}>([^<]*)`, 'i').exec(s);
  const v = m?.[1]?.trim();
  return v === undefined || v === '' ? undefined : decodeEntities(v);
}

function decodeEntities(v: string): string {
  return v
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

/** Every <NAME>…</NAME> block; in SGML the closing tag of an aggregate is still required by the spec. */
function blocks(s: string, name: string): { body: string; index: number; bodyStart: number }[] {
  const re = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'gi');
  const out: { body: string; index: number; bodyStart: number }[] = [];
  for (let m = re.exec(s); m; m = re.exec(s)) out.push({ body: m[1] ?? '', index: m.index, bodyStart: m.index + name.length + 2 });
  return out;
}

/** OFX datetime "YYYYMMDD[HHMMSS[.XXX]][[±H:TZ]]" → YYYY-MM-DD (the date part only; no timezone shifting). */
export function ofxDate(v: string | undefined): string | null {
  const m = v === undefined ? null : /^(\d{4})(\d{2})(\d{2})/.exec(v);
  return m ? isoDate(Number(m[1]), Number(m[2]), Number(m[3])) : null;
}

const INSTITUTIONS: readonly [RegExp, Institution][] = [
  [/\bTD\b|TORONTO[- ]DOMINION|CANADA TRUST/i, 'TD'],
  [/\bRBC\b|ROYAL BANK/i, 'RBC'],
  [/SCOTIA|\bBNS\b/i, 'Scotiabank'],
  [/\bBMO\b|BANK OF MONTREAL/i, 'BMO'],
  [/\bCIBC\b|IMPERIAL BANK/i, 'CIBC'],
  [/TANGERINE/i, 'Tangerine'],
];

function institutionOf(org: string | undefined): Institution {
  if (org === undefined) return 'Other';
  return INSTITUTIONS.find(([re]) => re.test(org))?.[1] ?? 'Other';
}

/**
 * Banks whose files carry no FI block still put the institution number in BANKID: alone ("004") or at the start of an
 * electronic routing number, 0 + institution + transit ("000412345"). Any other shape says nothing.
 */
const INSTITUTION_NUMBERS: Readonly<Record<string, Institution>> = { '001': 'BMO', '002': 'Scotiabank', '003': 'RBC', '004': 'TD', '010': 'CIBC', '614': 'Tangerine' };

function institutionOfBankId(bankId: string | undefined): Institution {
  const number = /^(?:0(\d{3})\d{5}|(\d{3}))$/.exec(bankId?.trim() ?? '');
  return INSTITUTION_NUMBERS[number?.[1] ?? number?.[2] ?? ''] ?? 'Other';
}

function kindOf(acctType: string | undefined, isCard: boolean): AccountKind {
  if (isCard) return 'credit_card';
  switch ((acctType ?? '').toUpperCase()) {
    case 'SAVINGS':
    case 'MONEYMRKT':
      return 'savings';
    case 'CREDITLINE':
      return 'line_of_credit';
    default:
      return 'chequing';
  }
}

/** Integer cents from an OFX amount; tolerates a leading "+" and a decimal comma. */
function amount(v: string): number {
  const s = v.trim().replace(/^\+/, '');
  return parseCents(/^-?\d+,\d{1,2}$/.test(s) ? s.replace(',', '.') : s);
}

const looksLikeOfx = (head: string): boolean => /OFXHEADER\s*:|<\?OFX\b|<OFX>/i.test(head);

export const ofx: StatementParser = {
  id: 'ofx',
  version: 3, // 3: the bank is read from BANKID when no FI block names it; 2: a ledger balance of another day is no longer taken for the closing balance
  institution: 'Other',
  format: 'ofx',
  generic: true,

  detect(input) {
    const head = input.bytes.subarray(0, SNIFF_BYTES).toString('latin1');
    if (looksLikeOfx(head)) return { confidence: 0.95, reason: 'OFX header' };
    if (/\.(ofx|qfx)$/i.test(input.filename) && /<STMTTRN>/i.test(input.bytes.toString('latin1'))) return { confidence: 0.85, reason: 'OFX transactions in a .ofx/.qfx file' };
    return { confidence: 0, reason: 'not OFX' };
  },

  parse(input) {
    // Decoded by the bytes, not the header: banks declare ENCODING:USASCII/CHARSET:1252 and send UTF-8, so the
    // header would garble every accent (MÉDICALE → MÃ\u0089DICALE, missing its health rule). Valid UTF-8 is
    // read as UTF-8, else Windows-1252, whose ’ and – latin1 would turn into control characters.
    const raw = decodeText(input.bytes);
    const warnings: ParserWarning[] = [];
    const failedRows: FailedRow[] = [];
    const lineAt = (index: number): number => raw.slice(0, index).split('\n').length;

    const bank = blocks(raw, 'STMTRS');
    const card = blocks(raw, 'CCSTMTRS');
    const statements = [...bank.map((b) => ({ ...b, isCard: false })), ...card.map((b) => ({ ...b, isCard: true }))];
    const stmt = statements[0];
    if (!stmt) {
      if (/<INVSTMTRS>/i.test(raw)) {
        throw new Error('this is an investment account statement (INVSTMTRS); only bank and credit card statements are read. Holdings and registered-account balances go in with upsert_account_facts');
      }
      throw new Error('no bank or credit card statement (STMTRS / CCSTMTRS) in this OFX file');
    }
    if (statements.length > 1) {
      throw new Error(`this OFX file holds ${statements.length} accounts; export one account per file so each is ingested into its own account`);
    }
    // A US-dollar account (TRNAMT is in the account's currency, CURDEF) must not be summed with CAD.
    const currency = tag(stmt.body, 'CURDEF')?.trim().toUpperCase();
    if (currency !== undefined && currency !== '' && currency !== 'CAD') throw new Error(`this OFX file is a ${currency} account (CURDEF); ` + `${currency} accounts are not supported: their amounts would be added to Canadian-dollar totals, and the server looks up no exchange rates`);

    const acctBlock = blocks(stmt.body, stmt.isCard ? 'CCACCTFROM' : 'BANKACCTFROM')[0]?.body ?? stmt.body;
    const acctId = tag(acctBlock, 'ACCTID');
    const digits = acctId?.replace(/\D/g, '') ?? '';
    const mask = digits.length >= 4 ? digits.slice(-4) : undefined;
    const named = institutionOf(tag(raw, 'ORG') ?? tag(raw, 'FID'));
    const institution = named === 'Other' ? institutionOfBankId(tag(acctBlock, 'BANKID')) : named;
    const kind = kindOf(tag(acctBlock, 'ACCTTYPE'), stmt.isCard);
    if (institution === 'Other') warnings.push({ code: 'institution_unknown', message: 'The OFX file does not name a known bank (FI/ORG or BANKID); pass `bank` to say which it is. Otherwise a new account is recorded as "Other".' });

    const rows: ParsedRow[] = [];
    for (const t of blocks(stmt.body, 'STMTTRN')) {
      const line = lineAt(stmt.bodyStart + t.index);
      const posted = ofxDate(tag(t.body, 'DTPOSTED'));
      const user = ofxDate(tag(t.body, 'DTUSER'));
      const amt = tag(t.body, 'TRNAMT');
      const name = tag(t.body, 'NAME');
      const memo = tag(t.body, 'MEMO');
      const desc = [name, memo && memo !== name ? memo : undefined].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const fail = (reason: string): void => {
        failedRows.push({ line, raw: t.body.replace(/\s+/g, ' ').trim().slice(0, 200), reason });
      };
      if (!posted) {
        fail('missing or invalid DTPOSTED');
        continue;
      }
      if (amt === undefined) {
        fail('missing TRNAMT');
        continue;
      }
      let cents: number;
      try {
        cents = amount(amt);
      } catch {
        fail(`invalid TRNAMT ${JSON.stringify(amt)}`);
        continue;
      }
      const row: ParsedRow = { txnDate: user ?? posted, amountCents: cents, rawDescription: desc === '' ? (tag(t.body, 'TRNTYPE') ?? 'UNKNOWN') : desc, line };
      if (user && user !== posted) row.postedDate = posted;
      rows.push(row);
    }
    rows.sort((a, b) => a.txnDate.localeCompare(b.txnDate) || (a.line ?? 0) - (b.line ?? 0));

    const list = blocks(stmt.body, 'BANKTRANLIST')[0]?.body ?? '';
    const from = ofxDate(tag(list, 'DTSTART'));
    const to = ofxDate(tag(list, 'DTEND'));
    const firstRow = rows[0]?.txnDate;
    const lastRow = rows[rows.length - 1]?.txnDate;
    const period = from && to && from <= to ? { from, to } : firstRow && lastRow ? { from: firstRow, to: lastRow } : null;

    const ledger = blocks(stmt.body, 'LEDGERBAL')[0]?.body;
    let closing: number | null = null;
    const balAmt = ledger === undefined ? undefined : tag(ledger, 'BALAMT');
    if (balAmt !== undefined) {
      try {
        closing = amount(balAmt);
      } catch {
        warnings.push({ code: 'invalid_ledger_balance', message: `LEDGERBAL ${JSON.stringify(balAmt)} is not an amount; no closing balance stored.` });
      }
    }
    const balDate = ledger === undefined ? null : ofxDate(tag(ledger, 'DTASOF'));
    // Banks give the balance at download, so an export of last month carries today's. It is the closing balance only when
    // nothing in the file was posted between the two days; after the export's end nobody can tell.
    let balanceAsOf: { date: string; cents: number } | undefined;
    if (closing !== null && period && balDate && balDate !== period.to && (balDate > period.to || rows.some((r) => (r.postedDate ?? r.txnDate) > balDate))) {
      balanceAsOf = { date: balDate, cents: closing };
      closing = null;
      warnings.push({ code: 'balance_date_differs', message: `LEDGERBAL is dated ${balDate} and the export ends ${period.to}: it is stored as the balance on ${balDate}, and the export has no closing balance.` });
    }

    return {
      accountHint: { institution, kind, ...(mask ? { mask } : {}) },
      period,
      periodSource: 'derived_from_rows',
      openingBalanceCents: null,
      closingBalanceCents: closing,
      ...(balanceAsOf ? { balanceAsOf } : {}),
      rows,
      failedRows,
      warnings,
      reconciliation: 'not_possible',
    };
  },
};
