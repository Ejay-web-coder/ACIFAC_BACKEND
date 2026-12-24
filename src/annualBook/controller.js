// Annual Book: the saved figures of every year of operations (annual_books).
// A year that has ended is saved by itself the first time the app is used
// after it (the dashboard and the Annual Book check), and an administrator can
// save it again to take in entries typed late. The current year is never saved:
// its figures are shown live.
import { query, withTransaction } from '../config/db.js';
import { createAuditLog } from '../utils/audit.js';
import { todayDateOnly } from '../utils/dates.js';
import { badRequest, currentUserId, getRequestMeta } from '../utils/http.js';
import { recorderName } from '../utils/people.js';
import { hasActivity, yearFigures } from './figures.js';

export const currentYear = () => Number(todayDateOnly().slice(0, 4));

const SELECT = `SELECT year, figures, auto_saved AS "autoSaved", saved_by_name AS "savedBy", saved_at AS "savedAt" FROM annual_books`;

// The year this instance last found saved (or empty), so the check is one query per instance per year.
let checkedYear = null;

/**
 * Saves the year that ended last, if it has no book yet and anything was
 * recorded in it. Safe to call on every request: after the first check it
 * does nothing until the next year ends. Never throws (the caller's page loads
 * whatever happens here).
 */
export async function saveEndedYearIfMissing(db = { query }) {
  const year = currentYear() - 1;
  if (checkedYear === year) return;
  try {
    const saved = (await db.query('SELECT 1 FROM annual_books WHERE year = $1', [year])).rows[0];
    if (!saved) {
      const figures = await yearFigures(year, db);
      if (hasActivity(figures)) {
        const inserted = (await db.query(
          `INSERT INTO annual_books (year, figures, auto_saved) VALUES ($1, $2, TRUE) ON CONFLICT (year) DO NOTHING RETURNING year`,
          [year, JSON.stringify(figures)]
        )).rows[0];
        if (inserted) {
          await createAuditLog({
            action: 'ANNUAL_BOOK_SAVED', module: 'Settings', entityType: 'annual_book', entityId: String(year),
            description: `The ${year} operations were saved in the Annual Book by the system when the year ended (net income of operation PHP ${figures.netIncome.total.toFixed(2)}).`,
            newValues: { year, autoSaved: true, netIncome: figures.netIncome.total },
          });
        }
      }
    }
    checkedYear = year;
  } catch (error) {
    console.error('Annual Book: could not save the year that ended:', error instanceof Error ? error.message : error);
  }
}

function yearParam(value) {
  const year = Number(value);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw badRequest('Choose a year from 2000 to 2100.');
  return year;
}

const summary = (row) => ({
  year: row.year,
  autoSaved: row.autoSaved,
  savedBy: row.savedBy,
  savedAt: row.savedAt,
  netIncome: row.figures?.netIncome?.total ?? 0,
  overallIncome: row.figures?.overallIncome?.exists ? row.figures.overallIncome.net : null,
  kadiwaNetSales: row.figures?.kadiwa?.netSales ?? 0,
  loanCollected: row.figures?.loans?.collected ?? 0,
});

// GET /api/annual-book  Every saved year (newest first) with its headline
// figures, and the current year's, live.
export async function listAnnualBooks(req, res) {
  await saveEndedYearIfMissing();
  const year = currentYear();
  const [rows, live] = await Promise.all([
    query(`${SELECT} ORDER BY year DESC`),
    yearFigures(year),
  ]);
  res.json({
    success: true,
    data: {
      currentYear: year,
      current: summary({ year, figures: live, autoSaved: false, savedBy: null, savedAt: null }),
      years: rows.rows.map(summary),
    },
  });
}

// GET /api/annual-book/:year  The year as saved (null when it never was) and
// as the records add up now, so late entries show.
export async function getAnnualBook(req, res) {
  const year = yearParam(req.params.year);
  const [saved, live] = await Promise.all([
    query(`${SELECT} WHERE year = $1`, [year]).then((result) => result.rows[0] ?? null),
    yearFigures(year),
  ]);
  res.json({ success: true, data: { year, isCurrent: year === currentYear(), saved, live } });
}

// POST /api/annual-book/:year  Saves (or saves again) a year that has ended,
// with the figures as the records add up now.
export async function saveAnnualBook(req, res) {
  const year = yearParam(req.params.year);
  if (year >= currentYear()) throw badRequest(`${year} has not ended yet. A year is saved in the Annual Book once it is over.`);
  const name = recorderName(req.user);
  const meta = getRequestMeta(req);
  const saved = await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`annual-book:${year}`]);
    const before = (await client.query(`${SELECT} WHERE year = $1 FOR UPDATE`, [year])).rows[0];
    const figures = await yearFigures(year, client);
    const row = (await client.query(
      `INSERT INTO annual_books (year, figures, auto_saved, saved_by, saved_by_name, saved_at)
       VALUES ($1, $2, FALSE, $3, $4, NOW())
       ON CONFLICT (year) DO UPDATE SET figures = EXCLUDED.figures, auto_saved = FALSE, saved_by = EXCLUDED.saved_by,
         saved_by_name = EXCLUDED.saved_by_name, saved_at = NOW()
       RETURNING year, figures, auto_saved AS "autoSaved", saved_by_name AS "savedBy", saved_at AS "savedAt"`,
      [year, JSON.stringify(figures), currentUserId(req), name]
    )).rows[0];
    await createAuditLog({
      client,
      user: req.user,
      action: 'ANNUAL_BOOK_SAVED',
      module: 'Settings',
      entityType: 'annual_book',
      entityId: String(year),
      description: `${before ? 'Saved again' : 'Saved'} the ${year} operations in the Annual Book (net income of operation PHP ${figures.netIncome.total.toFixed(2)}).`,
      oldValues: before ? { netIncome: before.figures?.netIncome?.total ?? null, savedAt: before.savedAt, savedBy: before.savedBy } : {},
      newValues: { year, netIncome: figures.netIncome.total },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return row;
  });
  res.json({ success: true, message: `${year} saved in the Annual Book.`, data: saved });
}
