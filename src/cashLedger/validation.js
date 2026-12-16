// Cash Ledger: checks on what the web app sends, without the database. The
// controller looks up the year and the categories and passes them in.
import { isValidDateOnly } from '../utils/dates.js';
import { badRequest } from '../utils/http.js';
import { centsToString } from '../utils/money.js';

export const ENTRY_TYPES = ['receipt', 'disbursement'];
export const CATEGORY_TYPES = ['income', 'expense'];
/** The category type of each entry type: receipts are income (Debit), disbursements expenses (Credit). */
export const categoryTypeFor = (entryType) => (entryType === 'receipt' ? 'income' : 'expense');

// NUMERIC(15,2) holds up to 9,999,999,999,999.99; one line stays well below it.
const MAX_LINE_CENTS = 999_999_999_999;
const MAX_LINES = 80;

/** Text with its spaces tidied, at most `max` characters; '' when empty. */
export function cleanText(value, max) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/** An OR# or CV# as stored: tidied text, or null when empty. */
export function cleanNumber(value) {
  const text = cleanText(value, 30);
  return text || null;
}

/**
 * Exact centavos from "1500", "1,500.50" or 1500.5; null when it is not an
 * amount with at most two decimals. Never goes through floating point for text.
 */
export function parseAmountCents(value, { allowNegative = false, allowZero = false } = {}) {
  let text;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    text = value.toFixed(2);
    if (Math.abs(Number(text) - value) > 1e-9) return null; // more than two decimals
  } else {
    text = String(value ?? '').replace(/,/g, '').trim();
  }
  const match = /^(-)?(\d{1,13})(?:\.(\d{1,2}))?$/.exec(text);
  if (!match || (match[1] && !allowNegative)) return null;
  const cents = Number(match[2]) * 100 + Number((match[3] || '').padEnd(2, '0'));
  if (cents > MAX_LINE_CENTS) return null;
  if (cents === 0 && !allowZero) return null;
  return match[1] ? -cents : cents;
}

/**
 * Checks one entry against its year and the categories (a Map of id to
 * { id, type, name, is_active }). Returns the entry as it is saved, with each
 * line's amount as exact text, or throws 400 with what to fix.
 *   keepCategoryIds: categories the entry already has, still allowed when deactivated (editing).
 *   requireOr: an OR# is required on a receipt (the form); the import may have receipts without one.
 *   allowInactive: deactivated categories are accepted (the import).
 *   label: what the message names, e.g. "Row 37".
 */
export function validateEntry(body, { year, categories, keepCategoryIds = new Set(), requireOr = true, allowInactive = false, label = '' } = {}) {
  const prefix = label ? `${label}: ` : '';
  const fail = (message) => { throw badRequest(prefix + message); };
  const input = body ?? {};

  const entryType = cleanText(input.entryType, 20).toLowerCase();
  if (!ENTRY_TYPES.includes(entryType)) fail('Choose Receipt or Disbursement.');

  const entryDate = cleanText(input.entryDate, 10);
  if (!isValidDateOnly(entryDate)) fail('Enter a valid date.');
  if (Number(entryDate.slice(0, 4)) !== Number(year.year)) fail(`The date must be in ${year.year}.`);

  const particulars = cleanText(input.particulars, 300);
  if (!particulars) fail('Enter the particulars (who paid or who was paid).');

  let orNo = null;
  let cvNo = null;
  if (entryType === 'receipt') {
    orNo = cleanNumber(input.orNo);
    if (!orNo && requireOr) fail('Enter the OR#.');
  } else {
    cvNo = cleanNumber(input.cvNo);
  }
  const remarks = cleanText(input.remarks, 1000) || null;

  const lines = Array.isArray(input.lines) ? input.lines : [];
  if (lines.length > MAX_LINES) fail(`An entry can have at most ${MAX_LINES} lines.`);
  const wanted = categoryTypeFor(entryType);
  const seen = new Set();
  const cleanLines = [];
  for (const line of lines) {
    const categoryId = Number(line?.categoryId);
    const category = Number.isInteger(categoryId) ? categories.get(categoryId) : undefined;
    if (!category) fail('Choose a category on every line.');
    if (category.type !== wanted) {
      fail(`${category.name} is ${category.type === 'income' ? 'an income' : 'an expense'} category; a ${entryType} uses ${wanted} categories.`);
    }
    if (!category.is_active && !allowInactive && !keepCategoryIds.has(categoryId)) fail(`${category.name} is deactivated. Choose another category.`);
    if (seen.has(categoryId)) fail(`${category.name} is on two lines. Put its amounts on one line.`);
    seen.add(categoryId);
    const cents = parseAmountCents(line?.amount);
    if (cents === null) fail(`Enter an amount greater than zero for ${category.name}, with at most two decimals.`);
    cleanLines.push({ categoryId, amount: centsToString(cents), cents });
  }
  if (!cleanLines.length) fail('Enter at least one amount.');

  return { entryType, entryDate, particulars, orNo, cvNo, remarks, lines: cleanLines, totalCents: cleanLines.reduce((sum, line) => sum + line.cents, 0) };
}

/** The OR# or CV# compared for uniqueness: the same whatever its case. */
export const numberKey = (value) => (value ? String(value).trim().toUpperCase() : null);
