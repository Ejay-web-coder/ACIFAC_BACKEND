import { describe, test, expect } from '@jest/globals';
import { FeeInputError, findRateForDate, rateForClient, ratesForCrop } from '../../src/services/machineryFees.js';

const rates = [
  { serviceType: 'Rotavator', unit: 'per_ha', memberRate: '2800.00', nonMemberRate: '2800.00', effectiveFrom: '2026-01-01', effectiveTo: '2026-04-30' },
  { serviceType: 'Rotavator', unit: 'per_ha', memberRate: '3800.00', nonMemberRate: '4000.00', effectiveFrom: '2026-05-01', effectiveTo: null },
  { serviceType: 'Squadrone', unit: 'per_ha', memberRate: '3400.00', nonMemberRate: '3400.00', effectiveFrom: '2026-05-01', effectiveTo: null },
];

describe('Machinery service rates (findRateForDate, rateForClient)', () => {
  test('uses the rate in effect on the service date', () => {
    expect(findRateForDate(rates, 'Rotavator', '2026-03-15').memberRate).toBe('2800.00');
    expect(findRateForDate(rates, 'Rotavator', '2026-06-10').memberRate).toBe('3800.00');
  });

  test('the first and last day of a rate period both count', () => {
    expect(findRateForDate(rates, 'Rotavator', '2026-04-30').memberRate).toBe('2800.00');
    expect(findRateForDate(rates, 'Rotavator', '2026-05-01').memberRate).toBe('3800.00');
  });

  test('the service name is matched without regard to case or spaces', () => {
    expect(findRateForDate(rates, '  squadrone ', '2026-06-11').memberRate).toBe('3400.00');
  });

  test('no rate before a service starts, or for an unknown service', () => {
    expect(findRateForDate(rates, 'Squadrone', '2026-04-30')).toBeNull();
    expect(findRateForDate(rates, 'Drone spraying', '2026-06-11')).toBeNull();
    expect(findRateForDate([], 'Rotavator', '2026-06-11')).toBeNull();
  });

  test('members and non-members pay their own rates', () => {
    const rate = findRateForDate(rates, 'Rotavator', '2026-06-10');
    expect(rateForClient(rate, 'member')).toBe('3800.00');
    expect(rateForClient(rate, 'non_member')).toBe('4000.00');
  });

  test('edge case: an unknown kind of client is refused', () => {
    expect(() => rateForClient(rates[1], 'guest')).toThrow(FeeInputError);
    expect(() => rateForClient(rates[1], 'guest')).toThrow('Client category must be member or non-member.');
  });
});

describe('Harvesting rice or corn (ratesForCrop)', () => {
  const harvest = [
    { serviceType: 'Harvesting', unit: 'per_100_bags', season: 'dry', crop: 'rice', memberRate: '9.00', nonMemberRate: '10.00', effectiveFrom: '2026-01-01', effectiveTo: null },
    { serviceType: 'Harvesting', unit: 'per_100_bags', season: 'dry', crop: 'corn', memberRate: '7.00', nonMemberRate: '8.00', effectiveFrom: '2026-01-01', effectiveTo: null },
  ];

  test('each crop is charged its own rate', () => {
    const corn = ratesForCrop(harvest, 'corn');
    expect(corn.crop).toBe('corn');
    expect(findRateForDate(corn.rates, 'Harvesting', '2026-03-15', 'dry').memberRate).toBe('7.00');
    expect(findRateForDate(ratesForCrop(harvest, 'rice').rates, 'Harvesting', '2026-03-15', 'dry').memberRate).toBe('9.00');
  });

  test('a harvest with no crop given is rice', () => {
    expect(ratesForCrop(harvest).crop).toBe('rice');
    expect(ratesForCrop(harvest).rates.map((rate) => rate.memberRate)).toEqual(['9.00']);
  });

  test('a crop with no rate has none to use', () => {
    expect(ratesForCrop(harvest.slice(0, 1), 'corn')).toEqual({ crop: 'corn', rates: [] });
  });

  test('work that is not harvesting has no crop', () => {
    expect(ratesForCrop(rates, 'corn')).toEqual({ crop: null, rates });
  });
});
