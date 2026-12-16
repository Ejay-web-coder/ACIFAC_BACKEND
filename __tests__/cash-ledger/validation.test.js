import { describe, expect, test } from '@jest/globals';
import { cleanNumber, numberKey, parseAmountCents, validateEntry } from '../../src/cashLedger/validation.js';

const year = { id: 1, year: 2026 };
const categories = new Map([
  [1, { id: 1, type: 'income', name: 'Share Capital', is_active: true }],
  [2, { id: 2, type: 'expense', name: 'Transpo', is_active: true }],
  [3, { id: 3, type: 'expense', name: 'Old Category', is_active: false }],
]);
const receipt = { entryType: 'receipt', entryDate: '2026-01-01', particulars: 'Juan', orNo: ' 768 ', lines: [{ categoryId: 1, amount: '1,500.5' }] };

describe('Cash Ledger amounts', () => {
  test('exact centavos from text and numbers, never floating point', () => {
    expect(parseAmountCents('1,500')).toBe(150000);
    expect(parseAmountCents('1234567.89')).toBe(123456789);
    expect(parseAmountCents(0.1 + 0.2)).toBe(30);
    expect(parseAmountCents('.5')).toBeNull();
    expect(parseAmountCents('1.005')).toBeNull();
    expect(parseAmountCents(1.005)).toBeNull();
    expect(parseAmountCents('0')).toBeNull();
    expect(parseAmountCents('0', { allowZero: true })).toBe(0);
    expect(parseAmountCents('-5')).toBeNull();
    expect(parseAmountCents('-5.25', { allowNegative: true })).toBe(-525);
    expect(parseAmountCents('abc')).toBeNull();
  });

  test('OR# and CV# are tidied and compared whatever their case', () => {
    expect(cleanNumber('  A-12 ')).toBe('A-12');
    expect(cleanNumber('')).toBeNull();
    expect(numberKey('a-12')).toBe(numberKey('A-12'));
  });
});

describe('Cash Ledger entry checks', () => {
  test('a receipt is cleaned and totalled', () => {
    const clean = validateEntry(receipt, { year, categories });
    expect(clean).toMatchObject({ orNo: '768', cvNo: null, totalCents: 150050, lines: [{ categoryId: 1, amount: '1500.50' }] });
  });

  test('the rules of the form', () => {
    const check = (changes, options = {}) => () => validateEntry({ ...receipt, ...changes }, { year, categories, ...options });
    expect(check({ entryDate: '2027-01-01' })).toThrow('The date must be in 2026.');
    expect(check({ entryDate: '2026-02-30' })).toThrow('Enter a valid date.');
    expect(check({ orNo: '' })).toThrow('Enter the OR#.');
    expect(check({ orNo: '' }, { requireOr: false })).not.toThrow();
    expect(check({ lines: [{ categoryId: 2, amount: '1' }] })).toThrow('a receipt uses income categories');
    expect(check({ lines: [{ categoryId: 1, amount: '1' }, { categoryId: 1, amount: '2' }] })).toThrow('on two lines');
    expect(check({ lines: [{ categoryId: 99, amount: '1' }] })).toThrow('Choose a category');
    expect(check({ lines: [] })).toThrow('at least one amount');
  });

  test('a disbursement has no OR#; a deactivated category only where the entry already had it', () => {
    const base = { entryType: 'disbursement', entryDate: '2026-05-01', particulars: 'Fuel', orNo: '1', cvNo: '7', lines: [{ categoryId: 3, amount: '10' }] };
    expect(() => validateEntry(base, { year, categories })).toThrow('Old Category is deactivated');
    const kept = validateEntry(base, { year, categories, keepCategoryIds: new Set([3]) });
    expect(kept).toMatchObject({ orNo: null, cvNo: '7' });
    expect(() => validateEntry(base, { year, categories, allowInactive: true, label: 'Row 9' })).not.toThrow();
    expect(() => validateEntry({ ...base, entryDate: '2025-05-01' }, { year, categories, label: 'Row 9' })).toThrow('Row 9: The date must be in 2026.');
  });
});
