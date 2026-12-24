import { describe, test, expect } from '@jest/globals';
import { KINDS, memberDistribution } from '../../src/distributions/calculate.js';

const peso = (amount) => Math.round(amount * 100);

describe('Patronage refund and dividends entered per member (memberDistribution)', () => {
  test('each pool is 35% of the net income', () => {
    expect(KINDS.patronage.percent).toBe(35);
    expect(KINDS.dividends.percent).toBe(35);
  });

  test('pool PHP 35,000 / all members PHP 1,000,000 = 3.5%, x member PHP 20,000 = PHP 700', () => {
    const result = memberDistribution({ poolCents: peso(35000), allMembersCents: peso(1000000), memberCents: peso(20000) });
    expect(result.rate).toBeCloseTo(0.035, 10);
    expect(result.amountCents).toBe(peso(700));
  });

  test('the member amounts of the whole year add up to the pool when the totals match', () => {
    const pool = peso(35000);
    const members = [peso(250000), peso(500000), peso(250000)];
    const all = members.reduce((sum, value) => sum + value, 0);
    const amounts = members.map((memberCents) => memberDistribution({ poolCents: pool, allMembersCents: all, memberCents }).amountCents);
    expect(amounts.reduce((sum, value) => sum + value, 0)).toBe(pool);
  });

  test('the amount is rounded once, to the centavo, not from a rounded rate', () => {
    // 100 / 3 x 1 = 33.333... -> PHP 33.33
    expect(memberDistribution({ poolCents: peso(100), allMembersCents: peso(3), memberCents: peso(1) }).amountCents).toBe(peso(33.33));
    // 200 / 3 x 1 = 66.666... -> PHP 66.67 (half up)
    expect(memberDistribution({ poolCents: peso(200), allMembersCents: peso(3), memberCents: peso(1) }).amountCents).toBe(peso(66.67));
  });

  test('a member with 0 gets 0', () => {
    expect(memberDistribution({ poolCents: peso(35000), allMembersCents: peso(1000), memberCents: 0 }).amountCents).toBe(0);
  });

  test('no net income (pool 0 or below) gives 0, not a negative amount', () => {
    expect(memberDistribution({ poolCents: 0, allMembersCents: peso(1000), memberCents: peso(500) })).toEqual({ rate: 0, amountCents: 0 });
    expect(memberDistribution({ poolCents: -peso(5), allMembersCents: peso(1000), memberCents: peso(500) }).amountCents).toBe(0);
  });

  test('edge case: no total of all members gives 0 instead of dividing by zero', () => {
    expect(memberDistribution({ poolCents: peso(35000), allMembersCents: 0, memberCents: peso(500) })).toEqual({ rate: 0, amountCents: 0 });
  });

  test('large figures stay exact (no floating point)', () => {
    const result = memberDistribution({ poolCents: peso(123456789.01), allMembersCents: peso(999999999), memberCents: peso(987654321.99) });
    expect(Number.isInteger(result.amountCents)).toBe(true);
    expect(result.amountCents).toBe(Number((12345678901n * 98765432199n * 2n + 99999999900n) / (99999999900n * 2n)));
  });
});
