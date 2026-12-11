import { describe, expect, it } from 'vitest';
import { addDays, daysBetween, fromDayNumber, isIsoDate, parseMdy, toDayNumber } from '../src/ingest/dates.js';

describe('dates (no Date objects — rule 4)', () => {
  it.each([
    ['11/14/2026', '2026-11-14'],
    ['1/5/2027', '2027-01-05'],
    ['02/29/2028', '2028-02-29'],
    ['11-14-2026', '2026-11-14'], // dashes, as some exports and Excel locales write
    ['11/14/26', '2026-11-14'], // two-digit year is 20YY
  ])('parseMdy %s → %s', (input, out) => {
    expect(parseMdy(input)).toBe(out);
  });

  it.each(['13/01/2026', '02/29/2027', '02/30/2028', '00/10/2026', '11/14-2026', '11-14/2026', '2026-11-14', '11/14/202', ''])('parseMdy rejects %j', (input) => {
    expect(parseMdy(input)).toBeNull();
  });

  it('round-trips every day across several years, including leap years and 2100', () => {
    let n = toDayNumber('2023-12-25');
    let prev = fromDayNumber(n);
    for (let i = 0; i < 4000; i++) {
      n++;
      const d = fromDayNumber(n);
      expect(isIsoDate(d)).toBe(true);
      expect(d > prev).toBe(true);
      expect(toDayNumber(d)).toBe(n);
      prev = d;
    }
    expect(addDays('2100-02-28', 1)).toBe('2100-03-01'); // 2100 is not a leap year
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
  });

  it('adds days and measures gaps', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
    expect(daysBetween('2026-01-01', '2027-01-01')).toBe(365);
  });
});
