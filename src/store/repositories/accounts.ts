import type { Clock, DB } from '../db.js';
import type { AccountKind, Institution, IsoDate } from '../../types.js';

export interface AccountRow {
  account_id: string;
  institution: Institution;
  kind: AccountKind;
  nickname: string | null;
  currency: string;
  mask: string | null;
  opened_date: IsoDate | null;
  closed_date: IsoDate | null;
  created_at: string;
}

export interface NewAccount {
  accountId: string;
  institution: Institution;
  kind: AccountKind;
  mask?: string | null;
  nickname?: string | null;
}

/** Inserts the account if it does not exist; never overwrites an existing one. */
export function ensureAccount(db: DB, clock: Clock, a: NewAccount): AccountRow {
  db.prepare(
    `INSERT INTO accounts (account_id, institution, kind, nickname, mask, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id) DO NOTHING`,
  ).run(a.accountId, a.institution, a.kind, a.nickname ?? null, a.mask ?? null, clock());
  const row = getAccount(db, a.accountId);
  if (!row) throw new Error(`account ${a.accountId} missing after insert`);
  return row;
}

export function getAccount(db: DB, accountId: string): AccountRow | undefined {
  return db.prepare(`SELECT * FROM accounts WHERE account_id = ?`).get(accountId) as AccountRow | undefined;
}

export function listAccounts(db: DB): AccountRow[] {
  return db.prepare(`SELECT * FROM accounts ORDER BY account_id`).all() as AccountRow[];
}

/** Deterministic id: 'td-chequing-0012', or 'td-chequing' when no mask is known. */
export function makeAccountId(institution: Institution, kind: AccountKind, mask: string | null | undefined): string {
  const base = `${institution.toLowerCase()}-${kind.replace(/_/g, '-')}`;
  return mask ? `${base}-${mask}` : base;
}
