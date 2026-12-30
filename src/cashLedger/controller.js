// Cash Ledger: the office's cash book (receipts and disbursements with a
// running balance), a module of its own. It reads and writes only the ledger_*
// tables and keeps its own history in ledger_audit. Only income.js is read
// from outside (the dashboard's Overall Income and the Patronage & Dividends
// pools), and it only reads; the dashboard also calls carry.js's startLedgerYear
// (the new year on January 1). The ending balance of a year is the beginning
// balance of the next (carry.js). Debit, credit, balances and totals are never stored: the web app
// adds them up from the lines, and the year totals here are summed in SQL.
import { query, withTransaction } from '../config/db.js';
import { badRequest, cleanString, conflict, currentUserId, notFound, parseId } from '../utils/http.js';
import { centsToString, toCents } from '../utils/money.js';
import { recorderName } from '../utils/people.js';
import { CATEGORY_TYPES, ENTRY_TYPES, cleanText, numberKey, parseAmountCents, validateEntry } from './validation.js';
import { carryBalances, endingBefore, startLedgerYear } from './carry.js';

const MAX_IMPORT_ENTRIES = 5000;

// ---------- shared pieces ----------

async function audit(client, req, { entryId = null, action, oldValues = null, newValues = null }) {
  await client.query(
    `INSERT INTO ledger_audit (entry_id, action, old_values, new_values, user_id, user_name) VALUES ($1, $2, $3, $4, $5, $6)`,
    [entryId, action, oldValues && JSON.stringify(oldValues), newValues && JSON.stringify(newValues), currentUserId(req), recorderName(req.user)]
  );
}

const YEAR_SELECT = `
  SELECT y.id, y.year, y.beginning_balance::text AS "beginningBalance", y.beginning_carried AS "beginningCarried", y.is_closed AS "isClosed",
         y.cash_in_bank::text AS "cashInBank", y.cash_in_bank_at AS "cashInBankAt", y.cash_in_bank_by AS "cashInBankBy",
         (SELECT COUNT(*) FROM ledger_entries e WHERE e.year_id = y.id)::int AS "entryCount",
         COALESCE(t.receipts, 0)::text AS receipts, COALESCE(t.disbursements, 0)::text AS disbursements,
         (y.beginning_balance + COALESCE(t.receipts, 0) - COALESCE(t.disbursements, 0))::text AS "endingBalance"
  FROM ledger_years y
  LEFT JOIN LATERAL (
    SELECT SUM(l.amount) FILTER (WHERE e.entry_type = 'receipt') AS receipts,
           SUM(l.amount) FILTER (WHERE e.entry_type = 'disbursement') AS disbursements
    FROM ledger_entries e JOIN ledger_entry_lines l ON l.entry_id = e.id
    WHERE e.year_id = y.id
  ) t ON TRUE`;

const ENTRY_SELECT = `
  SELECT e.id, e.year_id AS "yearId", TO_CHAR(e.entry_date, 'YYYY-MM-DD') AS "entryDate", e.entry_type AS "entryType",
         e.particulars, e.or_no AS "orNo", e.cv_no AS "cvNo", e.remarks, e.import_id AS "importId",
         e.created_by AS "createdBy", e.updated_by AS "updatedBy", e.created_at AS "createdAt", e.updated_at AS "updatedAt",
         COALESCE((SELECT json_agg(json_build_object('categoryId', l.category_id, 'amount', l.amount::text) ORDER BY l.id)
                   FROM ledger_entry_lines l WHERE l.entry_id = e.id), '[]'::json) AS lines
  FROM ledger_entries e`;

async function lockYear(client, yearId) {
  const year = (await client.query('SELECT id, year, beginning_balance::text AS beginning_balance, beginning_carried, is_closed FROM ledger_years WHERE id = $1 FOR UPDATE', [yearId])).rows[0];
  if (!year) throw notFound('Year not found.');
  return year;
}

function refuseClosed(year) {
  if (year.is_closed) throw conflict(`${year.year} is closed. Reopen it under Settings > Year and balance to change its entries.`);
}

async function categoryMap(client) {
  const rows = (await client.query('SELECT id, type, name, is_active FROM ledger_categories')).rows;
  return new Map(rows.map((row) => [row.id, row]));
}

// What the history keeps of an entry: its fields and its lines by category name.
function entryValues(entry, categories) {
  return {
    entryDate: entry.entryDate, entryType: entry.entryType, particulars: entry.particulars, orNo: entry.orNo, cvNo: entry.cvNo, remarks: entry.remarks,
    lines: entry.lines.map((line) => ({ category: categories.get(Number(line.categoryId))?.name ?? `#${line.categoryId}`, amount: line.amount })),
    total: centsToString(entry.lines.reduce((sum, line) => sum + toCents(line.amount), 0)),
  };
}

// 409 when the OR# or CV# is already used in the year by another entry.
async function refuseTakenNumbers(client, yearId, entry, exceptId = 0) {
  for (const [column, label, value] of [['or_no', 'OR#', entry.orNo], ['cv_no', 'CV#', entry.cvNo]]) {
    if (!value) continue;
    const taken = (await client.query(
      `SELECT particulars, TO_CHAR(entry_date, 'YYYY-MM-DD') AS date FROM ledger_entries WHERE year_id = $1 AND upper(${column}) = $2 AND id <> $3 LIMIT 1`,
      [yearId, numberKey(value), exceptId]
    )).rows[0];
    if (taken) throw conflict(`${label} ${value} is already used (${taken.particulars}, ${taken.date}).`);
  }
}

async function insertLines(client, entryId, lines) {
  await client.query(
    'INSERT INTO ledger_entry_lines (entry_id, category_id, amount) SELECT $1, * FROM unnest($2::int[], $3::numeric[])',
    [entryId, lines.map((line) => line.categoryId), lines.map((line) => line.amount)]
  );
}

const loadEntry = async (client, id) => (await client.query(`${ENTRY_SELECT} WHERE e.id = $1`, [id])).rows[0];

// ---------- years ----------

// GET /api/cash-ledger/years : every year with its totals, newest first.
// On January 1 the new year is added first, carried from the ending balance of the year before.
export async function listYears(req, res) {
  await startLedgerYear();
  const rows = (await query(`${YEAR_SELECT} ORDER BY y.year DESC`)).rows;
  return res.json({ success: true, data: rows });
}

// POST /api/cash-ledger/years { year, beginningBalance? }
// Without a beginning balance it is the ending balance of the year before, carried (kept in step
// with it); 0 for the first year.
export async function createYear(req, res) {
  const year = Number(req.body?.year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw badRequest('Enter a year from 2000 to 2100.');
  const typed = req.body?.beginningBalance;
  const given = typed === undefined || typed === null || String(typed).trim() === '' ? null : parseAmountCents(typed, { allowNegative: true, allowZero: true });
  if (given === null && !(typed === undefined || typed === null || String(typed).trim() === '')) throw badRequest('Enter the beginning balance as an amount with at most two decimals.');

  const row = await withTransaction(async (client) => {
    if ((await client.query('SELECT 1 FROM ledger_years WHERE year = $1', [year])).rowCount) throw conflict(`${year} is already in the ledger.`);
    const previousEnding = given === null ? await endingBefore(client, year) : null;
    const beginning = given ?? previousEnding ?? 0;
    const carried = given === null && previousEnding !== null;
    const id = (await client.query('INSERT INTO ledger_years (year, beginning_balance, beginning_carried) VALUES ($1, $2::numeric, $3) RETURNING id', [year, centsToString(beginning), carried])).rows[0].id;
    await audit(client, req, { action: 'YEAR_ADDED', newValues: { year, beginningBalance: centsToString(beginning), ...(carried ? { from: 'ending balance of the year before' } : {}) } });
    // A year added between two others: a carried year after it now carries from it.
    await carryBalances(client, req);
    return (await client.query(`${YEAR_SELECT} WHERE y.id = $1`, [id])).rows[0];
  });
  return res.status(201).json({ success: true, data: row, message: `${year} added.` });
}

// PATCH /api/cash-ledger/years/:id { beginningBalance?, beginningCarried?, isClosed? }
// A beginning balance typed in stays as typed; beginningCarried: true makes it the ending
// balance of the year before again (kept in step).
export async function updateYear(req, res) {
  const id = parseId(req.params.id, 'year ID');
  const body = req.body ?? {};
  const row = await withTransaction(async (client) => {
    const year = await lockYear(client, id);
    const changes = {};
    if (body.beginningBalance !== undefined) {
      const cents = parseAmountCents(body.beginningBalance, { allowNegative: true, allowZero: true });
      if (cents === null) throw badRequest('Enter the beginning balance as an amount with at most two decimals.');
      refuseClosed(year);
      if (cents !== toCents(year.beginning_balance)) changes.beginningBalance = centsToString(cents);
      if (year.beginning_carried) changes.beginningCarried = false;
    }
    if (body.beginningCarried !== undefined && body.beginningBalance === undefined) {
      if (typeof body.beginningCarried !== 'boolean') throw badRequest('beginningCarried must be true or false.');
      if (body.beginningCarried !== year.beginning_carried) {
        refuseClosed(year);
        if (body.beginningCarried && (await endingBefore(client, year.year)) === null) throw badRequest(`${year.year} is the first year in the ledger: there is no ending balance to carry. Type its beginning balance.`);
        changes.beginningCarried = body.beginningCarried;
      }
    }
    if (body.isClosed !== undefined) {
      if (typeof body.isClosed !== 'boolean') throw badRequest('isClosed must be true or false.');
      if (body.isClosed !== year.is_closed) changes.isClosed = body.isClosed;
    }
    if (Object.keys(changes).length) {
      await client.query(
        `UPDATE ledger_years SET beginning_balance = COALESCE($2::numeric, beginning_balance), is_closed = COALESCE($3, is_closed),
           beginning_carried = COALESCE($4, beginning_carried), updated_at = NOW() WHERE id = $1`,
        [id, changes.beginningBalance ?? null, changes.isClosed ?? null, changes.beginningCarried ?? null]
      );
      const action = changes.isClosed === true ? 'YEAR_CLOSED' : changes.isClosed === false ? 'YEAR_REOPENED' : 'YEAR_UPDATED';
      await audit(client, req, {
        action, oldValues: { year: year.year, beginningBalance: year.beginning_balance, beginningCarried: year.beginning_carried, isClosed: year.is_closed }, newValues: { year: year.year, ...changes },
      });
      // Carried again: its beginning balance is set now. Changed: the carried years after it follow.
      // Reopened: a carried year catches up with the year before.
      await carryBalances(client, req);
    }
    return (await client.query(`${YEAR_SELECT} WHERE y.id = $1`, [id])).rows[0];
  });
  return res.json({ success: true, data: row, message: 'Year saved.' });
}

// PUT /api/cash-ledger/years/:id/cash-in-bank { cashInBank } : the year's cash in bank, typed in on the
// Ledger tab. A figure beside the cash book, not an entry: no balance or total changes. Empty or null clears it.
export async function updateCashInBank(req, res) {
  const id = parseId(req.params.id, 'year ID');
  const typed = req.body?.cashInBank;
  const clear = typed === null || typed === undefined || String(typed).trim() === '';
  const cents = clear ? null : parseAmountCents(typed, { allowZero: true });
  if (!clear && cents === null) throw badRequest('Enter the cash in bank as an amount with at most two decimals.');
  const row = await withTransaction(async (client) => {
    const year = await lockYear(client, id);
    if (year.is_closed) throw conflict(`${year.year} is closed. Reopen it under Settings > Year and balance to change its cash in bank.`);
    const before = (await client.query('SELECT cash_in_bank::text AS amount FROM ledger_years WHERE id = $1', [id])).rows[0].amount;
    const after = cents === null ? null : centsToString(cents);
    if ((before === null ? null : toCents(before)) !== cents) {
      await client.query('UPDATE ledger_years SET cash_in_bank = $2::numeric, cash_in_bank_at = NOW(), cash_in_bank_by = $3, updated_at = NOW() WHERE id = $1', [id, after, recorderName(req.user)]);
      await audit(client, req, { action: 'CASH_IN_BANK', oldValues: { year: year.year, cashInBank: before }, newValues: { year: year.year, cashInBank: after } });
    }
    return (await client.query(`${YEAR_SELECT} WHERE y.id = $1`, [id])).rows[0];
  });
  return res.json({ success: true, data: row, message: 'Cash in bank saved.' });
}

// DELETE /api/cash-ledger/years/:id : only a year added by mistake, with no entries and no imports.
export async function deleteYear(req, res) {
  const id = parseId(req.params.id, 'year ID');
  await withTransaction(async (client) => {
    const year = await lockYear(client, id);
    if ((await client.query('SELECT 1 FROM ledger_entries WHERE year_id = $1 LIMIT 1', [id])).rowCount) throw conflict(`${year.year} has entries and cannot be removed.`);
    if ((await client.query('SELECT 1 FROM ledger_imports WHERE year_id = $1 LIMIT 1', [id])).rowCount) throw conflict(`${year.year} has an import in its history and cannot be removed.`);
    await client.query('DELETE FROM ledger_years WHERE id = $1', [id]);
    await audit(client, req, { action: 'YEAR_REMOVED', oldValues: { year: year.year, beginningBalance: year.beginning_balance } });
    await carryBalances(client, req);
  });
  return res.json({ success: true, message: 'Year removed.' });
}

// ---------- categories ----------

const CATEGORY_SELECT = `
  SELECT c.id, c.type, c.name, c.sort_order AS "sortOrder", c.is_active AS "isActive",
         (SELECT COUNT(*) FROM ledger_entry_lines l WHERE l.category_id = c.id)::int AS uses
  FROM ledger_categories c`;

// GET /api/cash-ledger/categories : all of them, deactivated ones too, in their order.
export async function listCategories(req, res) {
  const rows = (await query(`${CATEGORY_SELECT} ORDER BY c.type DESC, c.sort_order, c.id`)).rows;
  return res.json({ success: true, data: rows });
}

const categoryName = (value) => cleanText(value, 100);
async function saveCategoryName(client, sql, params, name) {
  try {
    return (await client.query(sql, params)).rows[0];
  } catch (error) {
    if (error?.code === '23505') throw conflict(`There is already a category named "${name}".`);
    throw error;
  }
}

// POST /api/cash-ledger/categories { type, name } : added at the end of its list.
export async function createCategory(req, res) {
  const type = cleanString(req.body?.type, 10);
  const name = categoryName(req.body?.name);
  if (!CATEGORY_TYPES.includes(type)) throw badRequest('Choose Income or Expense.');
  if (!name) throw badRequest('Enter the name of the category.');
  const row = await withTransaction(async (client) => {
    const inserted = await saveCategoryName(client,
      `INSERT INTO ledger_categories (type, name, sort_order)
       VALUES ($1::varchar, $2, COALESCE((SELECT MAX(sort_order) FROM ledger_categories WHERE type = $1::varchar), 0) + 10) RETURNING id`,
      [type, name], name);
    await audit(client, req, { action: 'CATEGORY_ADDED', newValues: { type, name } });
    return (await client.query(`${CATEGORY_SELECT} WHERE c.id = $1`, [inserted.id])).rows[0];
  });
  return res.status(201).json({ success: true, data: row, message: 'Category added.' });
}

// PATCH /api/cash-ledger/categories/:id { name?, isActive? }
export async function updateCategory(req, res) {
  const id = parseId(req.params.id, 'category ID');
  const body = req.body ?? {};
  const row = await withTransaction(async (client) => {
    const before = (await client.query('SELECT id, type, name, is_active FROM ledger_categories WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!before) throw notFound('Category not found.');
    const name = body.name === undefined ? before.name : categoryName(body.name);
    if (!name) throw badRequest('Enter the name of the category.');
    if (body.isActive !== undefined && typeof body.isActive !== 'boolean') throw badRequest('isActive must be true or false.');
    const isActive = body.isActive ?? before.is_active;
    if (name !== before.name || isActive !== before.is_active) {
      await saveCategoryName(client, 'UPDATE ledger_categories SET name = $2, is_active = $3 WHERE id = $1 RETURNING id', [id, name, isActive], name);
      const action = name !== before.name ? 'CATEGORY_RENAMED' : isActive ? 'CATEGORY_ACTIVATED' : 'CATEGORY_DEACTIVATED';
      await audit(client, req, { action, oldValues: { type: before.type, name: before.name, isActive: before.is_active }, newValues: { type: before.type, name, isActive } });
    }
    return (await client.query(`${CATEGORY_SELECT} WHERE c.id = $1`, [id])).rows[0];
  });
  return res.json({ success: true, data: row, message: 'Category saved.' });
}

// PUT /api/cash-ledger/categories/order { type, ids } : every category of the type, in the new order.
export async function reorderCategories(req, res) {
  const type = cleanString(req.body?.type, 10);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : [];
  if (!CATEGORY_TYPES.includes(type)) throw badRequest('Choose Income or Expense.');
  await withTransaction(async (client) => {
    const current = (await client.query('SELECT id FROM ledger_categories WHERE type = $1 FOR UPDATE', [type])).rows.map((row) => row.id);
    const same = ids.length === current.length && new Set(ids).size === ids.length && ids.every((id) => current.includes(id));
    if (!same) throw conflict('The categories changed meanwhile. Reload the page and try again.');
    await client.query(
      'UPDATE ledger_categories c SET sort_order = o.ord * 10 FROM unnest($1::int[]) WITH ORDINALITY AS o(id, ord) WHERE c.id = o.id',
      [ids]
    );
    await audit(client, req, { action: 'CATEGORIES_REORDERED', newValues: { type, ids } });
  });
  const rows = (await query(`${CATEGORY_SELECT} ORDER BY c.type DESC, c.sort_order, c.id`)).rows;
  return res.json({ success: true, data: rows, message: 'Order saved.' });
}

// DELETE /api/cash-ledger/categories/:id : only a category no entry uses; a used one is deactivated instead.
export async function deleteCategory(req, res) {
  const id = parseId(req.params.id, 'category ID');
  await withTransaction(async (client) => {
    const before = (await client.query('SELECT id, type, name FROM ledger_categories WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!before) throw notFound('Category not found.');
    const uses = Number((await client.query('SELECT COUNT(*) FROM ledger_entry_lines WHERE category_id = $1', [id])).rows[0].count);
    if (uses) throw conflict(`${before.name} is used on ${uses} ${uses === 1 ? 'entry' : 'entries'}. Turn it off instead.`);
    await client.query('DELETE FROM ledger_categories WHERE id = $1', [id]);
    await audit(client, req, { action: 'CATEGORY_DELETED', oldValues: { type: before.type, name: before.name } });
  });
  return res.json({ success: true, message: 'Category deleted.' });
}

// ---------- entries ----------

// GET /api/cash-ledger/years/:id/entries : every entry of the year with its lines,
// in ledger order (date, then the order entered).
export async function listEntries(req, res) {
  const id = parseId(req.params.id, 'year ID');
  const year = (await query(`${YEAR_SELECT} WHERE y.id = $1`, [id])).rows[0];
  if (!year) throw notFound('Year not found.');
  const rows = (await query(`${ENTRY_SELECT} WHERE e.year_id = $1 ORDER BY e.entry_date, e.id`, [id])).rows;
  return res.json({ success: true, data: { year, entries: rows } });
}

// GET /api/cash-ledger/entries/:id
export async function getEntry(req, res) {
  const id = parseId(req.params.id, 'entry ID');
  const entry = await loadEntry({ query }, id);
  if (!entry) throw notFound('Entry not found.');
  return res.json({ success: true, data: entry });
}

// POST /api/cash-ledger/entries { yearId, entryDate, entryType, particulars, orNo?, cvNo?, remarks?, lines: [{ categoryId, amount }] }
export async function createEntry(req, res) {
  const yearId = parseId(req.body?.yearId, 'year');
  const entry = await withTransaction(async (client) => {
    const year = await lockYear(client, yearId);
    refuseClosed(year);
    const categories = await categoryMap(client);
    const clean = validateEntry(req.body, { year, categories });
    await refuseTakenNumbers(client, yearId, clean);
    const who = recorderName(req.user);
    const id = (await client.query(
      `INSERT INTO ledger_entries (year_id, entry_date, entry_type, particulars, or_no, cv_no, remarks, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING id`,
      [yearId, clean.entryDate, clean.entryType, clean.particulars, clean.orNo, clean.cvNo, clean.remarks, who]
    )).rows[0].id;
    await insertLines(client, id, clean.lines);
    const saved = await loadEntry(client, id);
    await audit(client, req, { entryId: id, action: 'CREATED', newValues: entryValues(saved, categories) });
    await carryBalances(client, req);
    return saved;
  });
  return res.status(201).json({ success: true, data: entry, message: entry.entryType === 'receipt' ? 'Receipt saved.' : 'Disbursement saved.' });
}

// The entry's year, locked; then the entry itself, locked.
async function lockEntry(client, id) {
  const found = (await client.query('SELECT year_id FROM ledger_entries WHERE id = $1', [id])).rows[0];
  if (!found) throw notFound('Entry not found.');
  const year = await lockYear(client, found.year_id);
  if (!(await client.query('SELECT 1 FROM ledger_entries WHERE id = $1 FOR UPDATE', [id])).rowCount) throw notFound('Entry not found.');
  return { year, before: await loadEntry(client, id) };
}

// PUT /api/cash-ledger/entries/:id : the whole entry, as for a new one. It stays in its year.
export async function updateEntry(req, res) {
  const id = parseId(req.params.id, 'entry ID');
  const entry = await withTransaction(async (client) => {
    const { year, before } = await lockEntry(client, id);
    refuseClosed(year);
    const categories = await categoryMap(client);
    const clean = validateEntry(req.body, { year, categories, keepCategoryIds: new Set(before.lines.map((line) => Number(line.categoryId))) });
    await refuseTakenNumbers(client, year.id, clean, id);
    await client.query(
      `UPDATE ledger_entries SET entry_date = $2, entry_type = $3, particulars = $4, or_no = $5, cv_no = $6, remarks = $7, updated_by = $8, updated_at = NOW()
       WHERE id = $1`,
      [id, clean.entryDate, clean.entryType, clean.particulars, clean.orNo, clean.cvNo, clean.remarks, recorderName(req.user)]
    );
    await client.query('DELETE FROM ledger_entry_lines WHERE entry_id = $1', [id]);
    await insertLines(client, id, clean.lines);
    const saved = await loadEntry(client, id);
    await audit(client, req, { entryId: id, action: 'UPDATED', oldValues: entryValues(before, categories), newValues: entryValues(saved, categories) });
    await carryBalances(client, req);
    return saved;
  });
  return res.json({ success: true, data: entry, message: 'Entry saved.' });
}

// DELETE /api/cash-ledger/entries/:id : the history keeps what it was.
export async function deleteEntry(req, res) {
  const id = parseId(req.params.id, 'entry ID');
  await withTransaction(async (client) => {
    const { year, before } = await lockEntry(client, id);
    refuseClosed(year);
    const categories = await categoryMap(client);
    await client.query('DELETE FROM ledger_entries WHERE id = $1', [id]);
    await audit(client, req, { entryId: id, action: 'DELETED', oldValues: entryValues(before, categories) });
    await carryBalances(client, req);
  });
  return res.json({ success: true, message: 'Entry deleted.' });
}

// GET /api/cash-ledger/entries/:id/history : its changes, newest first, and the import it came from.
export async function entryHistory(req, res) {
  const id = parseId(req.params.id, 'entry ID');
  const events = (await query(
    `SELECT id, action, old_values AS "oldValues", new_values AS "newValues", user_name AS "userName", created_at AS "createdAt"
     FROM ledger_audit WHERE entry_id = $1 ORDER BY created_at DESC, id DESC`,
    [id]
  )).rows;
  const imported = (await query(
    `SELECT i.id, i.file_name AS "fileName", i.imported_by AS "importedBy", i.imported_at AS "importedAt"
     FROM ledger_entries e JOIN ledger_imports i ON i.id = e.import_id WHERE e.id = $1`,
    [id]
  )).rows[0] ?? null;
  return res.json({ success: true, data: { events, imported } });
}

// GET /api/cash-ledger/particulars : names already used, most used first, for the autocomplete.
// Spelled as on the newest entry when the same name was typed in different cases.
export async function listParticulars(req, res) {
  const rows = (await query(
    `SELECT (array_agg(particulars ORDER BY entry_date DESC, id DESC))[1] AS name, COUNT(*)::int AS uses
     FROM ledger_entries GROUP BY lower(particulars) ORDER BY COUNT(*) DESC, 1 LIMIT 3000`
  )).rows;
  return res.json({ success: true, data: rows });
}

// GET /api/cash-ledger/last-entry?particulars=&type=&exclude= : the categories of the payee's
// newest entry of that type (any year), for "Load categories from last entry of this payee".
export async function lastEntryOfPayee(req, res) {
  const particulars = cleanText(req.query.particulars, 300);
  const type = cleanString(req.query.type, 20);
  const exclude = Number(req.query.exclude) || 0;
  if (!particulars) throw badRequest('Enter the particulars first.');
  if (!ENTRY_TYPES.includes(type)) throw badRequest('Choose Receipt or Disbursement.');
  const entry = (await query(
    `${ENTRY_SELECT} WHERE lower(e.particulars) = lower($1) AND e.entry_type = $2 AND e.id <> $3 ORDER BY e.entry_date DESC, e.id DESC LIMIT 1`,
    [particulars, type, exclude]
  )).rows[0] ?? null;
  return res.json({ success: true, data: entry });
}

// ---------- import of the Excel cash book ----------

const IMPORT_SELECT = `
  SELECT i.id, i.year_id AS "yearId", i.file_name AS "fileName", i.entry_count AS "entryCount", i.summary,
         i.imported_by AS "importedBy", i.imported_at AS "importedAt", i.undone_by AS "undoneBy", i.undone_at AS "undoneAt",
         (SELECT COUNT(*) FROM ledger_entries e WHERE e.import_id = i.id)::int AS "remainingCount",
         (SELECT COUNT(*) FROM ledger_entries e WHERE e.import_id = i.id AND e.updated_at > e.created_at)::int AS "editedCount"
  FROM ledger_imports i`;

// GET /api/cash-ledger/years/:id/imports : newest first.
export async function listImports(req, res) {
  const id = parseId(req.params.id, 'year ID');
  const rows = (await query(`${IMPORT_SELECT} WHERE i.year_id = $1 ORDER BY i.imported_at DESC, i.id DESC`, [id])).rows;
  return res.json({ success: true, data: rows });
}

// POST /api/cash-ledger/years/:id/imports { fileName, beginningBalance?, entries: [entry + source], summary }
// Every entry is checked as on the form (a receipt may lack an OR#, a deactivated
// category is accepted), then all are saved in one transaction, in the order sent.
export async function createImport(req, res) {
  const yearId = parseId(req.params.id, 'year ID');
  const body = req.body ?? {};
  const entries = Array.isArray(body.entries) ? body.entries : [];
  if (!entries.length) throw badRequest('There is nothing to import.');
  if (entries.length > MAX_IMPORT_ENTRIES) throw badRequest(`At most ${MAX_IMPORT_ENTRIES} entries can be imported at once.`);
  const fileName = cleanText(body.fileName, 255) || null;
  const summaryText = body.summary && typeof body.summary === 'object' ? JSON.stringify(body.summary) : null;
  const clientSummary = summaryText && summaryText.length <= 50000 ? body.summary : null;
  const beginningCents = body.beginningBalance === undefined || body.beginningBalance === null || body.beginningBalance === ''
    ? null : parseAmountCents(body.beginningBalance, { allowNegative: true, allowZero: true });
  if (beginningCents === null && !(body.beginningBalance === undefined || body.beginningBalance === null || body.beginningBalance === '')) {
    throw badRequest('The beginning balance must be an amount with at most two decimals.');
  }

  const result = await withTransaction(async (client) => {
    const year = await lockYear(client, yearId);
    refuseClosed(year);
    const categories = await categoryMap(client);
    const clean = entries.map((entry, index) => validateEntry(entry, {
      year, categories, requireOr: false, allowInactive: true, label: cleanText(entry?.source, 60) || `Entry ${index + 1}`,
    }));

    // OR# and CV# unique within the file and against the year's entries.
    const used = { or: new Map(), cv: new Map() };
    for (const row of (await client.query('SELECT upper(or_no) AS o, upper(cv_no) AS c FROM ledger_entries WHERE year_id = $1', [yearId])).rows) {
      if (row.o) used.or.set(row.o, 'already in the ledger');
      if (row.c) used.cv.set(row.c, 'already in the ledger');
    }
    clean.forEach((entry, index) => {
      const label = cleanText(entries[index]?.source, 60) || `Entry ${index + 1}`;
      for (const [kind, name, value] of [['or', 'OR#', entry.orNo], ['cv', 'CV#', entry.cvNo]]) {
        if (!value) continue;
        const key = numberKey(value);
        if (used[kind].has(key)) throw conflict(`${label}: ${name} ${value} is ${used[kind].get(key)}.`);
        used[kind].set(key, `also on ${label}`);
      }
    });

    const who = recorderName(req.user);
    const receiptsCents = clean.filter((entry) => entry.entryType === 'receipt').reduce((sum, entry) => sum + entry.totalCents, 0);
    const disbursementsCents = clean.filter((entry) => entry.entryType === 'disbursement').reduce((sum, entry) => sum + entry.totalCents, 0);
    const previousBeginning = year.beginning_balance;
    const beginningSet = beginningCents !== null && beginningCents !== toCents(previousBeginning) ? centsToString(beginningCents) : null;
    const summary = {
      ...(clientSummary ? { file: clientSummary } : {}),
      entries: clean.length,
      receipts: centsToString(receiptsCents),
      disbursements: centsToString(disbursementsCents),
      previousBeginningBalance: previousBeginning,
      previousBeginningCarried: Boolean(year.beginning_carried),
      beginningBalanceSet: beginningSet,
    };
    const importId = (await client.query(
      'INSERT INTO ledger_imports (year_id, file_name, entry_count, summary, imported_by) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [yearId, fileName, clean.length, JSON.stringify(summary), who]
    )).rows[0].id;
    // A beginning balance the file sets is typed (no longer carried).
    if (beginningSet) await client.query('UPDATE ledger_years SET beginning_balance = $2::numeric, beginning_carried = FALSE, updated_at = NOW() WHERE id = $1', [yearId, beginningSet]);

    // All entries in one statement, in the order sent: the ids follow that order, so
    // entries on the same date keep the file's order. Then all their lines.
    const ids = (await client.query(
      `INSERT INTO ledger_entries (year_id, entry_date, entry_type, particulars, or_no, cv_no, remarks, import_id, created_by, updated_by)
       SELECT $1, d, t, p, o, c, r, $2, $3, $3
       FROM unnest($4::date[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[]) WITH ORDINALITY AS x(d, t, p, o, c, r, ord)
       ORDER BY ord
       RETURNING id`,
      [yearId, importId, who, clean.map((e) => e.entryDate), clean.map((e) => e.entryType), clean.map((e) => e.particulars),
        clean.map((e) => e.orNo), clean.map((e) => e.cvNo), clean.map((e) => e.remarks)]
    )).rows.map((row) => row.id).sort((a, b) => a - b);
    const lineEntry = [];
    const lineCategory = [];
    const lineAmount = [];
    clean.forEach((entry, index) => entry.lines.forEach((line) => {
      lineEntry.push(ids[index]);
      lineCategory.push(line.categoryId);
      lineAmount.push(line.amount);
    }));
    await client.query('INSERT INTO ledger_entry_lines (entry_id, category_id, amount) SELECT * FROM unnest($1::int[], $2::int[], $3::numeric[])', [lineEntry, lineCategory, lineAmount]);
    await audit(client, req, { action: 'IMPORTED', newValues: { importId, fileName, year: year.year, ...summary, file: undefined } });
    await carryBalances(client, req);
    return (await client.query(`${IMPORT_SELECT} WHERE i.id = $1`, [importId])).rows[0];
  });
  return res.status(201).json({ success: true, data: result, message: `${result.entryCount} entries imported.` });
}

// Removes an import's entries (edited ones too; entries typed in by hand have no
// import id and stay). The beginning balance it set goes back to what it was,
// unless it was changed again since. `year` and `row` are locked by the caller.
async function removeImported(client, year, row) {
  const removed = (await client.query('DELETE FROM ledger_entries WHERE import_id = $1', [row.id])).rowCount;
  const set = row.summary?.beginningBalanceSet;
  const restored = (set && toCents(set) === toCents(year.beginning_balance) ? row.summary.previousBeginningBalance : null) ?? null;
  if (restored !== null) {
    await client.query('UPDATE ledger_years SET beginning_balance = $2::numeric, beginning_carried = $3, updated_at = NOW() WHERE id = $1', [year.id, restored, row.summary.previousBeginningCarried === true]);
  }
  return { removed, restored };
}

// DELETE /api/cash-ledger/imports/:id : undoes the whole import. Its entries go,
// edited ones too; entries typed in by hand stay. The beginning balance the
// import set goes back to what it was, unless it was changed again since.
export async function undoImport(req, res) {
  const id = parseId(req.params.id, 'import ID');
  const result = await withTransaction(async (client) => {
    const found = (await client.query('SELECT year_id FROM ledger_imports WHERE id = $1', [id])).rows[0];
    if (!found) throw notFound('Import not found.');
    const year = await lockYear(client, found.year_id);
    const row = (await client.query('SELECT id, file_name, summary, undone_at FROM ledger_imports WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (row.undone_at) throw conflict('This import was already undone.');
    refuseClosed(year);
    const { removed, restored } = await removeImported(client, year, row);
    await client.query('UPDATE ledger_imports SET undone_at = NOW(), undone_by = $2 WHERE id = $1', [id, recorderName(req.user)]);
    await audit(client, req, { action: 'IMPORT_UNDONE', newValues: { importId: id, fileName: row.file_name, year: year.year, entriesRemoved: removed, beginningBalanceRestored: restored } });
    await carryBalances(client, req);
    return { removed };
  });
  return res.json({ success: true, data: result, message: `Import undone: ${result.removed} ${result.removed === 1 ? 'entry' : 'entries'} removed.` });
}

// DELETE /api/cash-ledger/imports/:id/record : deletes the import from the
// history. An undone import has no entries left, so only its record goes; an
// import still in the ledger loses its entries too, as when it is undone.
export async function deleteImport(req, res) {
  const id = parseId(req.params.id, 'import ID');
  const result = await withTransaction(async (client) => {
    const found = (await client.query('SELECT year_id FROM ledger_imports WHERE id = $1', [id])).rows[0];
    if (!found) throw notFound('Import not found.');
    const year = await lockYear(client, found.year_id);
    const row = (await client.query('SELECT id, file_name, summary, undone_at FROM ledger_imports WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!row) throw notFound('Import not found.');
    refuseClosed(year);
    const wasUndone = Boolean(row.undone_at);
    const { removed, restored } = wasUndone ? { removed: 0, restored: null } : await removeImported(client, year, row);
    await client.query('DELETE FROM ledger_imports WHERE id = $1', [id]);
    await audit(client, req, { action: 'IMPORT_DELETED', newValues: { importId: id, fileName: row.file_name, year: year.year, wasUndone, entriesRemoved: removed, beginningBalanceRestored: restored } });
    if (!wasUndone) await carryBalances(client, req);
    return { removed };
  });
  return res.json({ success: true, data: result, message: result.removed ? `Import deleted: ${result.removed} ${result.removed === 1 ? 'entry' : 'entries'} removed.` : 'Import record deleted.' });
}
