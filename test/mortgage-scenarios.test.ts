/**
 * project_mortgage scenario edges: a lump sum dated before the projection
 * starts, one dated after payoff or larger than the balance, a renewal rate
 * so high the payment stops covering interest, and the size of a full weekly
 * schedule.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

type Side = Record<string, unknown> & { schedule?: unknown[] };
type Projection = { baseline: Side; scenario: Side; interest_saved_vs_baseline_cents: number | null };

async function weekly(): Promise<Harness> {
  const h = await createHarness();
  await h.call('upsert_account_facts', {
    account_id: 'home',
    create_account: { institution: 'TD', kind: 'mortgage' },
    as_of_date: '2026-01-01',
    facts: { original_principal_cents: 50000000, term_start_date: '2026-01-01', amortization_months: 360, rate_percent: 5, rate_type: 'fixed', payment_frequency: 'weekly', term_end_date: '2030-12-31' },
  });
  return h;
}

describe('project_mortgage scenarios', () => {
  it('refuses a lump sum dated before the balance the projection starts from', async () => {
    const h = await weekly();
    expect(await h.callError('project_mortgage', { lump_sum_cents: 1000000, lump_sum_date: '2020-01-01' })).toBe(
      'lump_sum_date 2020-01-01 is before the balance this projection starts from (2026-01-01)',
    );
  });

  it('reports how much of a lump sum was applied: 0 after payoff, capped at the balance', async () => {
    const h = await weekly();
    const late = (await h.call('project_mortgage', { lump_sum_cents: 100000, lump_sum_date: '2099-01-01', schedule: 'none' })) as Projection;
    expect(late.scenario.lump_sum_applied_cents).toBe(0);
    const huge = (await h.call('project_mortgage', { lump_sum_cents: 99900000, lump_sum_date: '2027-01-01', schedule: 'none' })) as Projection;
    expect(huge.scenario.lump_sum_applied_cents).toBeGreaterThan(0);
    expect(huge.scenario.lump_sum_applied_cents).toBeLessThan(50000000);
    const none = (await h.call('project_mortgage', { schedule: 'none' })) as Projection;
    expect(none.scenario.lump_sum_applied_cents).toBeNull();
  });

  it('under negative amortization keeps the term-end figures and gives no total interest', async () => {
    const h = await weekly();
    const p = (await h.call('project_mortgage', { rate_at_renewal_percent: 100, schedule: 'none' })) as Projection;
    expect(p.baseline).toMatchObject({ negative_amortization: true, payoff_date: null, total_interest_cents: null, total_interest_display: null });
    expect(p.baseline.balance_at_term_end_cents).toBe(45880922);
    const start = (await h.call('project_mortgage', { schedule: 'full' })) as { baseline: { schedule: { date: string; interest_cents: number }[] } };
    const alreadyPaid = start.baseline.schedule.filter((r) => r.date <= '2026-12-10').reduce((s, r) => s + r.interest_cents, 0);
    expect(p.baseline.total_interest_to_term_cents).toBe(11866242 - alreadyPaid);
    expect(p.interest_saved_vs_baseline_cents).toBeNull();
  });

  it('caps a full schedule and says how many rows there are', async () => {
    const h = await weekly();
    const p = (await h.call('project_mortgage', { schedule: 'full' })) as Projection;
    expect(p.baseline.schedule).toHaveLength(520);
    expect(p.baseline).toMatchObject({ schedule_rows_total: 1561, schedule_truncated: true });
    expect(JSON.stringify(p).length).toBeLessThan(200_000);
  });
});
