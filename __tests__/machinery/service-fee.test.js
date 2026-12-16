import { describe, test, expect } from '@jest/globals';
import { computeServiceFee } from '../../src/services/machineryFees.js';

describe('Machinery service fees (computeServiceFee)', () => {
  test('per hectare: 1.5 ha of rotavator work at PHP 3,800 is PHP 5,700', () => {
    expect(computeServiceFee({ unit: 'per_ha', rate: '3800', areaHa: '1.5' })).toEqual({ rateUsed: '3800.00', feeBags: null, bagValue: null, feeAmount: '5700.00' });
  });

  test('per hectare is exact for small fractions of a hectare', () => {
    expect(computeServiceFee({ unit: 'per_ha', rate: '3400', areaHa: '0.0125' }).feeAmount).toBe('42.50');
    expect(computeServiceFee({ unit: 'per_ha', rate: '3333.33', areaHa: '0.3333' }).feeAmount).toBe('1111.00');
  });

  test('per day: 3 days of the water pump at PHP 800 a day', () => {
    expect(computeServiceFee({ unit: 'per_day', rate: '800', days: 3 }).feeAmount).toBe('2400.00');
  });

  test('harvest: the hunos is typed in, in bags, and there is no peso fee', () => {
    expect(computeServiceFee({ unit: 'per_100_bags', rate: '9', totalBags: '200', feeBags: '18' })).toEqual({ rateUsed: '9.00', feeBags: '18.00', bagValue: null, feeAmount: '0.00' });
  });

  test('harvest in the wet season: the hunos as entered, not worked out from the area', () => {
    expect(computeServiceFee({ unit: 'bags_per_ha', rate: '4', areaHa: '1', feeBags: '4.5' })).toEqual({ rateUsed: '4.00', feeBags: '4.50', bagValue: null, feeAmount: '0.00' });
  });

  test('edge case: the hunos keeps up to 2 decimal places', () => {
    expect(computeServiceFee({ unit: 'per_100_bags', rate: '10', totalBags: '33.25', feeBags: '3.33' }).feeBags).toBe('3.33');
    expect(() => computeServiceFee({ unit: 'per_100_bags', rate: '10', feeBags: '3.325' })).toThrow('Hunos allows at most 2 decimal places.');
  });
});
