import { describe, expect, it } from 'vitest';
import {
  MoneyError,
  applyPercent,
  applyRate,
  assertCents,
  formatCents,
  parseCents,
  roundCents,
  sumCents,
} from '../src/money.js';

describe('parseCents', () => {
  it.each([
    ['45.30', 4530],
    ['45.3', 4530],
    ['45', 4500],
    ['0.07', 7],
    ['1,234.56', 123456],
    ['12,345,678.90', 1234567890],
    ['$1,234.56', 123456],
    ['  89.30  ', 8930],
    ['-12.30', -1230],
    ['-$12.30', -1230],
    ['$-12.30', -1230],
    ['(12.30)', -1230],
    ['12.30-', -1230],
    ['0.00', 0],
    ['-0.00', 0],
  ])('%s → %i', (text, cents) => {
    expect(parseCents(text)).toBe(cents);
  });

  it('never goes through a float (0.1 + 0.2 style values stay exact)', () => {
    expect(parseCents('0.10') + parseCents('0.20')).toBe(30);
    expect(parseCents('1.15')).toBe(115); // 1.15 * 100 === 114.99999999999999 in floats
    expect(parseCents('4.35')).toBe(435); // 4.35 * 100 === 434.99999999999994
  });

  it.each(['', '   ', 'abc', '12.345', '1,23.45', '12.', '.50', '$', '--5', '(-5)', '-5-', '1.2.3', '12,34'])(
    'rejects %j',
    (text) => {
      expect(() => parseCents(text)).toThrow(MoneyError);
    },
  );
});

describe('formatCents', () => {
  it.each([
    [0, '$0.00'],
    [7, '$0.07'],
    [4530, '$45.30'],
    [123456, '$1,234.56'],
    [-123456, '-$1,234.56'],
    [100000000, '$1,000,000.00'],
  ])('%i → %s', (cents, text) => {
    expect(formatCents(cents)).toBe(text);
  });

  it('rejects non-integers', () => {
    expect(() => formatCents(1.5)).toThrow(MoneyError);
  });
});

describe('roundCents — half away from zero', () => {
  it.each([
    [2.4, 2],
    [2.5, 3],
    [2.6, 3],
    [-2.4, -2],
    [-2.5, -3],
    [-2.6, -3],
    [0.5, 1],
    [-0.5, -1],
    [0.4, 0],
    [-0.4, 0],
    [0, 0],
  ])('%d → %i', (x, out) => {
    expect(roundCents(x)).toBe(out);
  });

  it('absorbs float error at the .5 boundary', () => {
    // 1.005 * 100 is 100.49999999999999 in floats; exact value is 100.5.
    expect(roundCents(1.005 * 100)).toBe(101);
    expect(roundCents(-1.005 * 100)).toBe(-101);
  });

  it('never returns -0', () => {
    expect(Object.is(roundCents(-0.2), 0)).toBe(true);
  });

  it('rejects non-finite input', () => {
    expect(() => roundCents(Number.NaN)).toThrow(MoneyError);
    expect(() => roundCents(Number.POSITIVE_INFINITY)).toThrow(MoneyError);
  });
});

describe('applyRate / applyPercent', () => {
  it('rounds the product half away from zero', () => {
    expect(applyRate(1001, 0.5)).toBe(501); // 500.5 → 501
    expect(applyRate(-1001, 0.5)).toBe(-501);
    expect(applyPercent(250000, 20)).toBe(50000);
    expect(applyPercent(12345, 4.89)).toBe(604); // 603.6705 → 604
  });

  it('rejects a non-integer amount or a non-finite rate', () => {
    expect(() => applyRate(1.5, 0.2)).toThrow(MoneyError);
    expect(() => applyRate(100, Number.NaN)).toThrow(MoneyError);
  });
});

describe('sumCents / assertCents', () => {
  it('sums integer cents', () => {
    expect(sumCents([4530, -1230, 7])).toBe(3307);
    expect(sumCents([])).toBe(0);
  });

  it('rejects floats and overflow', () => {
    expect(() => sumCents([1, 0.5])).toThrow(MoneyError);
    expect(() => sumCents([Number.MAX_SAFE_INTEGER, 1])).toThrow(MoneyError);
    expect(() => assertCents(Number.NaN)).toThrow(MoneyError);
  });
});

describe('amountForPercentYield', () => {
  it('returns the smallest amount whose exact share reaches the target', async () => {
    const { amountForPercentYield } = await import('../src/money.js');
    expect(amountForPercentYield(100000, 20)).toBe(500000);
    expect(amountForPercentYield(1, 20)).toBe(5);
    expect(amountForPercentYield(1000, 30)).toBe(3334);
    expect(amountForPercentYield(0, 20)).toBe(0);
  });
});
