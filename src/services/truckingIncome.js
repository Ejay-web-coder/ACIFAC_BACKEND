import { query } from '../config/db.js';

// The trucking net income: what the cooperative keeps from its trucks, read from
// the trucking record the office saves under Operations > Trucking
// (financial_record_books, kind 'trucking'). The web app keeps the formulas
// (ACIFAC_FRONTEND src/admin/components/financial/truckingRecord.ts); this is
// the same arithmetic, so the dashboard shows the record's NET INCOME total:
//   Pamasahe       = Fare × Net kg (or what was typed over it)
//   What is shared = Pamasahe − Expenses − Food of the whole trip
//   Maintenance    = maintenance% of what is shared
//   Coop           = (100 − driver%) of what is left after maintenance
//   Net income     = Maintenance + Coop (or what was typed over it)
// A BACKLOAD row belongs to the trip above it; the trip's shares are on its
// last row. Only a saved record counts: a draft kept in one browser does not.
// A row counts on its own date, else the date of the nearest dated row above it
// on the same sheet, as the office writes the date once for the rows under it;
// a row with no date on or above it counts only when no period is asked (from
// and to both null).

const DEFAULT_RATES = { maintenancePercent: '20', driverPercent: '40' };
const text = (value) => (typeof value === 'string' ? value : '');

export function parseAmount(value) {
  const cleaned = String(value ?? '').replace(/[,\s₱]/g, '');
  if (!cleaned) return null;
  const number = Number(cleaned);
  return Number.isFinite(number) ? number : null;
}

const round = (value, places = 2) => Math.round(value * 10 ** places) / 10 ** places;
const percentOf = (value) => parseAmount(value) ?? 0;
const isBackload = (row) => /^back[\s-]*load/i.test(text(row.particulars).trim());
const isEmptyRow = (row) => !text(row.date) && !text(row.particulars).trim() && !text(row.cargo).trim() && !row.mark
  && Object.values(row.values ?? {}).every((value) => !String(value ?? '').trim());

/** Each filled row's net income (pesos, null when none) and the date it counts on, for one sheet. */
export function sheetNetIncomes(sheet) {
  const rates = { ...DEFAULT_RATES };
  for (const key of Object.keys(DEFAULT_RATES)) if (typeof sheet?.rates?.[key] === 'string') rates[key] = sheet.rates[key];
  const maintenanceRate = percentOf(rates.maintenancePercent) / 100;
  const coopRate = round(100 - percentOf(rates.driverPercent), 4) / 100;
  const rows = (Array.isArray(sheet?.rows) ? sheet.rows : []).filter((row) => row && typeof row === 'object');
  const typed = (row, key) => parseAmount(row.values?.[key]);
  const manual = (row, key) => row.manual?.[key] === true;
  const result = [];
  // Each filled row's date: its own, else the nearest dated row's above it.
  const dates = new Map();
  let lastDate = '';
  for (const row of rows) {
    if (isEmptyRow(row)) continue;
    if (text(row.date)) lastDate = text(row.date);
    dates.set(row, lastDate);
  }

  const computeTrip = (trip) => {
    const pamasahe = trip.map((row) => {
      if (manual(row, 'pamasahe')) return typed(row, 'pamasahe');
      const fare = typed(row, 'fare');
      const kilos = typed(row, 'netKg');
      return fare === null || kilos === null ? null : round(fare * kilos);
    });
    const amounts = [...pamasahe, ...trip.map((row) => typed(row, 'expenses')), ...trip.map((row) => typed(row, 'food'))];
    const base = amounts.some((value) => value !== null)
      ? round(pamasahe.reduce((sum, value) => sum + (value ?? 0), 0)
        - trip.reduce((sum, row) => sum + (typed(row, 'expenses') ?? 0) + (typed(row, 'food') ?? 0), 0))
      : null;
    trip.forEach((row, index) => {
      const shared = index === trip.length - 1 ? base : null;
      const maintenance = manual(row, 'maintenance') ? typed(row, 'maintenance') : shared === null ? null : round(shared * maintenanceRate);
      const left = shared === null ? null : shared - (maintenance ?? 0);
      const coop = manual(row, 'coop') ? typed(row, 'coop') : left === null ? null : round(left * coopRate);
      const netIncome = manual(row, 'netIncome')
        ? typed(row, 'netIncome')
        : maintenance === null && coop === null ? null : round((maintenance ?? 0) + (coop ?? 0));
      if (!isEmptyRow(row)) result.push({ netIncome, date: dates.get(row) ?? '' });
    });
  };

  let trip = [];
  for (const row of rows) {
    if (isEmptyRow(row)) continue;
    if (!isBackload(row) && trip.length) {
      computeTrip(trip);
      trip = [];
    }
    trip.push(row);
  }
  if (trip.length) computeTrip(trip);
  return result;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The record's net income in centavos, between from and to (YYYY-MM-DD, inclusive; null = no limit). */
export function truckingNetIncomeCentsOf(book, { from = null, to = null } = {}) {
  const sheets = Array.isArray(book?.sheets) ? book.sheets : [];
  const limited = Boolean(from || to);
  let cents = 0;
  for (const sheet of sheets) {
    if (!sheet || typeof sheet !== 'object') continue;
    for (const { netIncome, date } of sheetNetIncomes(sheet)) {
      if (netIncome === null) continue;
      if (limited) {
        if (!DATE.test(date)) continue;
        if (from && date < from) continue;
        if (to && date > to) continue;
      }
      cents += Math.round(netIncome * 100);
    }
  }
  return cents;
}

/** The saved trucking record's net income in centavos (0 when nothing is saved). */
export async function truckingNetIncomeCents(period = {}, db = { query }) {
  const row = (await db.query(`SELECT data FROM financial_record_books WHERE kind = 'trucking'`)).rows[0];
  return row ? truckingNetIncomeCentsOf(row.data, period) : 0;
}
