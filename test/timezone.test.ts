/**
 * "Today" is the user's local date, not the UTC date of the clock. These run
 * one UTC instant, 03:00 on January 1, 2027, in Canadian time zones where it is
 * still December 31, 2026 (and in UTC, where it is not).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { localDate } from '../src/ingest/dates.js';
import { createHarness } from './helpers/harness.js';

const INSTANT = '2027-01-01T03:00:00.000Z';
const saved = process.env['TZ'];

describe('local date', () => {
  afterEach(() => {
    process.env['TZ'] = saved;
  });

  it.each([
    ['America/Vancouver', '2026-12-31'],
    ['America/Toronto', '2026-12-31'],
    ['America/St_Johns', '2026-12-31'],
    ['UTC', '2027-01-01'],
  ])('in %s the instant is %s', (tz, date) => {
    process.env['TZ'] = tz;
    expect(localDate(INSTANT)).toBe(date);
  });

  it('on New Year\'s Eve evening in Vancouver, tools still answer for 2026', async () => {
    process.env['TZ'] = 'America/Vancouver';
    const h = await createHarness({}, { clock: () => INSTANT });
    const net = (await h.call('get_net_worth', {})) as { as_of: string };
    expect(net.as_of).toBe('2026-12-31');
    const tax = (await h.call('estimate_tax', { employment_income_cents: 5000000 })) as { tax_year: number };
    expect(tax.tax_year).toBe(2026);
    const room = (await h.call('get_registered_room', { account_type: 'tfsa' })) as { tax_year: number };
    expect(room.tax_year).toBe(2026);
    const ded = (await h.call('list_potential_deductions', {})) as { tax_year: number };
    expect(ded.tax_year).toBe(2025);
  });
});
