// Audited Financial Statements: Settings > AFS. Administrators upload the files
// of each year's AFS, open them, change their title or year, and remove them.
// See sql/090_audited_financial_statements.sql.
import { query, withTransaction } from '../config/db.js';
import { createAuditLog } from '../utils/audit.js';
import { todayDateOnly } from '../utils/dates.js';
import { displayName } from '../utils/people.js';
import { badRequest, cleanString, currentUserId, getRequestMeta, notFound, parseId } from '../utils/http.js';
import { assertValidUpload, BUCKETS, removeFile, safeOriginalName, sendStoredFile, uploadFile } from '../services/storage.js';
import { AFS_FILE_TYPES } from './upload.js';

const FIRST_YEAR = 2000;
const thisYear = () => Number(todayDateOnly().slice(0, 4));

// The year a statement covers: 2000 up to this year (an AFS comes after its year ends,
// but a draft of the current year may be kept too).
export function parseAfsYear(value) {
  const latest = thisYear();
  const year = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isInteger(year) || year < FIRST_YEAR || year > latest) throw badRequest(`Choose a year from ${FIRST_YEAR} to ${latest}.`);
  return year;
}

const titleFromFile = (name) => safeOriginalName(name).replace(/\.[^.]+$/, '') || 'Audited Financial Statement';

const COLUMNS = `a.id, a.year, a.title, a.original_file_name AS "fileName", a.mime_type AS "mimeType", a.file_size AS "fileSize",
  a.created_at AS "uploadedAt", (SELECT ${displayName('u')} FROM users u WHERE u.id = a.uploaded_by) AS "uploadedBy"`;
const toStatement = (row) => ({ ...row, fileSize: Number(row.fileSize) });

// GET /api/afs[?year=2025]: every file, newest year first.
export async function listStatements(req, res) {
  const year = req.query.year === undefined || req.query.year === '' ? null : parseAfsYear(req.query.year);
  const rows = await query(
    `SELECT ${COLUMNS} FROM audited_financial_statements a
     WHERE a.deleted_at IS NULL AND ($1::int IS NULL OR a.year = $1)
     ORDER BY a.year DESC, a.created_at, a.id LIMIT 1000`,
    [year]
  );
  return res.json({ success: true, data: rows.rows.map(toStatement) });
}

// POST /api/afs (multipart: file, year, title?)
export async function uploadStatement(req, res) {
  const file = req.file;
  assertValidUpload(file, AFS_FILE_TYPES, 'file');
  const year = parseAfsYear(req.body?.year);
  const title = cleanString(req.body?.title, 255) || titleFromFile(file.originalname);
  const reference = await uploadFile({ bucket: BUCKETS.legalDocuments, folder: 'afs', file });
  try {
    const statement = await withTransaction(async (client) => {
      const { id } = (await client.query(
        `INSERT INTO audited_financial_statements (year, title, original_file_name, stored_file_path, mime_type, file_size, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [year, title, safeOriginalName(file.originalname), reference, file.mimetype, file.size, currentUserId(req)]
      )).rows[0];
      await createAuditLog({
        client, user: req.user, action: 'AFS_UPLOADED', module: 'Settings', entityType: 'audited_financial_statement', entityId: String(id),
        description: `Uploaded the ${year} Audited Financial Statement file "${title}"`, newValues: { year, title, fileName: safeOriginalName(file.originalname) }, ...getRequestMeta(req),
      });
      return (await client.query(`SELECT ${COLUMNS} FROM audited_financial_statements a WHERE a.id = $1`, [id])).rows[0];
    });
    return res.status(201).json({ success: true, data: toStatement(statement), message: 'File uploaded.' });
  } catch (error) {
    await removeFile(reference);
    throw error;
  }
}

// GET /api/afs/:id/file
export async function downloadStatement(req, res) {
  const id = parseId(req.params.id, 'file ID');
  const row = (await query(
    'SELECT stored_file_path, mime_type, original_file_name FROM audited_financial_statements WHERE id = $1 AND deleted_at IS NULL',
    [id]
  )).rows[0];
  if (!row) throw notFound('File not found.');
  const sent = await sendStoredFile(res, { reference: row.stored_file_path, mimeType: row.mime_type, fileName: row.original_file_name });
  if (!sent) throw notFound('The stored file is no longer available.');
  return undefined;
}

// PATCH /api/afs/:id { title?, year? }
export async function updateStatement(req, res) {
  const id = parseId(req.params.id, 'file ID');
  const body = req.body ?? {};
  const title = body.title === undefined ? undefined : cleanString(body.title, 255);
  if (title !== undefined && !title) throw badRequest('Enter the title of the file.');
  const year = body.year === undefined ? undefined : parseAfsYear(body.year);
  const statement = await withTransaction(async (client) => {
    const before = (await client.query('SELECT * FROM audited_financial_statements WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id])).rows[0];
    if (!before) throw notFound('File not found.');
    const next = { title: title ?? before.title, year: year ?? before.year };
    await client.query('UPDATE audited_financial_statements SET title = $2, year = $3 WHERE id = $1', [id, next.title, next.year]);
    await createAuditLog({
      client, user: req.user, action: 'AFS_UPDATED', module: 'Settings', entityType: 'audited_financial_statement', entityId: String(id),
      description: `Updated the Audited Financial Statement file "${next.title}" (${next.year})`,
      oldValues: { title: before.title, year: before.year }, newValues: next, ...getRequestMeta(req),
    });
    return (await client.query(`SELECT ${COLUMNS} FROM audited_financial_statements a WHERE a.id = $1`, [id])).rows[0];
  });
  return res.json({ success: true, data: toStatement(statement), message: 'File updated.' });
}

// DELETE /api/afs/:id: the row is kept (deleted_at), the stored file is removed.
export async function deleteStatement(req, res) {
  const id = parseId(req.params.id, 'file ID');
  const row = await withTransaction(async (client) => {
    const removed = (await client.query(
      'UPDATE audited_financial_statements SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING id, year, title, stored_file_path',
      [id]
    )).rows[0];
    if (!removed) throw notFound('File not found.');
    await createAuditLog({
      client, user: req.user, action: 'AFS_DELETED', module: 'Settings', entityType: 'audited_financial_statement', entityId: String(id),
      description: `Deleted the ${removed.year} Audited Financial Statement file "${removed.title}"`, oldValues: { year: removed.year, title: removed.title }, ...getRequestMeta(req),
    });
    return removed;
  });
  await removeFile(row.stored_file_path);
  return res.json({ success: true, message: 'File deleted.' });
}
