// Financial Record: one saved copy of each record (the harvester ledgers and the
// trucking record) that every administrator opens. The web app computes every
// total from the rows; the server keeps the record as sent and refuses a save
// made from an older copy than the one saved, unless it is sent with replace.
import { query, withTransaction } from '../config/db.js';
import { createAuditLog } from '../utils/audit.js';
import { badRequest, currentUserId, getRequestMeta } from '../utils/http.js';
import { recorderName } from '../utils/people.js';

export const KINDS = { harvesters: 'harvester ledgers', trucking: 'trucking record' };
const MAX_SHEETS = 200;
const MAX_ROWS = 20000;

function kindOf(req) {
  const kind = String(req.params.kind || '');
  if (!Object.hasOwn(KINDS, kind)) throw badRequest('Unknown record. Use harvesters or trucking.');
  return kind;
}

/** The record as sent, or a 400: an object with a list of sheets, each with a list of rows. */
export function validateBook(book) {
  if (!book || typeof book !== 'object' || Array.isArray(book)) throw badRequest('The record is missing.');
  if (!Array.isArray(book.sheets) || !book.sheets.length) throw badRequest('The record has no sheets.');
  if (book.sheets.length > MAX_SHEETS) throw badRequest(`A record can have at most ${MAX_SHEETS} sheets.`);
  let rows = 0;
  for (const sheet of book.sheets) {
    if (!sheet || typeof sheet !== 'object' || Array.isArray(sheet) || !Array.isArray(sheet.rows)) throw badRequest('A sheet of the record cannot be read.');
    rows += sheet.rows.length;
  }
  if (rows > MAX_ROWS) throw badRequest(`A record can have at most ${MAX_ROWS} rows.`);
  return { sheets: book.sheets.length, rows };
}

const SELECT = `SELECT data AS book, version, updated_by_name AS "savedBy", updated_at AS "savedAt" FROM financial_record_books WHERE kind = $1`;

export async function getFinancialRecord(req, res) {
  const kind = kindOf(req);
  const row = (await query(SELECT, [kind])).rows[0];
  res.json({ success: true, data: row ?? { book: null, version: 0, savedBy: null, savedAt: null } });
}

export async function saveFinancialRecord(req, res) {
  const kind = kindOf(req);
  const { book, baseVersion, replace } = req.body ?? {};
  const counts = validateBook(book);
  const base = Number(baseVersion);
  if (!Number.isInteger(base) || base < 0) throw badRequest('baseVersion is required.');
  const name = recorderName(req.user);
  const meta = getRequestMeta(req);

  const result = await withTransaction(async (client) => {
    // One save of a record at a time, including the first (no row to lock yet).
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`financial-record:${kind}`]);
    const current = (await client.query(`${SELECT} FOR UPDATE`, [kind])).rows[0];
    const currentVersion = current?.version ?? 0;
    if (currentVersion !== base && replace !== true) {
      return { stale: { version: currentVersion, savedBy: current?.savedBy ?? null, savedAt: current?.savedAt ?? null } };
    }
    const saved = (await client.query(
      `INSERT INTO financial_record_books (kind, data, version, updated_by, updated_by_name, updated_at)
       VALUES ($1, $2, 1, $3, $4, NOW())
       ON CONFLICT (kind) DO UPDATE SET data = EXCLUDED.data, version = financial_record_books.version + 1,
         updated_by = EXCLUDED.updated_by, updated_by_name = EXCLUDED.updated_by_name, updated_at = NOW()
       RETURNING version, updated_by_name AS "savedBy", updated_at AS "savedAt"`,
      [kind, JSON.stringify(book), currentUserId(req), name]
    )).rows[0];
    await createAuditLog({
      client,
      user: req.user,
      action: 'FINANCIAL_RECORD_SAVED',
      module: 'Finance',
      entityType: 'financial_record',
      entityId: kind,
      description: `Saved the ${KINDS[kind]}: ${counts.sheets} ${counts.sheets === 1 ? 'sheet' : 'sheets'}, ${counts.rows} ${counts.rows === 1 ? 'row' : 'rows'}${currentVersion !== base ? ` (replaced the copy ${current?.savedBy ?? 'another administrator'} saved)` : ''}.`,
      oldValues: current ? { version: currentVersion, savedBy: current.savedBy, savedAt: current.savedAt } : {},
      newValues: { version: saved.version, sheets: counts.sheets, rows: counts.rows },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return { saved };
  });

  if (result.stale) {
    return res.status(409).json({
      success: false,
      code: 'STALE_COPY',
      message: `${result.stale.savedBy || 'Another administrator'} saved the ${KINDS[kind]} after you opened it.`,
      ...result.stale,
    });
  }
  return res.json({ success: true, message: 'Saved.', data: result.saved });
}
