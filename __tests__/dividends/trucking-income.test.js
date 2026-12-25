import { jest, describe, test, expect } from '@jest/globals';
import { truckingNetIncomeCents, truckingNetIncomeCentsOf } from '../../src/services/truckingIncome.js';
import { netIncomeCents } from '../../src/services/netIncome.js';

let nextId = 0;
const row = (particulars, values = {}, extra = {}) => ({ id: `r${nextId++}`, date: '', particulars, cargo: 'CORN', values, manual: {}, ...extra });
const sheet = (rows, rates = { maintenancePercent: '20', driverPercent: '40' }) => ({ id: `s${nextId++}`, truck: 'ISUZU ELF', period: '', rates, rows });
const book = (...sheets) => ({ version: 1, activeSheetId: sheets[0].id, sheets });

// Fare 1.50 x 4,000 kg = 6,000 pamasahe; less 1,500 expenses and 500 food = 4,000 shared;
// maintenance 20% = 800; of the 3,200 left the coop keeps 60% = 1,920; net income 2,720.
const trip = (extra = {}) => row('JUAN', { fare: '1.50', netKg: '4,000', expenses: '1,500', food: '500' }, extra);

describe('Trucking net income (the trucking record saved under Operations > Trucking)', () => {
  test('a trip: maintenance + the coop share of pamasahe less expenses and food', () => {
    expect(truckingNetIncomeCentsOf(book(sheet([trip()])))).toBe(272000);
  });

  test('a BACKLOAD row belongs to the trip above it: the trip is shared once', () => {
    // 6,000 + 1,000 pamasahe - 2,000 = 5,000 shared: maintenance 1,000, coop 60% of 4,000 = 2,400.
    const rows = [trip(), row('BACKLOAD', { fare: '1', netKg: '1000' })];
    expect(truckingNetIncomeCentsOf(book(sheet(rows)))).toBe(340000);
  });

  test('every sheet (truck) adds up, each with its own percents', () => {
    // 10% maintenance = 400; driver 50%, so the coop keeps 50% of 3,600 = 1,800.
    const other = sheet([trip()], { maintenancePercent: '10', driverPercent: '50' });
    expect(truckingNetIncomeCentsOf(book(sheet([trip()]), other))).toBe(272000 + 220000);
  });

  test('a net income typed over the formula counts as typed', () => {
    const typed = trip({ values: { fare: '1.50', netKg: '4000', netIncome: '3,000.50' }, manual: { netIncome: true } });
    expect(truckingNetIncomeCentsOf(book(sheet([typed])))).toBe(300050);
  });

  test('a period counts the trips dated in it', () => {
    const rows = [trip({ date: '2025-12-20' }), trip({ date: '2026-01-10' }), trip({ date: '2026-02-01' })];
    const record = book(sheet(rows));
    expect(truckingNetIncomeCentsOf(record)).toBe(3 * 272000);
    expect(truckingNetIncomeCentsOf(record, { from: '2026-01-01', to: '2026-12-31' })).toBe(2 * 272000);
    expect(truckingNetIncomeCentsOf(record, { to: '2025-12-31' })).toBe(272000);
  });

  test('a trip without a date counts on the date of the nearest dated row above it, as on the sheet', () => {
    // As the office writes it: the date once, the trips under it left blank.
    const rows = [trip({ date: '2025-12-20' }), trip(), trip({ date: '2026-03-23' }), trip(), trip(), row('BACKLOAD', { fare: '1', netKg: '1000' })];
    const record = book(sheet(rows));
    // 2026: the dated trip, the next trip, and the last trip with its backload (2,720 + 2,720 + 3,400).
    expect(truckingNetIncomeCentsOf(record, { from: '2026-01-01', to: '2026-12-31' })).toBe(272000 + 272000 + 340000);
    expect(truckingNetIncomeCentsOf(record, { to: '2025-12-31' })).toBe(2 * 272000);
  });

  test('edge case: trips with no date on or above them count only with no period', () => {
    const rows = [trip(), trip({ date: '2026-01-10' })];
    const record = book(sheet(rows));
    expect(truckingNetIncomeCentsOf(record)).toBe(2 * 272000);
    expect(truckingNetIncomeCentsOf(record, { from: '2026-01-01', to: '2026-12-31' })).toBe(272000);
  });

  test('a date does not carry over from one sheet (truck) to the next', () => {
    const record = book(sheet([trip({ date: '2026-01-10' })]), sheet([trip()]));
    expect(truckingNetIncomeCentsOf(record, { from: '2026-01-01', to: '2026-12-31' })).toBe(272000);
  });

  test('a backload without a date counts on the date of its trip', () => {
    const rows = [trip({ date: '2026-03-01' }), row('BACKLOAD', { fare: '1', netKg: '1000' })];
    expect(truckingNetIncomeCentsOf(book(sheet(rows)), { from: '2026-03-01', to: '2026-03-31' })).toBe(340000);
  });

  test('edge case: expenses above the pamasahe give a negative net income', () => {
    // 1,000 - 2,000 = -1,000 shared: maintenance -200, coop 60% of -800 = -480.
    const loss = row('JUAN', { fare: '1', netKg: '1000', expenses: '2000' });
    expect(truckingNetIncomeCentsOf(book(sheet([loss])))).toBe(-68000);
  });

  test('nothing saved, or a record that cannot be read, is zero', async () => {
    expect(truckingNetIncomeCentsOf(null)).toBe(0);
    expect(truckingNetIncomeCentsOf({ sheets: [null, { rows: 'x' }] })).toBe(0);
    await expect(truckingNetIncomeCents({}, { query: jest.fn(async () => ({ rows: [] })) })).resolves.toBe(0);
  });

  test('the net income of operation has a Trucking part', async () => {
    const db = {
      query: jest.fn(async (sql) => (sql.includes('financial_record_books')
        ? { rows: [{ data: book(sheet([trip()])) }] }
        : { rows: [{ kadiwa: '1000.00', rentalFees: '0', serviceFees: '0', bagSales: '0', otherIncome: '0', expenses: '0', loanInterest: '0', membershipFees: '0', duesFines: '0', recordedOther: '0' }] })),
    };
    const income = await netIncomeCents({}, db);
    expect(income.parts.trucking).toBe(272000);
    expect(income.total).toBe(100000 + 272000);
  });
});
