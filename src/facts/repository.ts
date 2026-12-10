import { daysBetween } from '../ingest/dates.js';
import type { DB } from '../store/db.js';
import { decodeFact } from './keys.js';

export interface StoredFact {
  key: string;
  value: number | string | boolean;
  value_type: string;
  source: string;
  as_of_date: string;
  updated_at: string;
  staleness_days: number;
}

export function getFacts(db: DB, accountId: string, today: string): StoredFact[] {
  const rows = db
    .prepare(`SELECT fact_key, fact_value, value_type, source, as_of_date, updated_at FROM account_facts WHERE account_id = ? ORDER BY fact_key`)
    .all(accountId) as { fact_key: string; fact_value: string; value_type: string; source: string; as_of_date: string; updated_at: string }[];
  return rows.map((r) => ({
    key: r.fact_key,
    value: decodeFact(r.value_type, r.fact_value),
    value_type: r.value_type,
    source: r.source,
    as_of_date: r.as_of_date,
    updated_at: r.updated_at,
    staleness_days: daysBetween(r.as_of_date, today),
  }));
}

export function getFact(db: DB, accountId: string, key: string, today: string): StoredFact | undefined {
  return getFacts(db, accountId, today).find((f) => f.key === key);
}

export interface Beneficiary {
  beneficiary_id: string;
  label: string;
  birth_year: number;
  account_id: string | null;
  contributions_to_date_cents: number | null;
  cesg_received_to_date_cents: number | null;
  /** The part of cesg_received_to_date_cents that was Additional CESG, when the statement shows it. */
  additional_cesg_received_to_date_cents: number | null;
  facts_as_of: string | null;
  cesg_condition_met: number | null;
}

export function listBeneficiaries(db: DB, accountId?: string): Beneficiary[] {
  return db
    .prepare(`SELECT * FROM resp_beneficiaries WHERE (? IS NULL OR account_id = ?) ORDER BY birth_year, beneficiary_id`)
    .all(accountId ?? null, accountId ?? null) as Beneficiary[];
}
