// The cooperative's overall income from the Cash Ledger: a year's receipts
// (the income columns) minus its disbursements (the expense columns). The
// beginning balance is cash carried over, not income, so it is left out.
// Read-only: the admin dashboard's Overall Income card and Patronage &
// Dividends (whose pools come from this figure) read it; nothing here writes.
import { query } from '../config/db.js';
import { badRequest } from '../utils/http.js';
import { centsToString, toCents } from '../utils/money.js';
import { todayDateOnly } from '../utils/dates.js';
import { computeDividend, DIVIDEND_POOL_PERCENT, PATRONAGE_POOL_PERCENT, STATUTORY_PERCENT } from '../services/dividends.js';

const centsToNumber = (cents) => Number(centsToString(cents));
const sharePercent = (poolPercent) => ((100 - STATUTORY_PERCENT) * poolPercent) / 100;

/**
 * A year's receipts, disbursements and net in centavos, with each category's
 * total. A year not in the ledger gives zeros (exists: false).
 */
export async function ledgerIncomeCents(year, db = { query }) {
  const yearRow = (await db.query('SELECT id, is_closed, beginning_balance::text AS beginning FROM ledger_years WHERE year = $1', [year])).rows[0];
  if (!yearRow) return { year, exists: false, isClosed: false, beginning: 0, receipts: 0, disbursements: 0, net: 0, categories: [] };
  const rows = (await db.query(
    `SELECT e.entry_type AS "entryType", c.name, MIN(c.sort_order) AS sort, SUM(l.amount)::text AS amount
     FROM ledger_entries e
     JOIN ledger_entry_lines l ON l.entry_id = e.id
     JOIN ledger_categories c ON c.id = l.category_id
     WHERE e.year_id = $1
     GROUP BY e.entry_type, c.id, c.name
     ORDER BY e.entry_type DESC, sort, c.name`,
    [yearRow.id]
  )).rows;
  const categories = rows.map((row) => ({ type: row.entryType === 'receipt' ? 'income' : 'expense', name: row.name, amount: toCents(row.amount) }));
  const receipts = categories.filter((row) => row.type === 'income').reduce((sum, row) => sum + row.amount, 0);
  const disbursements = categories.filter((row) => row.type === 'expense').reduce((sum, row) => sum + row.amount, 0);
  return { year, exists: true, isClosed: yearRow.is_closed, beginning: toCents(yearRow.beginning), receipts, disbursements, net: receipts - disbursements, categories };
}

/** The same in pesos, with the statutory funds and the two pools taken from the net. */
export async function ledgerIncome(year, db = { query }) {
  const income = await ledgerIncomeCents(year, db);
  const distribution = computeDividend({ netIncomeCents: income.net, memberShareCents: 0, totalShareCents: 0 });
  return {
    year: income.year,
    exists: income.exists,
    isClosed: income.isClosed,
    // The year's beginning balance: shown beside the figures, never part of the net.
    beginning: centsToNumber(income.beginning),
    receipts: centsToNumber(income.receipts),
    disbursements: centsToNumber(income.disbursements),
    net: centsToNumber(income.net),
    income: income.categories.filter((row) => row.type === 'income').map((row) => ({ name: row.name, amount: centsToNumber(row.amount) })),
    expenses: income.categories.filter((row) => row.type === 'expense').map((row) => ({ name: row.name, amount: centsToNumber(row.amount) })),
    statutoryFunds: distribution.funds.map(({ key, label, percent, amount }) => ({ key, label, percent, amount: centsToNumber(amount) })),
    shares: [
      { key: 'dividends', label: 'Dividends', percent: sharePercent(DIVIDEND_POOL_PERCENT), amount: centsToNumber(distribution.dividendPool) },
      { key: 'patronage', label: 'Patronage Refund', percent: sharePercent(PATRONAGE_POOL_PERCENT), amount: centsToNumber(distribution.patronageRefundPool) },
    ],
  };
}

// GET /api/cash-ledger/income?year=YYYY (admins; this year when left out)
// The year's overall income by category, the years the ledger has, and how
// the net is set aside and shared out.
export async function getIncome(req, res) {
  const thisYear = Number(todayDateOnly().slice(0, 4));
  const year = req.query.year === undefined || req.query.year === '' ? thisYear : Number(req.query.year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw badRequest('Choose a year from 2000 to 2100.');
  const [data, years] = await Promise.all([
    ledgerIncome(year),
    query('SELECT year FROM ledger_years ORDER BY year DESC'),
  ]);
  return res.json({ success: true, data: { ...data, years: years.rows.map((row) => row.year) } });
}
