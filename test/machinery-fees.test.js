import test from 'node:test';
import assert from 'node:assert/strict';
import { computeServiceFee, FeeInputError, findRateForDate, paymentSummary, rateForClient } from '../src/services/machineryFees.js';

// The rates seeded by sql/017 for the tractor and the harvester.
const tractorRates = [
  { serviceType: 'Rotavator', unit: 'per_ha', memberRate: '2800.00', nonMemberRate: '2800.00', effectiveFrom: '2026-01-01', effectiveTo: '2026-04-30' },
  { serviceType: 'Rotavator', unit: 'per_ha', memberRate: '3800.00', nonMemberRate: '4000.00', effectiveFrom: '2026-05-01', effectiveTo: null },
  { serviceType: 'Squadrone', unit: 'per_ha', memberRate: '3500.00', nonMemberRate: '3500.00', effectiveFrom: '2026-04-01', effectiveTo: '2026-04-30' },
  { serviceType: 'Squadrone', unit: 'per_ha', memberRate: '3400.00', nonMemberRate: '3400.00', effectiveFrom: '2026-05-01', effectiveTo: null },
  { serviceType: 'Tudling', unit: 'per_ha', memberRate: '1800.00', nonMemberRate: '1800.00', effectiveFrom: '2026-01-01', effectiveTo: null },
];
const harvestRate = { serviceType: 'Harvesting', unit: 'per_100_bags', memberRate: '10.00', nonMemberRate: '12.00', effectiveFrom: '2020-12-08', effectiveTo: null };

function perHectareFee(serviceType, serviceDate, clientCategory, areaHa) {
  const rate = findRateForDate(tractorRates, serviceType, serviceDate);
  return computeServiceFee({ unit: rate.unit, rate: rateForClient(rate, clientCategory), areaHa });
}

test('report case: Maruja Galope, Rotavator, member, 1.5 ha on 2026-06-10', () => {
  const fee = perHectareFee('Rotavator', '2026-06-10', 'member', '1.5');
  assert.equal(fee.rateUsed, '3800.00');
  assert.equal(fee.feeAmount, '5700.00');
  assert.deepEqual(paymentSummary(fee.feeAmount, '4000'), { balance: '1700.00', paymentStatus: 'partial' });
});

test('report case: Eleseo Acosta, Squadrone, 1 ha on 2026-06-11', () => {
  const fee = perHectareFee('Squadrone', '2026-06-11', 'member', 1);
  assert.equal(fee.feeAmount, '3400.00');
  assert.deepEqual(paymentSummary(fee.feeAmount, '2000.00'), { balance: '1400.00', paymentStatus: 'partial' });
});

test('report case: a harvest keeps the hunos typed in and the rate of the day, with no peso fee', () => {
  const member = computeServiceFee({ unit: 'per_100_bags', rate: rateForClient(harvestRate, 'member'), totalBags: 100, feeBags: '10' });
  const nonMember = computeServiceFee({ unit: 'per_100_bags', rate: rateForClient(harvestRate, 'non_member'), totalBags: 100, feeBags: '12' });
  assert.deepEqual([member.feeBags, member.rateUsed, member.feeAmount], ['10.00', '10.00', '0.00']);
  assert.deepEqual([nonMember.feeBags, nonMember.rateUsed, nonMember.feeAmount], ['12.00', '12.00', '0.00']);
  assert.deepEqual(paymentSummary(member.feeAmount, '0'), { balance: '0.00', paymentStatus: 'full' }, 'nothing is owed in pesos');
});

test('the rate valid on the service date is used when rates change mid-season', () => {
  assert.equal(perHectareFee('Rotavator', '2026-04-30', 'member', 1).feeAmount, '2800.00');
  assert.equal(perHectareFee('Rotavator', '2026-04-30', 'non_member', 1).feeAmount, '2800.00');
  assert.equal(perHectareFee('Rotavator', '2026-05-01', 'member', 1).feeAmount, '3800.00');
  assert.equal(perHectareFee('Rotavator', '2026-05-01', 'non_member', 1).feeAmount, '4000.00');
  assert.equal(perHectareFee('Squadrone', '2026-04-15', 'member', 1).feeAmount, '3500.00');
  assert.equal(perHectareFee('tudling', '2026-02-02', 'non_member', '0.25').feeAmount, '450.00');
});

test('no rate is found before a service type starts or for an unknown type', () => {
  assert.equal(findRateForDate(tractorRates, 'Squadrone', '2026-03-31'), null);
  assert.equal(findRateForDate(tractorRates, 'Rotavator', '2025-12-31'), null);
  assert.equal(findRateForDate(tractorRates, 'Plowing', '2026-06-01'), null);
});

test('the hunos is entered as it is, with no value of a bag', () => {
  const fresh = computeServiceFee({ unit: 'per_100_bags', rate: '10', totalBags: '57', feeBags: '5.7', bagValue: '700', kgPerBag: '50', pricePerKg: '14' });
  assert.deepEqual(fresh, { rateUsed: '10.00', feeBags: '5.70', bagValue: null, feeAmount: '0.00' }, 'a value of a bag sent is ignored');
  assert.equal(computeServiceFee({ unit: 'per_100_bags', rate: '12', feeBags: '4.02' }).feeBags, '4.02', 'the bags harvested are not needed');
  assert.equal(computeServiceFee({ unit: 'per_100_bags', rate: '12', totalBags: '4.02', feeBags: '4.02' }).feeBags, '4.02', 'up to all the bags harvested');
});

test('area fees are exact for small fractions of a hectare', () => {
  assert.equal(computeServiceFee({ unit: 'per_ha', rate: '3800', areaHa: '0.3333' }).feeAmount, '1266.54');
  assert.equal(computeServiceFee({ unit: 'per_ha', rate: '2800.50', areaHa: '0.1' }).feeAmount, '280.05');
});

test('per-day rates multiply by whole days', () => {
  assert.equal(computeServiceFee({ unit: 'per_day', rate: '600', days: 3 }).feeAmount, '1800.00');
  assert.throws(() => computeServiceFee({ unit: 'per_day', rate: '600', days: 1.5 }), FeeInputError);
});

test('invalid quantities are rejected with a clear message', () => {
  assert.throws(() => computeServiceFee({ unit: 'per_ha', rate: '3800', areaHa: '0' }), /more than zero/);
  assert.throws(() => computeServiceFee({ unit: 'per_ha', rate: '3800', areaHa: '-1' }), /zero or more/);
  assert.throws(() => computeServiceFee({ unit: 'per_ha', rate: '3800', areaHa: '1.23456' }), /4 decimal places/);
  assert.throws(() => computeServiceFee({ unit: 'per_100_bags', rate: '10', totalBags: '100' }), /Enter the hunos/);
  assert.throws(() => computeServiceFee({ unit: 'per_100_bags', rate: '10', totalBags: '100', feeBags: '101' }), /more than the total bags harvested/);
  assert.throws(() => rateForClient(harvestRate, 'guest'), FeeInputError);
});

test('payment status follows the amounts like the database columns', () => {
  assert.deepEqual(paymentSummary('5700.00', '0'), { balance: '5700.00', paymentStatus: 'unpaid' });
  assert.deepEqual(paymentSummary('5700.00', '5700'), { balance: '0.00', paymentStatus: 'full' });
  assert.deepEqual(paymentSummary('0', '0'), { balance: '0.00', paymentStatus: 'full' });
});
