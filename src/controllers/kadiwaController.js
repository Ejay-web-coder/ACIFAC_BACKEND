import { query, withTransaction } from '../config/db.js';
import { SQL_TODAY } from '../config/env.js';
import { capitalChange, createAuditLog } from '../utils/audit.js';
import { badRequest, cleanString, conflict, currentUserId, getRequestMeta, notFound, paginationMeta, parsePagination, parseYearFilter } from '../utils/http.js';
import { centsToString, parseMoneyInput, toCents } from '../utils/money.js';
import { notifyAdmins, notifyUser } from '../services/notificationService.js';
import { goodsForForm, parseExpenseLines, parseGoodsLines, presentSaleLines, salesReport } from '../services/kadiwaGoods.js';
import { formatDateOnly, isValidDateOnly, todayDateOnly } from '../utils/dates.js';
import { kadiwaProductAnalytics, kadiwaSalesTrend } from '../services/kadiwaProducts.js';
import { recorderName } from '../utils/people.js';

const CATEGORIES = ['Groceries', 'Vegetables', 'Meat', 'Other'];
// The store's two inventories, each with its own products (migration 088). Sales
// and the sales report do not look at it.
const INVENTORY_KINDS = { groceries: 'Groceries', goods: 'Goods' };
const CATEGORY_COLUMN = { Groceries: 'groceries', Vegetables: 'vegetables', Meat: 'meat', Other: null };
const QUANTITY_PATTERN = /^\d+(\.\d{1,2})?$/;
// A product's content size, as on the inventory notebook: Century Tuna 150 g, Toyo 200 mL.
const SIZE_PATTERN = /^\d+(\.\d{1,3})?$/;
const SIZE_UNITS = { ml: 'mL', l: 'L', mg: 'mg', g: 'g', kg: 'kg' };
const MAX_SHEET_ROWS = 200;
const INVENTORY_LOCK = 'acifac-kadiwa-inventory';
// Kadiwa points: a member earns 1 point for every PHP 100 bought at the store,
// written on the day's sale (Member purchases). They are the store's own and are
// not part of the patronage refund (December 2026).
export const PESOS_PER_KADIWA_POINT = 100;
// The store there was before branches; scanned forms are recorded for it.
export const MAIN_BRANCH_ID = 1;

const inventorySelect = `
  SELECT id, name, kind, category, size_value AS "sizeValue", size_unit AS "sizeUnit", stock, unit, price, cost_price AS "costPrice",
         reorder_level AS "reorderLevel", updated_at AS "updatedAt", branch_id AS "branchId",
         (SELECT b.name FROM kadiwa_branches b WHERE b.id = kadiwa_inventory.branch_id) AS "branchName"
  FROM kadiwa_inventory`;
const inventoryOrder = 'LOWER(name), size_unit NULLS FIRST, size_value NULLS FIRST, id';

// "Century Tuna 150 g": the product name with its size, when it has one.
function productLabel(name, sizeValue, sizeUnit) {
  return sizeValue === null || sizeValue === undefined || !sizeUnit ? name : `${name} ${Number(sizeValue)} ${sizeUnit}`;
}

const salesSelect = `
  SELECT s.id, TO_CHAR(s.sale_date, 'YYYY-MM-DD') AS "saleDate", s.created_at AS date, s.encoder_name AS seller,
         s.branch_id AS "branchId", kb.name AS "branchName",
         s.groceries, s.vegetables, s.meat,
         s.total_expenses AS "totalExpenses", s.cost_of_goods AS "costOfGoods", s.net_sales AS "netSales", s.payment_method AS "paymentMethod", s.status,
         -- A vendor's sale: who sent it, and the administrator who confirmed or rejected it.
         (cb.role = 'VENDOR') AS "byVendor", s.created_by AS "createdBy", s.reviewed_at AS "reviewedAt", s.review_notes AS "reviewNotes",
         NULLIF(TRIM(COALESCE(rv.full_name, rv.username)), '') AS "reviewedBy",
         COALESCE((SELECT json_agg(json_build_object('name', g.name, 'unit', g.unit, 'category', g.category, 'price', g.price,
                   'quantity', g.quantity, 'amount', g.amount) ORDER BY g.line_no)
                   FROM kadiwa_sale_goods g WHERE g.sale_id = s.id), '[]'::json) AS goods,
         COALESCE((SELECT json_agg(json_build_object('inventoryId', i.inventory_id, 'name', i.item_name, 'category', i.category, 'quantity', i.quantity,
                   'unit', i.unit, 'unitPrice', i.unit_price, 'lineTotal', i.line_total, 'unitCost', i.unit_cost, 'lineCost', i.line_cost) ORDER BY i.id)
                   FROM kadiwa_sale_items i WHERE i.sale_id = s.id), '[]'::json) AS items,
         COALESCE((SELECT json_agg(json_build_object('description', e.description, 'amount', e.amount) ORDER BY e.line_no)
                   FROM kadiwa_sale_expenses e WHERE e.sale_id = s.id), '[]'::json) AS expenses,
         -- The members who bought that day, and their Kadiwa points (1 per PHP 100).
         COALESCE((SELECT json_agg(json_build_object('memberId', p.member_id, 'memberNumber', p.member_number, 'name', p.member_name, 'amount', p.amount,
                   'points', ROUND(p.amount / ${PESOS_PER_KADIWA_POINT}, 2)) ORDER BY p.line_no)
                   FROM kadiwa_sale_members p WHERE p.sale_id = s.id), '[]'::json) AS "memberPurchases"
  FROM kadiwa_sales s LEFT JOIN users cb ON cb.id = s.created_by LEFT JOIN users rv ON rv.id = s.reviewed_by
  LEFT JOIN kadiwa_branches kb ON kb.id = s.branch_id`;
const salesOrder = 's.sale_date DESC, s.created_at DESC, s.id DESC';
const TODAY = `sale_date = ${SQL_TODAY} AND status = 'completed'`;
// Each sale with its lines as the daily form shows them (goods, GROCERIES with the store items).
const withLines = (sale) => ({ ...sale, lines: presentSaleLines(sale) });

// ----- Branches ------------------------------------------------------------------------------------
// Each branch keeps its own stock and records its own sales; the Kadiwa page,
// its reports and the sales history can show one branch or all of them.

// The branch's stock at cost price (selling price where no cost is set), as the notebook totals it:
// what the store's products on hand cost.
const inventoryCostSql = (alias) => `COALESCE((SELECT SUM(ROUND(ci.stock * COALESCE(ci.cost_price, ci.price), 2)) FROM kadiwa_inventory ci
    WHERE ci.branch_id = ${alias}.id AND ci.deleted_at IS NULL), 0)`;

// The store's running balance: its puhunan - the cost of the stock on hand (bought with
// it) + the net sales (sales - purchase cost - expenses) of its sales dated from the day
// the puhunan was given; 0 without a puhunan.
const capitalBalanceSql = (alias) => `CASE WHEN ${alias}.capital > 0 THEN ${alias}.capital - ${inventoryCostSql(alias)} + COALESCE((SELECT SUM(cs.net_sales) FROM kadiwa_sales cs
    WHERE cs.branch_id = ${alias}.id AND cs.status = 'completed' AND cs.sale_date >= ${alias}.capital_since), 0) ELSE 0 END`;

const branchSelect = `
  SELECT b.id, b.name, b.address, b.status, b.capital, TO_CHAR(b.capital_since, 'YYYY-MM-DD') AS "capitalSince",
         ${capitalBalanceSql('b')} AS "capitalBalance", ${inventoryCostSql('b')} AS "inventoryCost", b.created_at AS "createdAt",
         (SELECT COUNT(*)::int FROM kadiwa_inventory i WHERE i.branch_id = b.id AND i.deleted_at IS NULL) AS products,
         (SELECT COUNT(*)::int FROM users u WHERE u.kadiwa_branch_id = b.id AND u.role = 'VENDOR') AS vendors
  FROM kadiwa_branches b`;
const branchOrder = "(b.status = 'active') DESC, b.id";

// ?branch=all|<id>: the branch to show, or null for every branch.
function readBranchFilter(value) {
  const text = String(value ?? '').trim();
  if (!text || text === 'all') return null;
  const id = Number(text);
  if (!Number.isInteger(id) || id <= 0) throw badRequest('Choose a valid branch.');
  return id;
}

// The branch a new sale or product goes to: it must exist and be open.
export async function openBranch(db, value, { fallback = MAIN_BRANCH_ID } = {}) {
  const id = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isInteger(id) || id <= 0) throw badRequest('Choose a valid branch.');
  const row = (await db.query('SELECT id, name, status FROM kadiwa_branches WHERE id = $1', [id])).rows[0];
  if (!row) throw notFound('Branch not found.');
  if (row.status !== 'active') throw conflict(`${row.name} is closed: it takes no new sales or products.`);
  return row;
}

function readBranchInput(body) {
  const name = cleanString(body?.name, 120);
  if (name.length < 2) throw badRequest('Enter the branch name.');
  return { name, address: cleanString(body?.address, 300) };
}

// GET /api/kadiwa/branches
export async function listKadiwaBranches(req, res) {
  const rows = (await query(`${branchSelect} ORDER BY ${branchOrder}`)).rows;
  return res.json({ success: true, branches: rows });
}

// POST /api/kadiwa/branches { name, address }
export async function createKadiwaBranch(req, res) {
  const input = readBranchInput(req.body);
  const id = await withTransaction(async (client) => {
    if ((await client.query('SELECT 1 FROM kadiwa_branches WHERE LOWER(btrim(name)) = LOWER($1)', [input.name])).rows[0]) throw conflict(`There is already a branch named ${input.name}.`);
    const row = (await client.query('INSERT INTO kadiwa_branches (name, address, created_by) VALUES ($1, $2, $3) RETURNING id', [input.name, input.address, currentUserId(req)])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'KADIWA_BRANCH_CREATED', module: 'Kadiwa', entityType: 'kadiwa_branch', entityId: String(row.id), description: `Added the Kadiwa store branch ${input.name}`, newValues: input, ...getRequestMeta(req) });
    return row.id;
  });
  const branch = (await query(`${branchSelect} WHERE b.id = $1`, [id])).rows[0];
  return res.status(201).json({ success: true, branch });
}

// PATCH /api/kadiwa/branches/:id { name, address, status }
// A closed branch keeps its records but takes no new sales or products; the last open branch cannot close.
export async function updateKadiwaBranch(req, res) {
  const id = readBranchFilter(req.params.id);
  if (!id) throw badRequest('Choose a valid branch.');
  const input = readBranchInput(req.body);
  const status = cleanString(req.body?.status, 10) || 'active';
  if (!['active', 'closed'].includes(status)) throw badRequest('A branch is open (active) or closed.');
  await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['acifac-kadiwa-branches']);
    const before = (await client.query('SELECT * FROM kadiwa_branches WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!before) throw notFound('Branch not found.');
    if ((await client.query('SELECT 1 FROM kadiwa_branches WHERE LOWER(btrim(name)) = LOWER($1) AND id <> $2', [input.name, id])).rows[0]) throw conflict(`There is already a branch named ${input.name}.`);
    if (status === 'closed' && before.status === 'active') {
      const open = (await client.query(`SELECT COUNT(*)::int AS count FROM kadiwa_branches WHERE status = 'active' AND id <> $1`, [id])).rows[0].count;
      if (!open) throw conflict('This is the only open branch: add or reopen another branch before closing it.');
    }
    await client.query('UPDATE kadiwa_branches SET name = $2, address = $3, status = $4, updated_at = NOW() WHERE id = $1', [id, input.name, input.address, status]);
    const verb = status !== before.status ? (status === 'closed' ? 'Closed' : 'Reopened') : 'Updated';
    await createAuditLog({
      client, user: req.user, action: 'KADIWA_BRANCH_UPDATED', module: 'Kadiwa', entityType: 'kadiwa_branch', entityId: String(id),
      description: `${verb} the Kadiwa store branch ${input.name}`,
      oldValues: { name: before.name, address: before.address, status: before.status }, newValues: { ...input, status }, ...getRequestMeta(req),
    });
  });
  const branch = (await query(`${branchSelect} WHERE b.id = $1`, [id])).rows[0];
  return res.json({ success: true, branch });
}

// PATCH /api/kadiwa/branches/:id/capital { capital, givenOn? }
// The branch's capital (puhunan): cash the cooperative gives the store, so the
// dashboard's Capital goes down by it. givenOn (YYYY-MM-DD, not after today) is
// the day it was given: the running balance counts the sales from that day. A
// new puhunan is given today unless givenOn says otherwise; changing the amount
// keeps its day; 0 clears it (a mistake: Return capital is for money brought back).
// Closed branches keep theirs and can still have it corrected.
export async function updateKadiwaBranchCapital(req, res) {
  const id = readBranchFilter(req.params.id);
  if (!id) throw badRequest('Choose a valid branch.');
  const cents = parseMoneyInput(req.body?.capital, { allowZero: true });
  if (cents === null) throw badRequest('Enter the capital as an amount in pesos, e.g. 50000 or 50000.50.');
  const givenOn = req.body?.givenOn === undefined || req.body?.givenOn === null || req.body?.givenOn === '' ? null : String(req.body.givenOn);
  if (givenOn !== null && (!isValidDateOnly(givenOn) || givenOn > todayDateOnly())) throw badRequest('Choose the day the capital was given: a date as YYYY-MM-DD, not after today.');
  await withTransaction(async (client) => {
    const before = (await client.query(`SELECT name, capital, TO_CHAR(capital_since, 'YYYY-MM-DD') AS since FROM kadiwa_branches WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!before) throw notFound('Branch not found.');
    const capital = centsToString(cents);
    const beforeCents = toCents(before.capital);
    const since = cents === 0 ? null : givenOn ?? before.since ?? todayDateOnly();
    if (beforeCents === cents && before.since === since) return;
    await client.query('UPDATE kadiwa_branches SET capital = $2, capital_since = $3::date, updated_at = NOW() WHERE id = $1', [id, capital, since]);
    await createAuditLog({
      client, user: req.user, action: 'KADIWA_CAPITAL_UPDATED', module: 'Kadiwa', entityType: 'kadiwa_branch', entityId: String(id),
      description: cents === 0 ? `Cleared the capital of the Kadiwa store branch ${before.name}` : `Set the capital of the Kadiwa store branch ${before.name} to PHP ${capital}, given ${formatDateOnly(since)}`,
      oldValues: { capital: centsToString(beforeCents), given_on: before.since },
      // The puhunan leaves the cooperative's capital (and a smaller one gives some back).
      newValues: { capital, given_on: since, ...(cents !== beforeCents ? { capital_change: capitalChange(beforeCents - cents) } : {}) },
      ...getRequestMeta(req),
    });
  });
  const branch = (await query(`${branchSelect} WHERE b.id = $1`, [id])).rows[0];
  return res.json({ success: true, branch });
}

// POST /api/kadiwa/branches/:id/capital/return
// The store gives its whole puhunan back: it is set to 0, so the dashboard's
// Capital goes back up by it. The store's profit is already in the net income
// (each sale counts when it is saved), so the net income does not change.
export async function returnKadiwaBranchCapital(req, res) {
  const id = readBranchFilter(req.params.id);
  if (!id) throw badRequest('Choose a valid branch.');
  const returned = await withTransaction(async (client) => {
    const before = (await client.query(`SELECT name, capital, TO_CHAR(capital_since, 'YYYY-MM-DD') AS since FROM kadiwa_branches WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!before) throw notFound('Branch not found.');
    const cents = toCents(before.capital);
    if (cents === 0) throw conflict(`${before.name} has no capital to return.`);
    const balance = (await client.query(`SELECT ${capitalBalanceSql('b')} AS balance FROM kadiwa_branches b WHERE b.id = $1`, [id])).rows[0].balance;
    await client.query('UPDATE kadiwa_branches SET capital = 0, capital_since = NULL, updated_at = NOW() WHERE id = $1', [id]);
    await createAuditLog({
      client, user: req.user, action: 'KADIWA_CAPITAL_RETURNED', module: 'Kadiwa', entityType: 'kadiwa_branch', entityId: String(id),
      description: `${before.name} returned its capital of PHP ${centsToString(cents)} to the cooperative`,
      oldValues: { capital: centsToString(cents), given_on: before.since, balance: centsToString(toCents(balance)) },
      newValues: { capital: '0.00', returned: centsToString(cents), capital_change: capitalChange(cents) },
      ...getRequestMeta(req),
    });
    return cents;
  });
  const branch = (await query(`${branchSelect} WHERE b.id = $1`, [id])).rows[0];
  return res.json({ success: true, branch, returned: centsToString(returned) });
}

// The period of a Kadiwa chart: from and to as YYYY-MM-DD, at most a year apart.
function readAnalyticsPeriod(source) {
  const from = String(source.from || '');
  const to = String(source.to || '');
  if (!isValidDateOnly(from) || !isValidDateOnly(to) || from > to) throw badRequest('Choose a valid period: from and to as YYYY-MM-DD, from not after to.');
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 366) throw badRequest('Choose a period of at most one year.');
  return { from, to };
}

// GET /api/kadiwa/analytics?from&to&branch=all|<id>  The sales, expenses and net
// income chart and the products (best sellers, running out) of one branch or all.
export async function getKadiwaAnalytics(req, res) {
  const { from, to } = readAnalyticsPeriod(req.query);
  const branchId = readBranchFilter(req.query.branch);
  const [sales, products] = await Promise.all([kadiwaSalesTrend(from, to, branchId), kadiwaProductAnalytics(from, to, branchId)]);
  return res.json({ success: true, sales, products });
}

// GET /api/vendor/kadiwa/analytics?from&to  The same, for the vendor's own branch only.
export async function getVendorKadiwaAnalytics(req, res) {
  const { from, to } = readAnalyticsPeriod(req.query);
  const branch = await vendorBranch({ query }, req);
  const branchId = branch?.id ?? MAIN_BRANCH_ID;
  const [sales, products] = await Promise.all([kadiwaSalesTrend(from, to, branchId), kadiwaProductAnalytics(from, to, branchId)]);
  return res.json({ success: true, branch, sales, products });
}

// GET /api/vendor/kadiwa/sales?from&to  The vendor's own sales of those days,
// newest first, each with its status: waiting, confirmed, or rejected with the reason.
export async function listVendorSales(req, res) {
  const { from, to } = readAnalyticsPeriod(req.query);
  const sales = (await query(
    `${salesSelect} WHERE s.created_by = $1 AND s.sale_date BETWEEN $2::date AND $3::date ORDER BY s.sale_date DESC, s.created_at DESC, s.id DESC LIMIT 500`,
    [currentUserId(req), from, to]
  )).rows;
  return res.json({ success: true, from, to, sales: sales.map(withLines) });
}

// GET /api/kadiwa?branch=all|<id>&year=YYYY  The inventory, recent sales, today's totals and
// the vendors' sales to review, for one branch or every branch. With a year (the operation
// year), the sales listed and the total net sales are that year's; the stock and the capital
// carry over from year to year.
export async function listKadiwaData(req, res) {
  const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 50, maxLimit: 200 });
  const branchId = readBranchFilter(req.query.branch);
  const period = parseYearFilter(req.query.year);
  const inBranch = (alias = '') => `($1::int IS NULL OR ${alias}branch_id = $1)`;
  const inYear = (alias, a, b) => `($${a}::date IS NULL OR ${alias}sale_date BETWEEN $${a}::date AND $${b}::date)`;
  const [inventory, sales, count, summary, goods, pending, branches] = await Promise.all([
    query(`${inventorySelect} WHERE deleted_at IS NULL AND ${inBranch()} ORDER BY ${inventoryOrder}`, [branchId]),
    query(`${salesSelect} WHERE s.status = 'completed' AND ${inBranch('s.')} AND ${inYear('s.', 4, 5)} ORDER BY ${salesOrder} LIMIT $2 OFFSET $3`, [branchId, limit, offset, period?.from ?? null, period?.to ?? null]),
    query(`SELECT COUNT(*)::int AS total FROM kadiwa_sales WHERE status = 'completed' AND ${inBranch()} AND ${inYear('', 2, 3)}`, [branchId, period?.from ?? null, period?.to ?? null]),
    query(
      // Today: the goods sold (revenue), their cost and the expenses, and what is left (net income).
      `SELECT COUNT(*) FILTER (WHERE ${TODAY})::int AS "todaySales",
              COALESCE(SUM(groceries + vegetables + meat) FILTER (WHERE ${TODAY}), 0) AS "todayRevenue",
              COALESCE(SUM(cost_of_goods) FILTER (WHERE ${TODAY}), 0) AS "todayCost",
              COALESCE(SUM(total_expenses) FILTER (WHERE ${TODAY}), 0) AS "todayExpenses",
              COALESCE(SUM(net_sales) FILTER (WHERE ${TODAY}), 0) AS "todayNetIncome",
              COALESCE(SUM(net_sales) FILTER (WHERE status = 'completed' AND ${inYear('', 2, 3)}), 0) AS "totalNetSales",
              (SELECT COUNT(*)::int FROM kadiwa_inventory WHERE cost_price IS NULL AND deleted_at IS NULL AND ${inBranch()}) AS "missingCostItems",
              -- Stock at cost price, as the notebook totals it; selling price where no cost is set.
              (SELECT COALESCE(SUM(ROUND(stock * COALESCE(cost_price, price), 2)), 0) FROM kadiwa_inventory WHERE deleted_at IS NULL AND ${inBranch()}) AS "inventoryValue",
              (SELECT COUNT(*)::int FROM kadiwa_inventory WHERE stock <= reorder_level AND deleted_at IS NULL AND ${inBranch()}) AS "lowStockItems",
              -- The capital (puhunan) given to the store, and its running balance (puhunan - stock at
              -- cost + net sales since it was given): the branch's, or every branch's added up.
              (SELECT COALESCE(SUM(capital), 0) FROM kadiwa_branches WHERE ($1::int IS NULL OR id = $1)) AS capital,
              (SELECT COALESCE(SUM(${capitalBalanceSql('cb')}), 0) FROM kadiwa_branches cb WHERE ($1::int IS NULL OR cb.id = $1)) AS "capitalBalance"
       FROM kadiwa_sales WHERE ${inBranch()}`,
      [branchId, period?.from ?? null, period?.to ?? null]
    ),
    goodsForForm({ query }),
    query(`${salesSelect} WHERE s.status = 'pending' AND ${inBranch('s.')} ORDER BY s.created_at, s.id LIMIT 200`, [branchId]),
    query(`${branchSelect} ORDER BY ${branchOrder}`),
  ]);
  return res.json({ success: true, inventory: inventory.rows, sales: sales.rows.map(withLines), pagination: paginationMeta(page, limit, count.rows[0].total), summary: summary.rows[0], goods, pendingSales: pending.rows.map(withLines), branches: branches.rows });
}

// Sales from `from` to `to` (YYYY-MM-DD, inclusive): each sale with its lines,
// and the report for the period, the 15-day or monthly summary of every good sold.
export async function listKadiwaSales(req, res) {
  // overall=true: every sale, from the first one to today (Sales History > Overall).
  const overall = req.query.overall === 'true';
  const branchId = readBranchFilter(req.query.branch);
  let from = String(req.query.from || '');
  let to = String(req.query.to || '');
  // With ?year= (the operation year), Overall is that year: its first sale to December 31 or today.
  const period = overall ? parseYearFilter(req.query.year) : null;
  if (overall) {
    const today = todayDateOnly();
    to = period && period.to < today ? period.to : today;
    const first = (await query(`SELECT TO_CHAR(MIN(sale_date), 'YYYY-MM-DD') AS first FROM kadiwa_sales WHERE status = 'completed' AND ($1::int IS NULL OR branch_id = $1) AND ($2::date IS NULL OR sale_date >= $2::date)`, [branchId, period?.from ?? null])).rows[0].first;
    from = first && first < to ? first : (period && period.from <= to ? period.from : to);
  }
  if (!isValidDateOnly(from) || !isValidDateOnly(to) || from > to) throw badRequest('Choose a valid period: from and to as YYYY-MM-DD, from not after to.');
  if (!overall && (Date.parse(to) - Date.parse(from)) / 86400000 > 366) throw badRequest('Choose a period of at most one year.');
  const sales = (await query(`${salesSelect} WHERE s.sale_date BETWEEN $1::date AND $2::date AND s.status = 'completed' AND ($3::int IS NULL OR s.branch_id = $3) ORDER BY ${salesOrder} LIMIT 5000`, [from, to, branchId])).rows;
  return res.json({ success: true, from, to, sales: sales.map(withLines), report: salesReport(sales) });
}

// Records one sale inside the caller's transaction: writes the goods lines of
// the daily form, locks and decrements the inventory for store items sold,
// and keeps the groceries, vegetables and meat totals that net income and the
// reports read. Shared by the sale form and by OCR-posted Kadiwa sales forms.
// memberPurchases: [{ memberId, amountCents }], the members who bought that day
// and for how much (their Kadiwa points); together never more than the day's sales.
// pending: a vendor's sale, counted nowhere until an administrator confirms it.
// branchId: the branch where it was sold; store items come from its stock only.
// preparedOnPaper: the name written on a scanned paper form, kept in the audit
// log (the sale itself is recorded under the account that saved it).
export async function insertKadiwaSale(client, req, { encoderName, preparedOnPaper = '', saleDate = null, manual, expensesCents, items, goods = [], expenseLines = [], memberPurchases = [], pending = false, branchId = MAIN_BRANCH_ID }) {
  const priced = await priceSale(client, { manual, expensesCents, items, goods, memberPurchases, branchId });
  const { totals, groceries, net, costCents, lines, buyerById } = priced;
  const id = (await client.query(
    `WITH day AS (SELECT COALESCE($8::date, ${SQL_TODAY}) AS sale_date)
     INSERT INTO kadiwa_sales (id, sale_date, encoder_name, groceries, vegetables, meat, total_expenses, cost_of_goods, net_sales, created_by, status, branch_id)
     SELECT 'S-' || TO_CHAR(day.sale_date, 'YYYY') || '-' || LPAD(nextval('kadiwa_sale_seq')::text, 5, '0'), day.sale_date,
            $1, $2::numeric, $3::numeric, $4::numeric, $5::numeric, $9::numeric, $6::numeric, $7, $10, $11
       FROM day
     RETURNING id`,
    [encoderName, centsToString(groceries), centsToString(totals.Vegetables || 0), centsToString(totals.Meat || 0), centsToString(expensesCents), centsToString(net), currentUserId(req), saleDate, centsToString(costCents), pending ? 'pending' : 'completed', branchId]
  )).rows[0].id;
  await writeSaleLines(client, id, { goods, expenseLines, memberPurchases, priced });
  const lowStock = await takeSaleStock(client, priced);
  await createAuditLog({
    client,
    user: req.user,
    action: pending ? 'KADIWA_SALE_SUBMITTED' : 'KADIWA_SALE_CREATED',
    module: 'Kadiwa',
    entityType: 'kadiwa_sale',
    entityId: id,
    description: pending ? `Vendor ${encoderName} sent Kadiwa sale ${id} for review` : `Recorded Kadiwa sale ${id}${encoderName ? ` by ${encoderName}` : ''}${preparedOnPaper && preparedOnPaper !== encoderName ? ` (prepared by ${preparedOnPaper} on the paper form)` : ''}`,
    newValues: {
      seller: encoderName, ...(preparedOnPaper ? { prepared_on_paper: preparedOnPaper } : {}), branch_id: branchId, sale_date: saleDate, total_expenses: centsToString(expensesCents), cost_of_goods: centsToString(costCents), net_sales: centsToString(net),
      // The capital changes only when the sale counts: now, or when an administrator confirms a vendor's sale.
      ...(pending ? { status: 'pending' } : { capital_change: capitalChange(net) }),
      goods: goods.map((good) => ({ name: good.name, amount: good.amount })),
      expenses: expenseLines.map((line) => ({ description: line.description, amount: line.amount })),
      items: lines.map((line) => ({ id: line.product.id, name: line.product.label, quantity: line.quantity, unit_price: line.unitPrice, unit_cost: line.product.cost_price, line_total: line.lineTotal, line_cost: line.lineCost })),
      member_purchases: memberPurchases.map((purchase) => ({ member_number: buyerById.get(purchase.memberId).member_number, name: buyerById.get(purchase.memberId).name, amount: centsToString(purchase.amountCents) })),
    },
    ...getRequestMeta(req),
  });
  await notifyLowStock(client, id, branchId, lowStock);
  return id;
}

async function notifyLowStock(client, id, branchId, lowStock) {
  if (!lowStock.length) return;
  const branchName = (await client.query('SELECT name FROM kadiwa_branches WHERE id = $1', [branchId])).rows[0]?.name;
  await notifyAdmins(client, { type: 'low_stock', title: 'Kadiwa stock is low', message: `${branchName ? `${branchName}: ` : ''}${lowStock.join(', ')} ${lowStock.length === 1 ? 'is' : 'are'} at or below the reorder level.`, severity: 'warning', link: '/kadiwa', entityType: 'kadiwa_sale', entityId: id, dedupeKey: `low-stock-${id}` });
}

// Works out a sale before it is written: locks its products, checks the stock
// and the members who bought, and adds up its totals, cost and net income.
// recorded: when a saved sale is edited, what it had ({ items, members } by id):
// its products keep the price and the cost they were sold at (goods take the
// price typed), even one deleted from the inventory since, and its members stay
// allowed even if no longer active.
async function priceSale(client, { manual, expensesCents, items, goods, memberPurchases, branchId, recorded = { items: new Map(), members: new Set() } }) {
  const totals = { ...manual };
  for (const good of goods) totals[good.category] = (totals[good.category] || 0) + toCents(good.amount);
  const lines = [];
  // Lock every product row in a fixed order so concurrent sales cannot
  // oversell or deadlock.
  const ids = [...new Set(items.map((item) => item.inventoryId))].sort();
  const products = ids.length
    ? (await client.query('SELECT id, name, size_value, size_unit, category, unit, stock, price, cost_price, kind FROM kadiwa_inventory WHERE id = ANY($1::varchar[]) AND (deleted_at IS NULL OR id = ANY($3::varchar[])) AND branch_id = $2 ORDER BY id FOR UPDATE', [ids, branchId, [...recorded.items.keys()]])).rows
    : [];
  for (const product of products) product.label = productLabel(product.name, product.size_value, product.size_unit);
  const byId = new Map(products.map((product) => [product.id, product]));
  const requested = new Map();
  for (const item of items) {
    const product = byId.get(item.inventoryId);
    if (!product) throw notFound('A selected product is not in this branch\'s stock, or no longer exists.');
    requested.set(product.id, (requested.get(product.id) || 0) + toCents(item.quantity));
  }
  for (const [id, quantityCents] of requested) {
    const product = byId.get(id);
    if (quantityCents > toCents(product.stock)) throw conflict(`Not enough stock for ${product.label}: ${Number(product.stock)} ${product.unit} available.`);
    // An edited sale keeps the cost its products had when sold.
    product.cost_price = recorded.items.get(id)?.unitCost ?? product.cost_price;
    // The cost of goods and the net income need the product's cost price.
    if (product.cost_price === null) throw badRequest(`Set the cost price of ${product.label} before selling it: Edit it in Store Inventory.`);
  }
  let costCents = 0;
  for (const item of items) {
    const product = byId.get(item.inventoryId);
    // Goods are sold at the price typed at the sale (their inventory price, if any, when none was typed);
    // groceries at their inventory selling price.
    const soldAt = recorded.items.get(product.id)?.unitPrice;
    const unitPrice = soldAt !== undefined ? (product.kind === 'goods' && item.price ? item.price : soldAt) : product.kind === 'goods' ? item.price ?? (Number(product.price) > 0 ? product.price : null) : product.price;
    if (unitPrice === null) throw badRequest(`Enter the selling price of ${product.label}: goods are sold at the price typed at the sale.`);
    const line = (await client.query('SELECT ROUND($1::numeric * $2::numeric, 2) AS total, ROUND($1::numeric * $3::numeric, 2) AS cost', [item.quantity, unitPrice, product.cost_price])).rows[0];
    lines.push({ product, quantity: item.quantity, unitPrice, lineTotal: line.total, lineCost: line.cost });
    totals[product.category] = (totals[product.category] || 0) + toCents(line.total);
    costCents += toCents(line.cost);
  }
  // "Other" items have no dedicated column; they are counted with groceries.
  const groceries = (totals.Groceries || 0) + (totals.Other || 0);
  // Net income of the sale: what was sold, less the expenses and the cost of the store items sold.
  const net = groceries + (totals.Vegetables || 0) + (totals.Meat || 0) - expensesCents - costCents;

  // The members who bought: active members, each once, buying no more than the day's sales together.
  const buyers = memberPurchases.length
    ? (await client.query(
      `SELECT id, member_number, TRIM(CONCAT_WS(' ', first_name, middle_name, last_name, suffix)) AS name, status
       FROM members WHERE id = ANY($1::int[])`, [memberPurchases.map((purchase) => purchase.memberId)]
    )).rows
    : [];
  const buyerById = new Map(buyers.map((member) => [Number(member.id), member]));
  for (const purchase of memberPurchases) {
    const member = buyerById.get(purchase.memberId);
    if (!member) throw badRequest('A member in the member purchases no longer exists.');
    if (member.status !== 'active' && !recorded.members.has(purchase.memberId)) throw badRequest(`${member.name} (${member.member_number}) is not an active member, so the purchase earns no points.`);
  }
  const purchasedCents = memberPurchases.reduce((sum, purchase) => sum + purchase.amountCents, 0);
  const grossCents = groceries + (totals.Vegetables || 0) + (totals.Meat || 0);
  if (purchasedCents > grossCents) {
    throw badRequest(`The member purchases (PHP ${centsToString(purchasedCents)}) are more than the day's total sales (PHP ${centsToString(grossCents)}).`);
  }

  return { totals, groceries, net, costCents, lines, requested, byId, buyerById };
}

// Writes the goods, expenses, store items and members of a sale.
async function writeSaleLines(client, id, { goods, expenseLines, memberPurchases, priced: { lines, buyerById } }) {
  if (goods.length) {
    const column = (key) => goods.map((good) => good[key]);
    await client.query(
      `INSERT INTO kadiwa_sale_goods (sale_id, line_no, name, unit, category, price, quantity, amount)
       SELECT $1, g.line_no, g.name, g.unit, g.category, g.price, g.quantity, g.amount
         FROM unnest($2::text[], $3::text[], $4::text[], $5::numeric[], $6::numeric[], $7::numeric[]) WITH ORDINALITY
              AS g(name, unit, category, price, quantity, amount, line_no)`,
      [id, column('name'), column('unit'), column('category'), column('price'), column('quantity'), column('amount')]
    );
  }
  if (expenseLines.length) {
    await client.query(
      `INSERT INTO kadiwa_sale_expenses (sale_id, line_no, description, amount)
       SELECT $1, e.line_no, e.description, e.amount
         FROM unnest($2::text[], $3::numeric[]) WITH ORDINALITY AS e(description, amount, line_no)`,
      [id, expenseLines.map((line) => line.description), expenseLines.map((line) => line.amount)]
    );
  }
  for (const line of lines) {
    await client.query(
      `INSERT INTO kadiwa_sale_items (sale_id, inventory_id, item_name, category, unit, quantity, unit_price, line_total, unit_cost, line_cost)
       VALUES ($1, $2, $3, $4, $5, $6::numeric, $7::numeric, $8::numeric, $9::numeric, $10::numeric)`,
      [id, line.product.id, line.product.label.slice(0, 200), line.product.category, line.product.unit, line.quantity, line.unitPrice, line.lineTotal, line.product.cost_price, line.lineCost]
    );
  }
  if (memberPurchases.length) {
    await client.query(
      `INSERT INTO kadiwa_sale_members (sale_id, line_no, member_id, member_number, member_name, amount)
       SELECT $1, r.line_no, r.member_id, r.member_number, r.member_name, r.amount
       FROM unnest($2::int[], $3::text[], $4::text[], $5::numeric[]) WITH ORDINALITY AS r(member_id, member_number, member_name, amount, line_no)`,
      [id, memberPurchases.map((purchase) => purchase.memberId), memberPurchases.map((purchase) => buyerById.get(purchase.memberId).member_number),
        memberPurchases.map((purchase) => buyerById.get(purchase.memberId).name.slice(0, 200)), memberPurchases.map((purchase) => centsToString(purchase.amountCents))]
    );
  }
}

// Takes the store items of a sale out of the stock; returns the products now at or below their reorder level.
async function takeSaleStock(client, { requested, byId }) {
  const lowStock = [];
  for (const [productId, quantityCents] of requested) {
    const updated = await client.query(
      `UPDATE kadiwa_inventory SET stock = stock - $1::numeric, updated_at = NOW() WHERE id = $2 AND stock >= $1::numeric
       RETURNING stock, reorder_level`,
      [centsToString(quantityCents), productId]
    );
    if (!updated.rows[0]) throw conflict('Stock changed while saving the sale. Please try again.');
    if (Number(updated.rows[0].stock) <= Number(updated.rows[0].reorder_level)) lowStock.push(byId.get(productId).label);
  }
  return lowStock;
}

const MAX_MEMBER_PURCHASES = 200;

// The members who bought that day: [{ memberId, amount }], each member once.
function parseMemberPurchases(lines) {
  if (lines === undefined || lines === null) return [];
  if (!Array.isArray(lines)) throw badRequest('Member purchases must be a list.');
  if (lines.length > MAX_MEMBER_PURCHASES) throw badRequest(`Enter at most ${MAX_MEMBER_PURCHASES} member purchases on one sale.`);
  const seen = new Set();
  return lines.map((line, index) => {
    const memberId = Number(line?.memberId);
    if (!Number.isInteger(memberId) || memberId <= 0) throw badRequest(`Member purchase ${index + 1}: choose the member.`);
    if (seen.has(memberId)) throw badRequest(`Member purchase ${index + 1}: this member is already listed. Put their purchases on one line.`);
    seen.add(memberId);
    const amountCents = parseMoneyInput(String(line?.amount ?? '').trim());
    if (amountCents === null) throw badRequest(`Member purchase ${index + 1}: enter the amount bought, more than zero with at most two decimals.`);
    return { memberId, amountCents };
  });
}

// GET /api/kadiwa/members?search=  Active members for the New Sale's member
// purchases, found by member ID (number) or name.
export async function searchKadiwaMembers(req, res) {
  const search = cleanString(req.query.search, 100);
  if (search.length < 2) return res.json({ success: true, members: [] });
  const result = await query(
    `SELECT id, member_number AS "memberNumber", TRIM(CONCAT_WS(' ', first_name, middle_name, last_name, suffix)) AS name, barangay
     FROM members
     WHERE status = 'active' AND (member_number ILIKE '%' || $1 || '%'
        OR TRIM(CONCAT_WS(' ', first_name, middle_name, last_name, suffix)) ILIKE '%' || $1 || '%'
        OR TRIM(CONCAT_WS(' ', first_name, last_name)) ILIKE '%' || $1 || '%'
        OR TRIM(CONCAT_WS(', ', last_name, first_name)) ILIKE '%' || $1 || '%')
     ORDER BY (member_number ILIKE $1) DESC, last_name, first_name
     LIMIT 12`,
    [search]
  );
  return res.json({ success: true, members: result.rows });
}

// ----- Members who buy at the store, and their Kadiwa points ------------------------------------
// From the member purchases written on completed sales (a vendor's sale counts
// once confirmed): 1 point per PHP 100. Administrators only.

// ?from&to (YYYY-MM-DD, both or neither: neither = every purchase so far).
function readPointsPeriod(source) {
  const from = String(source.from || '');
  const to = String(source.to || '');
  if (!from && !to) return { from: null, to: null };
  if (!isValidDateOnly(from) || !isValidDateOnly(to) || from > to) throw badRequest('Choose a valid period: from and to as YYYY-MM-DD, from not after to.');
  return { from, to };
}
const pointsWhere = `ks.status = 'completed' AND ($1::date IS NULL OR ks.sale_date BETWEEN $1::date AND $2::date) AND ($3::int IS NULL OR ks.branch_id = $3)`;
const memberName = `TRIM(CONCAT_WS(' ', m.first_name, m.middle_name, m.last_name, m.suffix))`;

// GET /api/kadiwa/member-points?from&to&branch=all|<id>
// Every member who bought in the period: how many sales they bought on, how
// much, their points and their last purchase; most points first.
export async function listKadiwaMemberPoints(req, res) {
  const { from, to } = readPointsPeriod(req.query);
  const branchId = readBranchFilter(req.query.branch);
  const members = (await query(
    `SELECT m.id AS "memberId", m.member_number AS "memberNumber", COALESCE(NULLIF(${memberName}, ''), MAX(p.member_name)) AS name,
            m.barangay, m.status, COUNT(DISTINCT p.sale_id)::int AS purchases, SUM(p.amount) AS amount,
            ROUND(SUM(p.amount) / ${PESOS_PER_KADIWA_POINT}, 2) AS points, TO_CHAR(MAX(ks.sale_date), 'YYYY-MM-DD') AS "lastPurchase"
       FROM kadiwa_sale_members p JOIN kadiwa_sales ks ON ks.id = p.sale_id JOIN members m ON m.id = p.member_id
      WHERE ${pointsWhere}
      GROUP BY m.id
      ORDER BY SUM(p.amount) DESC, name`,
    [from, to, branchId]
  )).rows;
  const amountCents = members.reduce((sum, row) => sum + toCents(row.amount), 0);
  return res.json({
    success: true, from, to, pesosPerPoint: PESOS_PER_KADIWA_POINT, members,
    totals: { members: members.length, amount: centsToString(amountCents), points: (Math.round(amountCents / PESOS_PER_KADIWA_POINT) / 100).toFixed(2) },
  });
}

// GET /api/kadiwa/member-points/:memberId?from&to&branch=all|<id>
// One member's purchases in the period, newest first, each with its points.
export async function getKadiwaMemberPoints(req, res) {
  const memberId = Number(req.params.memberId);
  if (!Number.isInteger(memberId) || memberId <= 0) throw badRequest('Choose a valid member.');
  const { from, to } = readPointsPeriod(req.query);
  const branchId = readBranchFilter(req.query.branch);
  const member = (await query(`SELECT m.id AS "memberId", m.member_number AS "memberNumber", ${memberName} AS name, m.barangay, m.status FROM members m WHERE m.id = $1`, [memberId])).rows[0];
  if (!member) throw notFound('Member not found.');
  const purchases = (await query(
    `SELECT p.sale_id AS "saleId", TO_CHAR(ks.sale_date, 'YYYY-MM-DD') AS "saleDate", kb.name AS "branchName", ks.encoder_name AS seller,
            p.amount, ROUND(p.amount / ${PESOS_PER_KADIWA_POINT}, 2) AS points
       FROM kadiwa_sale_members p JOIN kadiwa_sales ks ON ks.id = p.sale_id LEFT JOIN kadiwa_branches kb ON kb.id = ks.branch_id
      WHERE p.member_id = $4 AND ${pointsWhere}
      ORDER BY ks.sale_date DESC, ks.created_at DESC, p.id DESC
      LIMIT 1000`,
    [from, to, branchId, memberId]
  )).rows;
  const amountCents = purchases.reduce((sum, row) => sum + toCents(row.amount), 0);
  return res.json({ success: true, from, to, member, purchases, totals: { purchases: purchases.length, amount: centsToString(amountCents), points: (Math.round(amountCents / PESOS_PER_KADIWA_POINT) / 100).toFixed(2) } });
}

// The date written on a sales form: today when blank, never in the future.
function parseSaleDate(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (!isValidDateOnly(text) || text < '2000-01-01') throw badRequest('Enter the date of the sales as YYYY-MM-DD.');
  if (text > todayDateOnly()) throw badRequest('The date of the sales cannot be in the future.');
  return text;
}

// A sale is the daily sales form: the date, the goods sold (`goods`, each with
// its unit, price, quantity and total amount) and the expenses (`expenses`,
// each with what it was for and the amount; required with the goods, their sum
// is the sale's expenses). Store items sold from the inventory (`items`)
// decrement the stock and count as GROCERIES. The older per-category amounts
// and `totalExpenses` are still accepted. The seller is the person who saves
// the sale; a typed name is not taken.
// Store items sold from the inventory: [{ inventoryId, quantity, price }].
// price: the selling price typed at the sale, for goods (their price is set by
// the office each sale); groceries are sold at their inventory selling price.
function parseStoreItems(value) {
  const rawItems = Array.isArray(value) ? value.slice(0, 100) : [];
  return rawItems.map((item) => {
    const quantity = String(item?.quantity ?? '').trim();
    if (!item?.inventoryId || !QUANTITY_PATTERN.test(quantity) || Number(quantity) <= 0) throw badRequest('Each store item needs a product and a quantity greater than zero.');
    const priceText = String(item?.price ?? '').trim();
    const priceCents = priceText ? parseMoneyInput(priceText) : null;
    if (priceText && priceCents === null) throw badRequest('The selling price of a store item must be more than zero, with at most two decimals.');
    return { inventoryId: cleanString(String(item.inventoryId), 30), quantity, price: priceCents === null ? null : centsToString(priceCents) };
  });
}

// expensesOptional: the sale may have no expenses (none typed = none): the office's and the vendors' sales.
function readSaleBody(body, { expensesOptional = false } = {}) {
  const goods = parseGoodsLines(body.goods);
  const expenseLines = parseExpenseLines(body.expenses);
  if (goods.length && !expenseLines?.length && !expensesOptional) throw badRequest('Enter the expenses of the sale: what each was for and the amount (0 if there were none).');
  const expensesCents = expenseLines ? expenseLines.reduce((sum, line) => sum + line.cents, 0) : parseMoneyInput(body.totalExpenses ?? 0, { allowZero: true });
  if (expensesCents === null) throw badRequest('Total expenses must be a non-negative amount.');
  return { saleDate: parseSaleDate(body.saleDate), goods, expenseLines: expenseLines || [], expensesCents };
}

// The seller is always the person who saves the sale (their account's name);
// a typed seller name (sellerName, encoderName) is ignored.
export async function createKadiwaSale(req, res) {
  const body = req.body || {};
  const sellerName = recorderName(req.user).slice(0, 200);
  // Expenses are optional: none typed means none.
  const { saleDate, goods, expenseLines, expensesCents } = readSaleBody(body, { expensesOptional: true });
  const manual = {};
  for (const [field, category] of [['groceriesPrice', 'Groceries'], ['vegetablesPrice', 'Vegetables'], ['meatPrice', 'Meat']]) {
    const cents = parseMoneyInput(body[field] ?? 0, { allowZero: true });
    if (cents === null) throw badRequest('Sales amounts must be non-negative with at most two decimals.');
    manual[category] = cents;
  }
  const items = parseStoreItems(body.items);
  if (!goods.length && !items.length && Object.values(manual).every((cents) => cents === 0)) throw badRequest('Enter the quantity of at least one product sold.');
  const memberPurchases = parseMemberPurchases(body.memberPurchases);

  const saleId = await withTransaction(async (client) => {
    const branch = await openBranch(client, body.branchId);
    return insertKadiwaSale(client, req, { encoderName: sellerName, saleDate, manual, expensesCents, items, goods, expenseLines, memberPurchases, branchId: branch.id });
  });
  const sale = await query(`${salesSelect} WHERE s.id = $1`, [saleId]);
  return res.status(201).json({ success: true, sale: withLines(sale.rows[0]) });
}

// ----- Kadiwa store vendors ------------------------------------------------------------------------
// A vendor records the day's goods sold, the store items sold from the
// inventory, the expenses and the members who bought (the daily sales form)
// under their own name. The sale waits for an administrator to confirm it;
// until then it counts nowhere. Store items leave the stock when the sale is
// sent, so two sales cannot sell the same stock; a rejected sale puts them back.

const vendorName = (user) => cleanString(user?.full_name ?? '', 200) || cleanString(user?.username ?? '', 200);
// The branch the signed-in vendor sells at (the main store when none was set).
async function vendorBranch(db, req) {
  return (await db.query(
    `SELECT b.id, b.name, b.address, b.status FROM users u JOIN kadiwa_branches b ON b.id = COALESCE(u.kadiwa_branch_id, ${MAIN_BRANCH_ID}) WHERE u.id = $1`,
    [currentUserId(req)]
  )).rows[0] || null;
}

// GET /api/vendor/kadiwa  The goods and store items for the form, and the vendor's own sales, newest first.
export async function listVendorKadiwa(req, res) {
  const branch = await vendorBranch({ query }, req);
  const [goods, sales, inventory] = await Promise.all([
    goodsForForm({ query }),
    query(`${salesSelect} WHERE s.created_by = $1 ORDER BY s.created_at DESC, s.id DESC LIMIT 60`, [currentUserId(req)]),
    // Only the stock of the vendor's own branch.
    query(`${inventorySelect} WHERE deleted_at IS NULL AND branch_id = $1 ORDER BY ${inventoryOrder}`, [branch?.id ?? MAIN_BRANCH_ID]),
  ]);
  return res.json({ success: true, goods, inventory: inventory.rows, sales: sales.rows.map(withLines), branch });
}

// POST /api/vendor/kadiwa/sales { saleDate, goods, items, expenses, memberPurchases }
export async function createVendorKadiwaSale(req, res) {
  const body = req.body || {};
  const { saleDate, goods, expenseLines, expensesCents } = readSaleBody(body, { expensesOptional: true });
  const items = parseStoreItems(body.items);
  // Expenses alone are a sale too: a day's costs are recorded even when nothing was sold.
  if (!goods.length && !items.length && !expenseLines.length) throw badRequest('Enter the goods sold, a store item, or an expense.');
  const memberPurchases = parseMemberPurchases(body.memberPurchases);
  const encoderName = vendorName(req.user);
  const saleId = await withTransaction(async (client) => {
    const branch = await vendorBranch(client, req);
    if (!branch || branch.status !== 'active') throw conflict(`${branch?.name || 'Your branch'} is closed, so sales cannot be sent for it. Please ask the office.`);
    const id = await insertKadiwaSale(client, req, { encoderName, saleDate, manual: {}, expensesCents, items, goods, expenseLines, memberPurchases, pending: true, branchId: branch.id });
    await notifyAdmins(client, {
      type: 'kadiwa_sale_submitted', title: 'Kadiwa sale to review', severity: 'info', link: '/kadiwa', entityType: 'kadiwa_sale', entityId: id, dedupeKey: `kadiwa-sale-submitted-${id}`,
      message: `${encoderName} (${branch.name}) sent the sales and expenses of ${formatDateOnly(saleDate || todayDateOnly())} (${id}) for review.`,
    });
    return id;
  });
  const sale = await query(`${salesSelect} WHERE s.id = $1`, [saleId]);
  return res.status(201).json({ success: true, sale: withLines(sale.rows[0]) });
}

// Puts the store items of a sale back into the stock they were taken from.
async function returnSaleStock(client, id) {
  // Locked in a fixed order, like a sale locks them, so this cannot deadlock with one.
  await client.query(
    'SELECT id FROM kadiwa_inventory WHERE id IN (SELECT inventory_id FROM kadiwa_sale_items WHERE sale_id = $1) ORDER BY id FOR UPDATE', [id]
  );
  return (await client.query(
    `WITH sold AS (SELECT inventory_id, SUM(quantity) AS quantity FROM kadiwa_sale_items WHERE sale_id = $1 GROUP BY inventory_id)
     UPDATE kadiwa_inventory i SET stock = i.stock + sold.quantity, updated_at = NOW()
     FROM sold WHERE sold.inventory_id = i.id
     RETURNING i.id, i.name, sold.quantity`, [id]
  )).rows;
}

// Confirming counts a vendor's sale in the totals, reports and net income;
// rejecting sends it back with the reason (required). Either way the audit log
// records the administrator who did it, and the vendor is told. Runs inside
// the caller's transaction.
async function reviewOneSale(client, req, id, decision, notes) {
  const status = decision === 'confirm' ? 'completed' : 'rejected';
  const sale = (await client.query('SELECT * FROM kadiwa_sales WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!sale) throw notFound(`Sale ${id} not found.`);
  if (sale.status !== 'pending') throw conflict(`Sale ${id} was already ${sale.status === 'completed' ? 'confirmed' : 'rejected'}.`);
  await client.query(
    'UPDATE kadiwa_sales SET status = $1, reviewed_by = $2, reviewed_at = NOW(), review_notes = $3 WHERE id = $4',
    [status, currentUserId(req), notes || null, id]
  );
  // A rejected sale's store items go back to the stock they were taken from.
  let returned = [];
  if (decision === 'reject') {
    returned = await returnSaleStock(client, id);
  }
  const net = toCents(sale.net_sales);
  const gross = toCents(sale.groceries) + toCents(sale.vegetables) + toCents(sale.meat);
  await createAuditLog({
    client,
    user: req.user,
    action: decision === 'confirm' ? 'KADIWA_SALE_CONFIRMED' : 'KADIWA_SALE_REJECTED',
    module: 'Kadiwa',
    entityType: 'kadiwa_sale',
    entityId: id,
    description: `${decision === 'confirm' ? 'Confirmed' : 'Rejected'} Kadiwa sale ${id} of vendor ${sale.encoder_name} (${formatDateOnly(sale.sale_date)})`,
    oldValues: { status: 'pending' },
    newValues: {
      status, vendor: sale.encoder_name, sale_date: sale.sale_date, total_sales: centsToString(gross), total_expenses: sale.total_expenses, net_sales: sale.net_sales,
      ...(decision === 'confirm' ? { capital_change: capitalChange(net) } : { reason: notes, stock_returned: returned.map((row) => ({ id: row.id, name: row.name, quantity: row.quantity })) }),
      ...(decision === 'confirm' && notes ? { notes } : {}),
    },
    targetUserId: sale.created_by,
    ...getRequestMeta(req),
  });
  if (sale.created_by) {
    await notifyUser(client, sale.created_by, decision === 'confirm'
      ? { type: 'kadiwa_sale_confirmed', title: 'Sale confirmed', severity: 'success', link: '/vendor', entityType: 'kadiwa_sale', entityId: id, dedupeKey: `kadiwa-sale-reviewed-${id}`,
        message: `Your sales of ${formatDateOnly(sale.sale_date)} (${id}) were confirmed.${notes ? ` Note: ${notes}` : ''}` }
      : { type: 'kadiwa_sale_rejected', title: 'Sale rejected', severity: 'warning', link: '/vendor', entityType: 'kadiwa_sale', entityId: id, dedupeKey: `kadiwa-sale-reviewed-${id}`,
        message: `Your sales of ${formatDateOnly(sale.sale_date)} (${id}) were rejected: ${notes} Please send them again, corrected.` });
  }
}

function readDecision(body) {
  const decision = body?.decision;
  if (decision !== 'confirm' && decision !== 'reject') throw badRequest('Choose to confirm or reject the sale.');
  const notes = cleanString(body?.notes ?? '', 1000);
  if (decision === 'reject' && !notes) throw badRequest('Enter the reason the sale is rejected, so the vendor can correct it.');
  return { decision, notes };
}

// POST /api/kadiwa/sales/:id/review { decision: confirm | reject, notes }
export async function reviewKadiwaSale(req, res) {
  const id = cleanString(String(req.params.id ?? ''), 30);
  const { decision, notes } = readDecision(req.body);
  await withTransaction((client) => reviewOneSale(client, req, id, decision, notes));
  const sale = await query(`${salesSelect} WHERE s.id = $1`, [id]);
  return res.json({ success: true, sale: withLines(sale.rows[0]) });
}

// POST /api/kadiwa/sales/review { ids, decision, notes }
// One vendor's report for a day, sent in several parts: every part confirmed
// or rejected together, or none if one cannot be (already reviewed, not found).
export async function reviewKadiwaSales(req, res) {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map((value) => cleanString(String(value ?? ''), 30)).filter(Boolean))].sort();
  if (!ids.length || ids.length > 100) throw badRequest('Choose the sales to review (at most 100).');
  const { decision, notes } = readDecision(req.body);
  await withTransaction(async (client) => {
    for (const id of ids) await reviewOneSale(client, req, id, decision, notes);
  });
  const sales = await query(`${salesSelect} WHERE s.id = ANY($1::varchar[]) ORDER BY s.created_at, s.id`, [ids]);
  return res.json({ success: true, sales: sales.rows.map(withLines) });
}

// ----- Correcting saved sales --------------------------------------------------------------------
// A sale typed wrong is edited or deleted by an administrator. Its stock, the
// totals, the net income and the members' Kadiwa points all follow, and the
// audit log keeps what it was. Only sales that count (completed): a vendor's
// sale still waiting is confirmed or rejected instead.
async function lockSavedSale(client, id) {
  const locked = (await client.query('SELECT status FROM kadiwa_sales WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!locked) throw notFound(`Sale ${id} not found. It may have been deleted already.`);
  if (locked.status !== 'completed') throw conflict(`Sale ${id} is ${locked.status === 'pending' ? 'still waiting for review: confirm or reject it' : 'rejected, so it is not counted'}.`);
  return (await client.query(`${salesSelect} WHERE s.id = $1`, [id])).rows[0];
}
const saleGrossCents = (sale) => toCents(sale.groceries) + toCents(sale.vegetables) + toCents(sale.meat);
// A sale as the audit log keeps it.
const saleForAudit = (sale) => ({
  sale_date: sale.saleDate, seller: sale.seller, branch_id: sale.branchId, total_sales: centsToString(saleGrossCents(sale)),
  total_expenses: sale.totalExpenses, cost_of_goods: sale.costOfGoods, net_sales: sale.netSales,
  goods: sale.goods, items: sale.items, expenses: sale.expenses, member_purchases: sale.memberPurchases,
});
const vendorTarget = (sale) => (sale.byVendor ? { targetUserId: sale.createdBy } : {});

// PATCH /api/kadiwa/sales/:id { saleDate, goods, items, expenses, memberPurchases }
// The whole sale as it should be; what is not on it any more is taken off. The
// sale ID, the branch, and who recorded it stay. Category amounts of older sales
// that no line accounts for stay as they are.
export async function updateKadiwaSale(req, res) {
  const id = cleanString(String(req.params.id ?? ''), 30);
  const body = req.body || {};
  for (const part of ['goods', 'items', 'expenses', 'memberPurchases']) {
    if (!Array.isArray(body[part])) throw badRequest('Send the whole sale: its goods, store items, expenses and member purchases.');
  }
  const { saleDate, goods, expenseLines, expensesCents } = readSaleBody(body, { expensesOptional: true });
  if (!saleDate) throw badRequest('Enter the date of the sales.');
  const items = parseStoreItems(body.items);
  const memberPurchases = parseMemberPurchases(body.memberPurchases);
  await withTransaction(async (client) => {
    const before = await lockSavedSale(client, id);
    const manual = { Groceries: toCents(before.groceries), Vegetables: toCents(before.vegetables), Meat: toCents(before.meat) };
    const group = (category) => (category === 'Other' ? 'Groceries' : category);
    for (const good of before.goods) manual[group(good.category)] -= toCents(good.amount);
    for (const item of before.items) manual[group(item.category)] -= toCents(item.lineTotal);
    for (const key of Object.keys(manual)) manual[key] = Math.max(0, manual[key]);
    if (!goods.length && !items.length && !expenseLines.length && Object.values(manual).every((cents) => cents === 0)) throw badRequest('Nothing is left on this sale. Delete the sale instead.');

    const recorded = { items: new Map(), members: new Set(before.memberPurchases.map((line) => Number(line.memberId))) };
    for (const item of before.items) if (!recorded.items.has(item.inventoryId)) recorded.items.set(item.inventoryId, { unitPrice: String(item.unitPrice), unitCost: item.unitCost === null ? null : String(item.unitCost) });

    // Every product the sale had or will have, locked together in the one order sales lock them.
    await client.query('SELECT id FROM kadiwa_inventory WHERE id = ANY($1::varchar[]) ORDER BY id FOR UPDATE', [[...new Set([...recorded.items.keys(), ...items.map((item) => item.inventoryId)])]]);
    await returnSaleStock(client, id);
    for (const table of ['kadiwa_sale_items', 'kadiwa_sale_goods', 'kadiwa_sale_expenses', 'kadiwa_sale_members']) await client.query(`DELETE FROM ${table} WHERE sale_id = $1`, [id]);
    const priced = await priceSale(client, { manual, expensesCents, items, goods, memberPurchases, branchId: before.branchId, recorded });
    await client.query(
      `UPDATE kadiwa_sales SET sale_date = $2::date, groceries = $3::numeric, vegetables = $4::numeric, meat = $5::numeric,
              total_expenses = $6::numeric, cost_of_goods = $7::numeric, net_sales = $8::numeric WHERE id = $1`,
      [id, saleDate, centsToString(priced.groceries), centsToString(priced.totals.Vegetables || 0), centsToString(priced.totals.Meat || 0), centsToString(expensesCents), centsToString(priced.costCents), centsToString(priced.net)]
    );
    await writeSaleLines(client, id, { goods, expenseLines, memberPurchases, priced });
    const lowStock = await takeSaleStock(client, priced);
    const after = (await client.query(`${salesSelect} WHERE s.id = $1`, [id])).rows[0];
    const change = toCents(after.netSales) - toCents(before.netSales);
    await createAuditLog({
      client, user: req.user, action: 'KADIWA_SALE_UPDATED', module: 'Kadiwa', entityType: 'kadiwa_sale', entityId: id,
      description: `Edited Kadiwa sale ${id} of ${formatDateOnly(before.saleDate)}`,
      oldValues: saleForAudit(before), newValues: { ...saleForAudit(after), ...(change ? { capital_change: capitalChange(change) } : {}) },
      ...vendorTarget(before), ...getRequestMeta(req),
    });
    await notifyLowStock(client, id, before.branchId, lowStock);
  });
  const sale = await query(`${salesSelect} WHERE s.id = $1`, [id]);
  return res.json({ success: true, sale: withLines(sale.rows[0]) });
}

// DELETE /api/kadiwa/sales/:id  A wrong or repeated sale: its store items go back
// to the stock and its members lose the points it gave. A scanned form saved as
// this sale goes back to review, so the paper can be saved again or deleted.
export async function deleteKadiwaSale(req, res) {
  const id = cleanString(String(req.params.id ?? ''), 30);
  const result = await withTransaction(async (client) => {
    const before = await lockSavedSale(client, id);
    const returned = await returnSaleStock(client, id);
    const scans = (await client.query(
      `UPDATE document_scans SET review_status = 'needs_review', posted_module = NULL, posted_record_id = NULL, posted_at = NULL, posted_by = NULL,
              posted_automatically = FALSE, undone_at = NOW(), undone_by = $2, undone_record_id = $1, updated_at = NOW()
        WHERE posted_module = 'kadiwa' AND posted_record_id = $1 RETURNING id`,
      [id, currentUserId(req)]
    )).rows.map((row) => Number(row.id));
    // Its items, goods, expenses and member purchases go with it.
    await client.query('DELETE FROM kadiwa_sales WHERE id = $1', [id]);
    await createAuditLog({
      client, user: req.user, action: 'KADIWA_SALE_DELETED', module: 'Kadiwa', entityType: 'kadiwa_sale', entityId: id,
      description: `Deleted Kadiwa sale ${id} of ${formatDateOnly(before.saleDate)} (PHP ${centsToString(saleGrossCents(before))})`,
      oldValues: saleForAudit(before),
      newValues: {
        deleted: true, stock_returned: returned.map((row) => ({ id: row.id, name: row.name, quantity: row.quantity })),
        ...(scans.length ? { scans_back_to_review: scans } : {}), capital_change: capitalChange(-toCents(before.netSales)),
      },
      ...vendorTarget(before), ...getRequestMeta(req),
    });
    return { id, stockReturned: returned.length, scansToReview: scans.length };
  });
  return res.json({ success: true, ...result });
}

// DELETE /api/kadiwa/member-points/:memberId?from&to&branch=all|<id>&sale=<sale ID>
// Takes a member's purchases off the sales of the period shown (or off one
// sale), with their Kadiwa points. The sales themselves, their totals and the
// stock do not change.
export async function deleteKadiwaMemberPoints(req, res) {
  const memberId = Number(req.params.memberId);
  if (!Number.isInteger(memberId) || memberId <= 0) throw badRequest('Choose a valid member.');
  const { from, to } = readPointsPeriod(req.query);
  const branchId = readBranchFilter(req.query.branch);
  const saleId = cleanString(String(req.query.sale ?? ''), 30) || null;
  const result = await withTransaction(async (client) => {
    const found = (await client.query(
      `SELECT p.id, p.sale_id, p.member_number, p.member_name, p.amount, TO_CHAR(ks.sale_date, 'YYYY-MM-DD') AS sale_date
         FROM kadiwa_sale_members p JOIN kadiwa_sales ks ON ks.id = p.sale_id
        WHERE p.member_id = $4 AND ($5::varchar IS NULL OR p.sale_id = $5) AND ${pointsWhere}
        ORDER BY ks.id FOR UPDATE OF ks, p`,
      [from, to, branchId, memberId, saleId]
    )).rows;
    if (!found.length) throw notFound('No purchases of this member were found. They may have been deleted already.');
    await client.query('DELETE FROM kadiwa_sale_members WHERE id = ANY($1::bigint[])', [found.map((row) => row.id)]);
    const cents = found.reduce((sum, row) => sum + toCents(row.amount), 0);
    const points = (Math.round(cents / PESOS_PER_KADIWA_POINT) / 100).toFixed(2);
    const { member_name: name, member_number: number } = found[found.length - 1];
    await createAuditLog({
      client, user: req.user, action: 'KADIWA_POINTS_DELETED', module: 'Kadiwa', entityType: 'member', entityId: String(memberId),
      description: `Deleted ${points} Kadiwa points of ${name} (${number}) from ${found.length === 1 ? `sale ${found[0].sale_id}` : `${found.length} sales`}`,
      oldValues: { points, amount: centsToString(cents), purchases: found.map((row) => ({ sale: row.sale_id, sale_date: row.sale_date, amount: row.amount })) },
      newValues: { deleted: true }, ...getRequestMeta(req),
    });
    return { purchases: found.length, amount: centsToString(cents), points };
  });
  return res.json({ success: true, ...result });
}

// The inventory a product is in (groceries or goods); `fallback` when not sent.
function readInventoryKind(value, fallback, prefix = '') {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  if (!INVENTORY_KINDS[text]) throw badRequest(`${prefix}Choose the inventory: Groceries or Goods.`);
  return text;
}

// Parses one product from the add sheet or the edit form: its name, size
// (150 g, 1.5 L), the unit it is counted in, the quantity, selling price,
// cost price and low-stock level. `prefix` names the sheet row in errors.
// `kind`: the inventory it goes to when the row does not say (groceries or goods).
// Goods have no selling price (it is typed at each sale): price is null when
// left blank for goods, or for an edit that does not say the inventory (checked there).
function parseInventoryInput(body, { prefix = '', kind: defaultKind = 'groceries' } = {}) {
  const fail = (message) => badRequest(`${prefix}${message}`);
  const name = cleanString(body.name, 200);
  if (!name) throw fail('Enter the product name.');
  const kind = readInventoryKind(body.kind, defaultKind, prefix);
  const category = body.category || 'Groceries';
  if (!CATEGORIES.includes(category)) throw fail('Choose a valid category.');
  const sizeValue = String(body.sizeValue ?? '').trim() || null;
  if (sizeValue && (!SIZE_PATTERN.test(sizeValue) || Number(sizeValue) <= 0 || Number(sizeValue) > 999999)) throw fail('The size must be a number greater than zero, like 150 or 1.5.');
  const sizeUnit = sizeValue ? SIZE_UNITS[String(body.sizeUnit ?? '').trim().toLowerCase()] || null : null;
  if (sizeValue && !sizeUnit) throw fail('Choose the size unit: mL, L, mg, g or kg.');
  const unit = cleanString(body.unit || 'pc', 40);
  if (!unit) throw fail('Choose what the quantity is counted in.');
  const stock = String(body.stock ?? 0).trim();
  if (!QUANTITY_PATTERN.test(stock)) throw fail('The quantity must be zero or more, with at most two decimals.');
  const priceText = String(body.price ?? '').trim();
  const priceCents = priceText || kind === 'groceries' ? parseMoneyInput(priceText, { allowZero: true }) : null;
  if (priceCents === null && (priceText || kind === 'groceries')) throw fail('Enter the selling price, with at most two decimals.');
  const costText = String(body.costPrice ?? '').trim();
  if (!costText) throw fail('Enter the cost price.');
  const costCents = parseMoneyInput(costText, { allowZero: true });
  if (costCents === null) throw fail('The cost price must be zero or more, with at most two decimals.');
  const reorderLevel = String(body.reorderLevel ?? 10).trim();
  if (!QUANTITY_PATTERN.test(reorderLevel)) throw fail('The low-stock level must be zero or more.');
  return { name, kind, category, sizeValue, sizeUnit, unit, stock, price: priceCents === null ? null : centsToString(priceCents), costPrice: costCents === null ? null : centsToString(costCents), reorderLevel };
}

// The same product is the same name, size and counting unit (Toyo 200 mL by
// the bottle); Toyo 1 L is another product.
const sameProductKey = (item) => [item.name.toLowerCase(), item.sizeValue === null ? '' : Number(item.sizeValue), item.sizeUnit || '', item.unit.toLowerCase()].join('|');

// The first of `items` already in the branch's stock (other than `exceptId`), or
// null. Both inventories (groceries and goods) are looked at, so a product is
// kept in one of them only; `kind` says which.
async function findExisting(client, items, exceptId = null, branchId = MAIN_BRANCH_ID) {
  const result = await client.query(
    `SELECT i.ord::int AS ord, k.id, k.kind
       FROM unnest($1::text[], $2::numeric[], $3::text[], $4::text[]) WITH ORDINALITY AS i(name, size_value, size_unit, unit, ord)
       JOIN kadiwa_inventory k ON LOWER(k.name) = LOWER(i.name) AND k.size_value IS NOT DISTINCT FROM i.size_value
        AND k.size_unit IS NOT DISTINCT FROM i.size_unit AND LOWER(k.unit) = LOWER(i.unit)
      WHERE k.deleted_at IS NULL AND ($5::varchar IS NULL OR k.id <> $5) AND k.branch_id = $6
      ORDER BY i.ord LIMIT 1`,
    [items.map((item) => item.name), items.map((item) => item.sizeValue), items.map((item) => item.sizeUnit), items.map((item) => item.unit), exceptId, branchId]
  );
  return result.rows[0] ? { index: result.rows[0].ord - 1, id: result.rows[0].id, kind: result.rows[0].kind } : null;
}
const kindLabel = (kind) => INVENTORY_KINDS[kind] || INVENTORY_KINDS.groceries;

// Adds one product, or a whole sheet of them ({ items: [...] }) like a page of
// the inventory notebook. Nothing is saved when any row is invalid.
// kind: the inventory the sheet goes to, groceries (when not given) or goods.
export async function createInventoryItem(req, res) {
  const body = req.body || {};
  const rows = Array.isArray(body.items) ? body.items : [body];
  const kind = Array.isArray(body.items) ? readInventoryKind(body.kind, 'groceries') : 'groceries';
  const created = await withTransaction((client) => insertInventoryItems(client, req, rows, { branchId: body.branchId, kind }));
  return res.status(201).json({ success: true, items: created, item: created[0] });
}

// Checks and adds the rows of an inventory sheet inside the caller's
// transaction, and returns the products added. Shared by Add Inventory and by
// OCR-posted Add Inventory forms. `source` is added to the audit description;
// `branchId` is the branch whose stock they join (the main store when not given).
// `kind` is the inventory of the rows that do not name one (groceries when not given).
export async function insertInventoryItems(client, req, rows, { source = '', branchId, kind = 'groceries' } = {}) {
  if (!rows.length) throw badRequest('Add at least one product.');
  if (rows.length > MAX_SHEET_ROWS) throw badRequest(`Save at most ${MAX_SHEET_ROWS} products at a time.`);
  const rowLabel = (index) => (rows.length > 1 ? `Row ${index + 1}: ` : '');
  const items = rows.map((row, index) => parseInventoryInput(row && typeof row === 'object' ? row : {}, { prefix: rowLabel(index), kind }));
  const seen = new Map();
  items.forEach((item, index) => {
    const key = sameProductKey(item);
    if (seen.has(key)) throw badRequest(`${rowLabel(index)}${productLabel(item.name, item.sizeValue, item.sizeUnit)} is already on row ${seen.get(key) + 1}.`);
    seen.set(key, index);
  });

  // One add or edit at a time, so two admins cannot add the same product together.
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [INVENTORY_LOCK]);
  const branch = await openBranch(client, branchId);
  const existing = await findExisting(client, items, null, branch.id);
  if (existing) {
    const item = items[existing.index];
    throw conflict(`${rowLabel(existing.index)}${productLabel(item.name, item.sizeValue, item.sizeUnit)} (${item.unit}) is already in the ${branch.name} ${kindLabel(existing.kind)} inventory as ${existing.id}. Use Restock or Edit instead.`);
  }
  const column = (key) => items.map((item) => item[key]);
  const ids = (await client.query(
    `INSERT INTO kadiwa_inventory (id, name, category, size_value, size_unit, unit, stock, price, cost_price, reorder_level, branch_id, kind)
     SELECT 'INV-' || LPAD(nextval('kadiwa_inventory_seq')::text, 4, '0'), r.name, r.category, r.size_value, r.size_unit, r.unit, r.stock, r.price, r.cost_price, r.reorder_level, $10, r.kind
       FROM unnest($1::text[], $2::text[], $3::numeric[], $4::text[], $5::text[], $6::numeric[], $7::numeric[], $8::numeric[], $9::numeric[], $11::text[])
            WITH ORDINALITY AS r(name, category, size_value, size_unit, unit, stock, price, cost_price, reorder_level, kind, ord)
      ORDER BY r.ord
     RETURNING id`,
    [column('name'), column('category'), column('sizeValue'), column('sizeUnit'), column('unit'), column('stock'), items.map((item) => item.price ?? '0'), column('costPrice'), column('reorderLevel'), branch.id, column('kind')]
  )).rows.map((row) => row.id);
  const kinds = [...new Set(items.map((item) => kindLabel(item.kind)))].join(' and ');
  const description = `${items.length === 1
    ? `Added inventory item ${productLabel(items[0].name, items[0].sizeValue, items[0].sizeUnit)}`
    : `Added ${items.length} inventory items`} to ${branch.name} (${kinds})${source ? ` ${source}` : ''}`;
  await createAuditLog({ client, user: req.user, action: 'INVENTORY_CREATED', module: 'Kadiwa', entityType: 'kadiwa_inventory', entityId: ids.length === 1 ? ids[0] : null, description, newValues: items.length === 1 ? { id: ids[0], ...items[0] } : { items: items.map((item, index) => ({ id: ids[index], ...item })) }, ...getRequestMeta(req) });
  return (await client.query(`${inventorySelect} WHERE id = ANY($1::varchar[]) ORDER BY ${inventoryOrder}`, [ids])).rows;
}

// Edits a product. The quantity on hand changes here only to record a physical
// count, and only while it is still what the form was opened with
// (`expectedStock`), so a sale or restock saved in the meantime is never lost.
// kind moves it to the other inventory (groceries or goods); left out, it stays.
export async function updateInventoryItem(req, res) {
  const id = cleanString(req.params.id, 30);
  const body = req.body || {};
  const input = parseInventoryInput(body, { kind: null });
  const counted = body.stock === undefined || body.stock === null || String(body.stock).trim() === '' ? null : input.stock;
  const expected = String(body.expectedStock ?? '').trim();
  const item = await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [INVENTORY_LOCK]);
    const before = (await client.query(`${inventorySelect} WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id])).rows[0];
    if (!before) throw notFound('Inventory item not found.');
    const existing = await findExisting(client, [input], id, before.branchId);
    if (existing) throw conflict(`${productLabel(input.name, input.sizeValue, input.sizeUnit)} (${input.unit}) is already in this branch's ${kindLabel(existing.kind)} inventory as ${existing.id}.`);
    if (input.price === null && (input.kind ?? before.kind) !== 'goods') throw badRequest('Enter the selling price, with at most two decimals.');
    const stockChanged = counted !== null && toCents(counted) !== toCents(before.stock);
    if (stockChanged && (!QUANTITY_PATTERN.test(expected) || toCents(expected) !== toCents(before.stock))) {
      throw conflict(`The quantity of ${productLabel(before.name, before.sizeValue, before.sizeUnit)} is now ${Number(before.stock)} ${before.unit}: a sale or restock was saved while you were editing. Open it again to enter the count.`);
    }
    await client.query(
      `UPDATE kadiwa_inventory
          SET name = $2, category = $3, size_value = $4::numeric, size_unit = $5, unit = $6, price = COALESCE($7::numeric, price),
              cost_price = $8::numeric, reorder_level = $9::numeric, stock = COALESCE($10::numeric, stock), kind = COALESCE($11, kind), updated_at = NOW()
        WHERE id = $1`,
      [id, input.name, input.category, input.sizeValue, input.sizeUnit, input.unit, input.price, input.costPrice, input.reorderLevel, stockChanged ? counted : null, input.kind]
    );
    const after = (await client.query(`${inventorySelect} WHERE id = $1`, [id])).rows[0];
    const changed = Object.keys(after).filter((key) => key !== 'updatedAt' && String(after[key] ?? '') !== String(before[key] ?? ''));
    if (changed.length) {
      await createAuditLog({
        client, user: req.user, action: stockChanged ? 'INVENTORY_COUNTED' : 'INVENTORY_UPDATED', module: 'Kadiwa', entityType: 'kadiwa_inventory', entityId: id,
        description: `${stockChanged ? 'Counted and updated' : 'Updated'} ${productLabel(after.name, after.sizeValue, after.sizeUnit)}`,
        oldValues: Object.fromEntries(changed.map((key) => [key, before[key]])), newValues: Object.fromEntries(changed.map((key) => [key, after[key]])), ...getRequestMeta(req),
      });
    }
    return after;
  });
  return res.json({ success: true, item });
}

// Deletes a product. One never sold is removed. One that was sold stays for its
// past sales, marked deleted: it leaves the inventory, its totals and the sale
// forms, and the same product can be added again as a new one.
export async function deleteInventoryItem(req, res) {
  const id = cleanString(req.params.id, 30);
  const result = await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [INVENTORY_LOCK]);
    const before = (await client.query(`${inventorySelect} WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id])).rows[0];
    if (!before) throw notFound('Inventory item not found.');
    const pastSales = (await client.query('SELECT COUNT(DISTINCT sale_id)::int AS count FROM kadiwa_sale_items WHERE inventory_id = $1', [id])).rows[0].count;
    if (pastSales) await client.query('UPDATE kadiwa_inventory SET deleted_at = NOW(), deleted_by = $2, updated_at = NOW() WHERE id = $1', [id, currentUserId(req)]);
    else await client.query('DELETE FROM kadiwa_inventory WHERE id = $1', [id]);
    const name = productLabel(before.name, before.sizeValue, before.sizeUnit);
    await createAuditLog({
      client, user: req.user, action: 'INVENTORY_DELETED', module: 'Kadiwa', entityType: 'kadiwa_inventory', entityId: id,
      description: `Deleted ${name}${pastSales ? ` (kept for its ${pastSales} past ${pastSales === 1 ? 'sale' : 'sales'})` : ''}`,
      oldValues: before, newValues: { deleted: true, kept_for_past_sales: pastSales > 0, past_sales: pastSales }, ...getRequestMeta(req),
    });
    return { id, name, keptForPastSales: pastSales > 0, pastSales };
  });
  return res.json({ success: true, ...result });
}

// POST /api/kadiwa/inventory/:id/transfer { branchId, quantity }
// Sends stock from one branch's inventory (usually the office's main store) to
// another open branch: it leaves this product's stock and joins the same
// product at that branch (name, size and counting unit), which is added there
// with the same prices when the branch does not have it yet.
export async function transferInventoryItem(req, res) {
  const id = cleanString(req.params.id, 30);
  const quantity = String(req.body?.quantity ?? '').trim();
  if (!QUANTITY_PATTERN.test(quantity) || Number(quantity) <= 0) throw badRequest('Enter the quantity to send, greater than zero.');
  const result = await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [INVENTORY_LOCK]);
    const source = (await client.query('SELECT * FROM kadiwa_inventory WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id])).rows[0];
    if (!source) throw notFound('Inventory item not found.');
    const target = await openBranch(client, req.body?.branchId, { fallback: null });
    if (Number(target.id) === Number(source.branch_id)) throw badRequest('Choose another branch: the product is already in this one.');
    const name = productLabel(source.name, source.size_value, source.size_unit);
    if (toCents(quantity) > toCents(source.stock)) throw conflict(`Only ${Number(source.stock)} ${source.unit} of ${name} is in stock.`);
    const from = (await client.query('SELECT name FROM kadiwa_branches WHERE id = $1', [source.branch_id])).rows[0]?.name || 'the branch';

    const match = await findExisting(client, [{ name: source.name, sizeValue: source.size_value, sizeUnit: source.size_unit, unit: source.unit }], null, target.id);
    let targetId = match?.id;
    if (targetId) {
      await client.query('SELECT id FROM kadiwa_inventory WHERE id = $1 FOR UPDATE', [targetId]);
      await client.query('UPDATE kadiwa_inventory SET stock = stock + $1::numeric, updated_at = NOW() WHERE id = $2', [quantity, targetId]);
    } else {
      targetId = (await client.query(
        `INSERT INTO kadiwa_inventory (id, name, category, size_value, size_unit, unit, stock, price, cost_price, reorder_level, branch_id, kind)
         SELECT 'INV-' || LPAD(nextval('kadiwa_inventory_seq')::text, 4, '0'), name, category, size_value, size_unit, unit, $2::numeric, price, cost_price, reorder_level, $3, kind
           FROM kadiwa_inventory WHERE id = $1
         RETURNING id`,
        [id, quantity, target.id]
      )).rows[0].id;
    }
    await client.query('UPDATE kadiwa_inventory SET stock = stock - $1::numeric, updated_at = NOW() WHERE id = $2', [quantity, id]);
    await createAuditLog({
      client, user: req.user, action: 'INVENTORY_TRANSFERRED', module: 'Kadiwa', entityType: 'kadiwa_inventory', entityId: id,
      description: `Sent ${quantity} ${source.unit} of ${name} from ${from} to ${target.name}`,
      oldValues: { stock: source.stock }, newValues: { quantity, from_branch: from, to_branch: target.name, to_item: targetId, added_to_branch: !match },
      ...getRequestMeta(req),
    });
    const rows = (await client.query(`${inventorySelect} WHERE id = ANY($1::varchar[])`, [[id, targetId]])).rows;
    return { from: rows.find((row) => row.id === id), to: rows.find((row) => row.id === targetId), addedToBranch: !match };
  });
  return res.json({ success: true, ...result });
}

export async function restockInventoryItem(req, res) {
  const quantity = String(req.body?.quantity ?? '').trim();
  if (!QUANTITY_PATTERN.test(quantity) || Number(quantity) <= 0) throw badRequest('Restock quantity must be greater than zero.');
  const id = cleanString(req.params.id, 30);
  const item = await withTransaction(async (client) => {
    const before = (await client.query('SELECT stock, name, size_value, size_unit FROM kadiwa_inventory WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id])).rows[0];
    if (!before) throw notFound('Inventory item not found.');
    await client.query('UPDATE kadiwa_inventory SET stock = stock + $1::numeric, updated_at = NOW() WHERE id = $2', [quantity, id]);
    const after = (await client.query(`${inventorySelect} WHERE id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'INVENTORY_RESTOCKED', module: 'Kadiwa', entityType: 'kadiwa_inventory', entityId: id, description: `Restocked ${productLabel(before.name, before.size_value, before.size_unit)}`, oldValues: { stock: before.stock }, newValues: { stock: after.stock, added: quantity }, ...getRequestMeta(req) });
    return after;
  });
  return res.json({ success: true, item });
}
