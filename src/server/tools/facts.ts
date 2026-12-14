import { z } from 'zod';
import { encodeFact, FactError, FACT_KEYS } from '../../facts/keys.js';
import { getFacts, listBeneficiaries } from '../../facts/repository.js';
import { sha256 } from '../../ingest/natural-key.js';
import { ensureAccount, getAccount } from '../../store/repositories/accounts.js';
import { ACCOUNT_KINDS, INSTITUTIONS, OWED_KINDS } from '../../types.js';
import type { DB } from '../../store/db.js';
import { defineTool, ToolError } from '../tool.js';
import { centsInput, checkAccountIdHasNoNumber, idInput, isoDateSchema } from './shared.js';
import { localDate } from '../../ingest/dates.js';
import { maskLongNumbers } from '../../ingest/mask.js';

const beneficiaryInput = z
  .object({
    beneficiary_id: idInput
      .optional()
      .describe('Give it to update or remove a beneficiary. Omitted, label + birth_year name the beneficiary: an existing one with both is updated, otherwise one is added.'),
    label: z
      .string()
      .min(1)
      .max(40)
      .optional()
      .describe('A label such as "eldest". A name is not needed and is better left out.'),
    birth_year: z.number().int().min(1900).max(2999).optional().describe('Year only; a full date of birth is not needed.'), // not-a-figure: plausible birth-year bounds
    contributions_to_date_cents: centsInput.optional().describe('From the RESP statement, as of as_of_date.'),
    cesg_received_to_date_cents: centsInput.optional().describe('Total CESG received (basic + Additional) from the RESP statement, as of as_of_date.'),
    additional_cesg_received_to_date_cents: centsInput
      .optional()
      .describe('The Additional CESG part of that total, if the statement shows it separately. Additional CESG does not build carry-forward room.'),
    cesg_age_16_17_condition_met: z
      .boolean()
      .optional()
      .describe('Whether the CESG contribution-history condition for ages 16–17 is met (see get_resp_status).'),
    remove: z.boolean().default(false),
  })
  .strict();

/**
 * The balance_cents fact is the latest stated balance. Kept in step with the
 * stored balances, so stating an older one (for the history) never makes it
 * look current, and removing the latest falls back to the one before.
 */
function syncBalanceFact(db: DB, accountId: string, source: string, now: string): void {
  const latest = db
    .prepare(`SELECT as_of_date, balance_cents FROM balances WHERE account_id = ? AND source = 'user_stated' ORDER BY as_of_date DESC LIMIT 1`)
    .get(accountId) as { as_of_date: string; balance_cents: number } | undefined;
  const fact = db.prepare(`SELECT as_of_date, fact_value FROM account_facts WHERE account_id = ? AND fact_key = 'balance_cents'`).get(accountId) as
    | { as_of_date: string; fact_value: string }
    | undefined;
  if (latest && fact?.as_of_date === latest.as_of_date && fact.fact_value === String(latest.balance_cents)) return;
  db.prepare(`DELETE FROM account_facts WHERE account_id = ? AND fact_key = 'balance_cents'`).run(accountId);
  if (!latest) return;
  db.prepare(
    `INSERT INTO account_facts (account_id, fact_key, fact_value, value_type, source, as_of_date, updated_at) VALUES (?, 'balance_cents', ?, 'int_cents', ?, ?, ?)`,
  ).run(accountId, String(latest.balance_cents), source, latest.as_of_date, now);
}

/** Checked on the stored row, so a date from an earlier call counts too; throwing rolls the call back. */
function checkOpenPeriod(db: DB, accountId: string): void {
  const acct = getAccount(db, accountId);
  if (!acct?.closed_date) return;
  if (acct.opened_date !== null && acct.closed_date < acct.opened_date) throw new FactError(`closed_date ${acct.closed_date} is before opened_date ${acct.opened_date}`);
  const last = db.prepare(`SELECT MAX(txn_date) FROM transactions WHERE account_id = ?`).pluck().get(accountId) as string | null;
  if (last !== null && last > acct.closed_date) throw new FactError(`closed_date ${acct.closed_date} is before the account's last stored transaction (${last})`);
}

/** Removes a stated balance. Deleting only the fact would leave the figure in net worth and the balance history. */
function removeStatedBalance(db: DB, accountId: string, asOf: string | undefined): void {
  const dates = db.prepare(`SELECT as_of_date FROM balances WHERE account_id = ? AND source = 'user_stated' ORDER BY as_of_date`).pluck().all(accountId) as string[];
  if (asOf !== undefined && !dates.includes(asOf)) {
    throw new FactError(`no balance was stated for ${asOf}${dates.length > 0 ? ` (stated: ${dates.join(', ')})` : ''}; nothing was removed`);
  }
  if (asOf === undefined && dates.length > 1) {
    throw new FactError(`balances were stated for several dates (${dates.join(', ')}); give as_of_date to say which one to remove`);
  }
  db.prepare(`DELETE FROM balances WHERE account_id = ? AND source = 'user_stated' AND (? IS NULL OR as_of_date = ?)`).run(accountId, asOf ?? null, asOf ?? null);
}

const DEPOSIT_KINDS: ReadonlySet<string> = new Set(['chequing', 'savings']);

export const upsertAccountFactsTool = defineTool({
  name: 'upsert_account_facts',
  writes: true,
  description:
    'Stores facts no statement contains: CRA-reported contribution room, mortgage terms, RESP beneficiaries (a label ' +
    'and birth year only), account nickname. Each fact is stored with its source and as_of_date (default today) so ' +
    'its age is always reported. A null value deletes a fact. Accounts with no statements (RRSP, TFSA, RESP, FHSA, ' +
    'mortgage, loan) are created with create_account, which also turns a chequing account into savings or back (their exports look alike); a car, personal or student loan has kind loan. Known fact keys: ' +
    Object.entries(FACT_KEYS)
      .map(([k, s]) => `${k} (${s.type}${s.kinds ? `; ${s.kinds.join('/')}` : ''})`)
      .join(', ') +
    '. Returns the stored record and fields_updated.',
  inputSchema: {
    account_id: z.string().max(100).regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and dashes'),
    create_account: z
      .object({
        institution: z.enum(INSTITUTIONS),
        kind: z.enum(ACCOUNT_KINDS),
        mask: z.string().regex(/^\d{4}$/, 'last 4 digits only').optional(),
      })
      .strict()
      .optional()
      .describe('Creates the account if it does not exist. Never give a full account number: last 4 digits at most.'),
    nickname: z.string().min(1).max(60).optional(),
    facts: z.record(z.string(), z.union([z.number(), z.string(), z.boolean(), z.null()])).default({}),
    beneficiaries: z.array(beneficiaryInput).optional().describe('RESP accounts only.'),
    as_of_date: isoDateSchema.optional().describe('Date the figures are true as of: today or earlier. Defaults to today.'),
    source: z.enum(['user_stated', 'document']).default('user_stated'),
  },
  handler: (ctx, input) => {
    // Rule 8: a full account or card number typed into free text (a nickname, a label) is masked to its last 4
    // digits, as statement text is; an account_id is an identifier, so one holding such a number is refused.
    checkAccountIdHasNoNumber(input.account_id);
    const a = {
      ...input,
      nickname: input.nickname === undefined ? undefined : maskLongNumbers(input.nickname),
      beneficiaries: input.beneficiaries?.map((b) => (b.label === undefined ? b : { ...b, label: maskLongNumbers(b.label) })),
    };
    const now = ctx.clock();
    const today = localDate(now);
    const asOf = a.as_of_date ?? today;
    // A fact records a figure as it stands on a date that has happened. A future date would replace the current figure
    // (one value per key), report a negative staleness, and leave a balance out of net worth until that date.
    if (asOf > today) throw new ToolError(`as_of_date ${asOf} is after today (${today}); facts record figures as they stand, not projections`);
    const thisYear = Number(today.slice(0, 4));
    for (const b of a.beneficiaries ?? []) {
      if (b.birth_year !== undefined && b.birth_year > thisYear) throw new ToolError(`birth_year ${String(b.birth_year)} is after this year (${String(thisYear)})`);
    }
    for (const key of ['opened_date', 'closed_date']) {
      const date = a.facts[key];
      if (typeof date === 'string' && date > today) throw new ToolError(`${key} ${date} is after today (${today})`);
    }
    let account = getAccount(ctx.db, a.account_id);
    // A savings export looks the same as a chequing one, so its account was made as chequing. Nothing else may change kind:
    // the sign of a balance and the facts an account can hold depend on it.
    const wanted = a.create_account?.kind;
    if (account && wanted !== undefined && wanted !== account.kind && DEPOSIT_KINDS.has(wanted) && DEPOSIT_KINDS.has(account.kind)) {
      ctx.db.prepare(`UPDATE accounts SET kind = ? WHERE account_id = ?`).run(wanted, a.account_id);
      account = { ...account, kind: wanted };
    }
    const created = !account;
    if (!account) {
      if (!a.create_account) throw new ToolError(`unknown account ${a.account_id}; pass create_account to create it, or list_accounts for existing ids`);
      account = ensureAccount(ctx.db, ctx.clock, {
        accountId: a.account_id,
        institution: a.create_account.institution,
        kind: a.create_account.kind,
        mask: a.create_account.mask ?? null,
      });
    } else if (a.create_account && a.create_account.kind !== account.kind) {
      throw new ToolError(`account ${a.account_id} already exists as a ${account.kind} account`);
    }
    const kind = account.kind;
    if (a.beneficiaries && kind !== 'resp') throw new ToolError('beneficiaries apply to resp accounts only');

    const updated: string[] = [];
    const upsert = ctx.db.prepare(
      `INSERT INTO account_facts (account_id, fact_key, fact_value, value_type, source, as_of_date, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, fact_key) DO UPDATE SET fact_value = excluded.fact_value, value_type = excluded.value_type,
         source = excluded.source, as_of_date = excluded.as_of_date, updated_at = excluded.updated_at`,
    );
    const del = ctx.db.prepare(`DELETE FROM account_facts WHERE account_id = ? AND fact_key = ?`);

    try {
      ctx.db.transaction(() => {
        if (a.nickname !== undefined) {
          ctx.db.prepare(`UPDATE accounts SET nickname = ? WHERE account_id = ?`).run(a.nickname, a.account_id);
          updated.push('nickname');
        }
        for (const [key, value] of Object.entries(a.facts)) {
          if (value === null) {
            if (!FACT_KEYS[key]) throw new FactError(`unknown fact ${key}`);
            if (key === 'balance_cents') {
              removeStatedBalance(ctx.db, a.account_id, a.as_of_date);
              syncBalanceFact(ctx.db, a.account_id, 'user_stated', now);
            } else {
              del.run(a.account_id, key);
              if (key === 'opened_date' || key === 'closed_date') ctx.db.prepare(`UPDATE accounts SET ${key} = NULL WHERE account_id = ?`).run(a.account_id);
            }
          } else if (key === 'balance_cents') {
            const { stored } = encodeFact(key, value, kind);
            if (OWED_KINDS.includes(kind) && Number(stored) > 0) throw new FactError(`a ${kind} balance is an amount owed and must be negative (money owed is negative)`);
            ctx.db
              .prepare(
                `INSERT INTO balances (account_id, as_of_date, balance_cents, source, batch_id) VALUES (?, ?, ?, 'user_stated', NULL)
                 ON CONFLICT(account_id, as_of_date, source) DO UPDATE SET balance_cents = excluded.balance_cents`,
              )
              .run(a.account_id, asOf, Number(stored));
            syncBalanceFact(ctx.db, a.account_id, a.source, now);
          } else {
            const { stored, type } = encodeFact(key, value, kind);
            upsert.run(a.account_id, key, stored, type, a.source, asOf, now);
            if (key === 'opened_date' || key === 'closed_date') ctx.db.prepare(`UPDATE accounts SET ${key} = ? WHERE account_id = ?`).run(stored, a.account_id);
          }
          updated.push(key);
        }
        checkOpenPeriod(ctx.db, a.account_id);
        for (const b of a.beneficiaries ?? []) {
          // Without an id, label + birth_year identify the beneficiary, so repeating a call updates rather than fails.
          const naturalId = b.label !== undefined && b.birth_year !== undefined ? `ben_${sha256(`${a.account_id}|${b.label}|${b.birth_year}`).slice(0, 10)}` : undefined;
          const naturalExists =
            b.beneficiary_id === undefined && naturalId !== undefined && ctx.db.prepare(`SELECT 1 FROM resp_beneficiaries WHERE beneficiary_id = ?`).get(naturalId) !== undefined;
          const targetId = b.beneficiary_id ?? (naturalExists ? naturalId : undefined);
          if (targetId !== undefined) {
            const existing = ctx.db.prepare(`SELECT account_id FROM resp_beneficiaries WHERE beneficiary_id = ?`).get(targetId) as
              | { account_id: string | null }
              | undefined;
            if (!existing || existing.account_id !== a.account_id) throw new FactError(`no beneficiary ${targetId} on account ${a.account_id}`);
            if (b.remove) {
              ctx.db.prepare(`DELETE FROM resp_beneficiaries WHERE beneficiary_id = ?`).run(targetId);
              updated.push(`beneficiary:${targetId}:removed`);
              continue;
            }
            const sets: string[] = [];
            const vals: (string | number | null)[] = [];
            const set = (col: string, v: string | number | null | undefined): void => {
              if (v === undefined) return;
              sets.push(`${col} = ?`);
              vals.push(v);
            };
            set('label', b.label);
            set('birth_year', b.birth_year);
            set('contributions_to_date_cents', b.contributions_to_date_cents);
            set('cesg_received_to_date_cents', b.cesg_received_to_date_cents);
            set('additional_cesg_received_to_date_cents', b.additional_cesg_received_to_date_cents);
            set('cesg_condition_met', b.cesg_age_16_17_condition_met === undefined ? undefined : b.cesg_age_16_17_condition_met ? 1 : 0);
            if (b.contributions_to_date_cents !== undefined || b.cesg_received_to_date_cents !== undefined) set('facts_as_of', asOf);
            if (sets.length > 0) ctx.db.prepare(`UPDATE resp_beneficiaries SET ${sets.join(', ')} WHERE beneficiary_id = ?`).run(...vals, targetId);
            updated.push(`beneficiary:${targetId}`);
          } else {
            if (b.remove) throw new FactError('remove needs a beneficiary_id, or the label and birth_year of an existing beneficiary');
            if (naturalId === undefined) throw new FactError('a new beneficiary needs label and birth_year');
            const id = naturalId;
            const hasFigures = b.contributions_to_date_cents !== undefined || b.cesg_received_to_date_cents !== undefined;
            ctx.db
              .prepare(
                `INSERT INTO resp_beneficiaries (beneficiary_id, label, birth_year, account_id, contributions_to_date_cents,
                   cesg_received_to_date_cents, additional_cesg_received_to_date_cents, facts_as_of, cesg_condition_met)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                id,
                b.label,
                b.birth_year,
                a.account_id,
                b.contributions_to_date_cents ?? null,
                b.cesg_received_to_date_cents ?? null,
                b.additional_cesg_received_to_date_cents ?? null,
                hasFigures ? asOf : null,
                b.cesg_age_16_17_condition_met === undefined ? null : b.cesg_age_16_17_condition_met ? 1 : 0,
              );
            updated.push(`beneficiary:${id}`);
          }
        }
        // Checked on the stored rows, so a figure set in an earlier call counts too; throwing rolls the call back.
        const inconsistent = ctx.db
          .prepare(
            `SELECT label, cesg_received_to_date_cents AS total, additional_cesg_received_to_date_cents AS additional FROM resp_beneficiaries
             WHERE account_id = ? AND additional_cesg_received_to_date_cents > COALESCE(cesg_received_to_date_cents, 0)`,
          )
          .get(a.account_id) as { label: string | null; total: number | null; additional: number } | undefined;
        if (inconsistent) {
          throw new FactError(
            `additional_cesg_received_to_date_cents (${String(inconsistent.additional)}) is part of cesg_received_to_date_cents ` +
              `(${inconsistent.total === null ? 'not on file' : String(inconsistent.total)}) and cannot exceed it${inconsistent.label ? ` (beneficiary ${inconsistent.label})` : ''}`,
          );
        }
      }).immediate();
    } catch (err) {
      // A refused call leaves nothing behind, including an account it was about to create.
      if (created) ctx.db.prepare(`DELETE FROM accounts WHERE account_id = ?`).run(a.account_id);
      if (err instanceof FactError) throw new ToolError(err.message);
      if (err instanceof Error && /UNIQUE constraint failed: resp_beneficiaries/.test(err.message)) {
        throw new ToolError('a beneficiary with that label and birth year already exists; give its beneficiary_id to update it');
      }
      throw err;
    }

    const acct = getAccount(ctx.db, a.account_id);
    return {
      account: { account_id: a.account_id, institution: acct?.institution, kind, nickname: acct?.nickname ?? null, mask: acct?.mask ?? null },
      facts: getFacts(ctx.db, a.account_id, today),
      beneficiaries: kind === 'resp' ? listBeneficiaries(ctx.db, a.account_id).map(shapeBeneficiary) : undefined,
      fields_updated: updated,
    };
  },
});

export function shapeBeneficiary(b: ReturnType<typeof listBeneficiaries>[number]): Record<string, unknown> {
  return {
    beneficiary_id: b.beneficiary_id,
    label: b.label,
    birth_year: b.birth_year,
    contributions_to_date_cents: b.contributions_to_date_cents,
    cesg_received_to_date_cents: b.cesg_received_to_date_cents,
    additional_cesg_received_to_date_cents: b.additional_cesg_received_to_date_cents,
    facts_as_of: b.facts_as_of,
    cesg_age_16_17_condition_met: b.cesg_condition_met === null ? null : b.cesg_condition_met === 1,
  };
}
