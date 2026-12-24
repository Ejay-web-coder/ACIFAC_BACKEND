// Cash Ledger: the ending balance of a year is the beginning balance of the next.
// A year whose beginning balance is carried (ledger_years.beginning_carried, see
// sql/091) takes the ending balance of the year before it in the ledger, and is
// kept in step after every change to the entries, imports or years. A closed
// year is never changed; a beginning balance typed in stays as typed.
// On January 1 the new year is added by itself, carried (startLedgerYear).
import { withTransaction } from '../config/db.js';
import { centsToString, toCents } from '../utils/money.js';
import { currentUserId } from '../utils/http.js';
import { recorderName } from '../utils/people.js';
import { todayDateOnly } from '../utils/dates.js';

const TOTALS = `
  SELECT y.id, y.year, y.beginning_balance::text AS beginning, y.beginning_carried AS carried, y.is_closed AS closed,
         (COALESCE(SUM(l.amount) FILTER (WHERE e.entry_type = 'receipt'), 0)
           - COALESCE(SUM(l.amount) FILTER (WHERE e.entry_type = 'disbursement'), 0))::text AS net
  FROM ledger_years y
  LEFT JOIN ledger_entries e ON e.year_id = y.id
  LEFT JOIN ledger_entry_lines l ON l.entry_id = e.id
  GROUP BY y.id
  ORDER BY y.year`;

async function writeAudit(db, req, { action, oldValues = null, newValues = null }) {
  await db.query(
    'INSERT INTO ledger_audit (entry_id, action, old_values, new_values, user_id, user_name) VALUES (NULL, $1, $2, $3, $4, $5)',
    [action, oldValues && JSON.stringify(oldValues), newValues && JSON.stringify(newValues), req ? currentUserId(req) : null, req ? recorderName(req.user) : 'System']
  );
}

/**
 * Sets every carried, open year's beginning balance to the ending balance of
 * the year before it, oldest first (so a change runs on through the years).
 * Call it inside the transaction that changed the ledger, after the change.
 */
export async function carryBalances(client, req = null) {
  const years = (await client.query(TOTALS)).rows;
  let previousEnding = null;
  let previousYear = null;
  for (const year of years) {
    let beginning = toCents(year.beginning);
    if (year.carried && !year.closed && previousEnding !== null && beginning !== previousEnding) {
      await client.query('UPDATE ledger_years SET beginning_balance = $2::numeric, updated_at = NOW() WHERE id = $1', [year.id, centsToString(previousEnding)]);
      await writeAudit(client, req, {
        action: 'BEGINNING_CARRIED',
        oldValues: { year: year.year, beginningBalance: year.beginning },
        newValues: { year: year.year, beginningBalance: centsToString(previousEnding), from: `ending balance of ${previousYear}` },
      });
      beginning = previousEnding;
    }
    previousEnding = beginning + toCents(year.net);
    previousYear = year.year;
  }
}

/** The ending balance of the last year before `year` in the ledger, in centavos (null when there is none). */
export async function endingBefore(db, year) {
  const years = (await db.query(TOTALS)).rows.filter((row) => row.year < year);
  const last = years[years.length - 1];
  return last ? toCents(last.beginning) + toCents(last.net) : null;
}

// The year this instance last found in the ledger, so the check is one query per instance per year.
let startedYear = null;

/**
 * On January 1 (the first time the app is used in a new year): adds the year
 * to the Cash Ledger when the year before it is there and it is not, with the
 * ending balance of the year before as its beginning balance, carried. Never
 * throws: the page that called it loads whatever happens here.
 */
export async function startLedgerYear({ year = Number(todayDateOnly().slice(0, 4)) } = {}) {
  if (startedYear === year) return null;
  try {
    const added = await withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['cash-ledger-new-year']);
      if ((await client.query('SELECT 1 FROM ledger_years WHERE year = $1', [year])).rowCount) return null;
      if (!(await client.query('SELECT 1 FROM ledger_years WHERE year = $1', [year - 1])).rowCount) return null;
      const beginning = await endingBefore(client, year);
      const row = (await client.query(
        'INSERT INTO ledger_years (year, beginning_balance, beginning_carried) VALUES ($1, $2::numeric, TRUE) ON CONFLICT (year) DO NOTHING RETURNING id',
        [year, centsToString(beginning)]
      )).rows[0];
      if (!row) return null;
      await writeAudit(client, null, { action: 'YEAR_ADDED', newValues: { year, beginningBalance: centsToString(beginning), from: `ending balance of ${year - 1}`, by: 'the system on January 1' } });
      return { year, beginningBalance: centsToString(beginning) };
    });
    startedYear = year;
    return added;
  } catch (error) {
    console.error('Cash Ledger: could not add the new year:', error instanceof Error ? error.message : error);
    return null;
  }
}

