import { query, withTransaction } from '../config/db.js';
import { SQL_TODAY } from '../config/env.js';
import { createAuditLog } from '../utils/audit.js';
import { formatDateOnly, isValidDateOnly, todayDateOnly } from '../utils/dates.js';
import { badRequest, cleanString, conflict, currentUserId, forbidden, getRequestMeta, notFound, optionalString, paginationMeta, parseId, parsePagination, parseYearFilter } from '../utils/http.js';
import { centsToString, parseMoneyInput } from '../utils/money.js';
import { notifyAdmins, notifyMember } from '../services/notificationService.js';
import { sendEmailSafely } from '../services/emailService.js';
import { rentalDecisionEmail, rentalRequestReceivedEmail } from '../services/emailTemplates.js';
import { keepAlive } from '../utils/background.js';
import { emailMember } from '../services/memberEmails.js';
import { rentalApprovedSms, rentalDeclinedSms, textMember } from '../services/smsService.js';

// Rental duration keeps the existing ACIFAC rule: days = end_date - start_date,
// minimum 1 (a same-day rental counts as one day). Fee = daily_fee x days.
const DURATION_SQL = 'GREATEST(1, ($2::date - $1::date))';

// A rental is a member's (memberDatabaseId and memberId set) or a
// non-member's, known only by name (memberName; memberId null).
const requestSelect = `
  SELECT r.id, r.machinery_id AS "machineryId", m.name AS "machineryName", r.client_category AS "clientCategory",
         r.member_id AS "memberDatabaseId", r.member_name AS "memberName",
         COALESCE(mb.member_number, r.member_id::text) AS "memberId", r.purpose,
         r.start_date AS "startDate", r.end_date AS "endDate", r.duration,
         r.rental_fee AS "rentalFee", r.notes, r.status, r.submitted_at AS "submittedAt", r.reviewed_at AS "reviewedAt",
         r.review_notes AS "reviewNotes"
  FROM rental_requests r
  JOIN machinery m ON m.id = r.machinery_id
  LEFT JOIN members mb ON mb.id = r.member_id`;

const operationSelect = `
  SELECT o.id, o.machinery_id AS "machineryId", o.machinery_name AS "machineryName", o.rental_request_id AS "rentalRequestId",
         o.client_category AS "clientCategory", o.member_name AS "memberName", COALESCE(m.member_number, o.member_id::text) AS "memberId",
         o.purpose, o.start_date AS "startDate", o.end_date AS "endDate", o.duration,
         o.rental_fee AS "rentalFee", o.status, o.operator_name AS "operatorName", o.created_at AS "createdAt"
  FROM machinery_operations o LEFT JOIN members m ON m.id = o.member_id`;

const machinerySelect = `
  SELECT id, name, type, status, acquisition_date AS "acquisitionDate", last_maintenance AS "lastMaintenance",
         next_maintenance AS "nextMaintenance", daily_fee AS "dailyFee", updated_at AS "updatedAt",
         delivery_date AS "deliveryDate", condition, parent_machinery_id AS "parentMachineryId", pricing_mode AS "pricingMode",
         purchase_cost AS "purchaseCost"
  FROM machinery`;

// Combined Harvester Policy: a harvest is scheduled with the manager at least
// one week before the harvest day, and members come first (a non-member's
// request waits while a member asks for the same days).
export const HARVESTER_NOTICE_DAYS = 7;
export const isHarvester = (machine) => /harvest/i.test(`${machine?.type ?? ''}`);

export function addDays(dateOnly, days) {
  const date = new Date(`${dateOnly}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const CONDITIONS = ['operational', 'non_operational', 'always_repair', 'idle'];
const PRICING_MODES = ['per_day', 'per_service'];

let lastRentalRefresh = 0;

// Read endpoints use this: at most once a minute per server instance, and the
// request does not wait for it. Changes to bookings refresh in their transaction.
export function refreshRentalStatusesInBackground() {
  if (Date.now() - lastRentalRefresh < 60000) return;
  lastRentalRefresh = Date.now();
  keepAlive(refreshRentalStatuses().catch((error) => console.error('Rental status refresh failed:', error instanceof Error ? error.message : error)));
}

// Operation status follows its dates (completed stays completed), and machine
// availability follows its operations; "maintenance" is only set by an admin.
export async function refreshRentalStatuses(db = null) {
  const run = db ? db.query.bind(db) : query;
  await run(
    `UPDATE machinery_operations SET status = CASE
        WHEN end_date < ${SQL_TODAY} THEN 'completed'
        WHEN start_date <= ${SQL_TODAY} THEN 'ongoing'
        ELSE 'scheduled' END
     WHERE status <> 'completed'
       AND status IS DISTINCT FROM CASE WHEN end_date < ${SQL_TODAY} THEN 'completed' WHEN start_date <= ${SQL_TODAY} THEN 'ongoing' ELSE 'scheduled' END`
  );
  await run(
    `UPDATE machinery m SET status = next.status, updated_at = NOW()
     FROM (
       SELECT mc.id, CASE WHEN EXISTS (SELECT 1 FROM machinery_operations o WHERE o.machinery_id = mc.id AND o.status = 'ongoing') THEN 'in-use' ELSE 'available' END AS status
       FROM machinery mc WHERE mc.status <> 'maintenance'
     ) next
     WHERE m.id = next.id AND m.status IS DISTINCT FROM next.status`
  );
  // The office is told when an approved booking's days begin (member or
  // non-member): each admin once per booking, from its start date until it
  // ends (one approved on its start date is told at once).
  await run(
    `INSERT INTO notifications (user_id, type, title, message, severity, link, entity_type, entity_id, dedupe_key)
     SELECT a.id, 'booking_due', 'Machine booking starts today',
            format('%s: %s%s, %s%s. Purpose: %s.', o.machinery_name, o.member_name,
                   CASE WHEN o.client_category = 'non_member' THEN ' (non-member)' ELSE '' END,
                   to_char(o.start_date, 'FMMonth DD, YYYY'),
                   CASE WHEN o.end_date > o.start_date THEN ' to ' || to_char(o.end_date, 'FMMonth DD, YYYY') ELSE '' END,
                   o.purpose),
            'info', '/machinery', 'machinery_operation', o.id::text, 'booking-due-' || o.id
     FROM machinery_operations o
     CROSS JOIN users a
     WHERE a.role = 'ADMIN' AND a.account_status = 'ACTIVE'
       AND o.status <> 'completed' AND o.start_date <= ${SQL_TODAY} AND o.end_date >= ${SQL_TODAY}
     ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`
  );
  // The member who rented is reminded on the last day of the booking that the
  // machine is due back, once per booking (a non-member has no account).
  await run(
    `INSERT INTO notifications (user_id, type, title, message, severity, link, entity_type, entity_id, dedupe_key)
     SELECT u.id, 'rental_return_due', 'Time to return the machine',
            format('Your rental of %s ends today, %s. Please return the machine to the ACIFAC office.', o.machinery_name, to_char(o.end_date, 'FMMonth DD, YYYY')),
            'warning', '/rental-booking', 'machinery_operation', o.id::text, 'rental-return-' || o.id
     FROM machinery_operations o
     JOIN users u ON u.member_id = o.member_id AND u.account_status = 'ACTIVE'
     WHERE o.rental_request_id IS NOT NULL AND o.status <> 'completed' AND o.end_date = ${SQL_TODAY}
     ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`
  );
}

async function assertNoOverlap(client, machineryId, startDate, endDate, excludeRequestId = null) {
  const overlap = await client.query(
    `SELECT o.id, o.start_date, o.end_date FROM machinery_operations o
     WHERE o.machinery_id = $1 AND o.status <> 'completed'
       AND o.start_date <= $3::date AND o.end_date >= $2::date
       AND ($4::int IS NULL OR o.rental_request_id IS DISTINCT FROM $4)
     LIMIT 1`,
    [machineryId, startDate, endDate, excludeRequestId]
  );
  if (overlap.rows[0]) {
    throw conflict(`This machine is already booked from ${overlap.rows[0].start_date} to ${overlap.rows[0].end_date}. Choose other dates.`);
  }
}

// ?year=YYYY (the operation year): the bookings listed are those that start in the year and those
// that started before it and are not completed yet (carried over); the total operations and revenue
// count the year only.
export async function listMachineryData(req, res) {
  refreshRentalStatusesInBackground();
  const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 50, maxLimit: 200 });
  const period = parseYearFilter(req.query.year);
  const yearArgs = [period?.from ?? null, period?.to ?? null];
  const listed = (a, b, alias = '') => `($${a}::date IS NULL OR ${alias}start_date BETWEEN $${a}::date AND $${b}::date OR (${alias}status <> 'completed' AND ${alias}start_date <= $${b}::date))`;
  const inYear = `($1::date IS NULL OR start_date BETWEEN $1::date AND $2::date)`;
  const [machinery, requests, operations, operationCount, summary] = await Promise.all([
    query(`${machinerySelect} ORDER BY id`),
    // Pending requests first, members' before non-members' (members come first).
    query(`${requestSelect} ORDER BY (r.status = 'pending') DESC, (r.status = 'pending' AND r.client_category = 'member') DESC, r.submitted_at DESC LIMIT 200`),
    query(`${operationSelect} WHERE ${listed(3, 4, 'o.')} ORDER BY o.start_date DESC, o.id DESC LIMIT $1 OFFSET $2`, [limit, offset, ...yearArgs]),
    query(`SELECT COUNT(*)::int AS total FROM machinery_operations WHERE ${listed(1, 2)}`, yearArgs),
    query(
      `SELECT COUNT(*) FILTER (WHERE ${inYear})::int AS "totalOperations",
              COUNT(*) FILTER (WHERE status = 'ongoing')::int AS "ongoingOperations",
              COUNT(*) FILTER (WHERE status = 'scheduled')::int AS "scheduledOperations",
              COALESCE(SUM(rental_fee) FILTER (WHERE ${inYear}), 0) AS "totalRevenue",
              (SELECT COUNT(*)::int FROM rental_requests WHERE status = 'pending') AS "pendingRequests"
       FROM machinery_operations`,
      yearArgs
    ),
  ]);
  return res.json({
    success: true,
    machinery: machinery.rows,
    requests: requests.rows,
    operations: operations.rows,
    operationsPagination: paginationMeta(page, limit, operationCount.rows[0].total),
    summary: summary.rows[0],
  });
}

// Minimal catalogue for members: the whole fleet, no member data, only
// availability. A per-service machine's fee (per hectare or per 100 bags) is
// charged when the office records the work under Services.
export async function listMachineryCatalog(req, res) {
  refreshRentalStatusesInBackground();
  const result = await query(`SELECT id, name, type, status, daily_fee AS "dailyFee", pricing_mode AS "pricingMode" FROM machinery ORDER BY id`);
  return res.json({ success: true, machinery: result.rows });
}

const MAX_CALENDAR_DAYS = 93;

// GET /api/machinery/availability?from=YYYY-MM-DD&to=YYYY-MM-DD: the booking
// calendar. Every machine, and the bookings that touch the days asked for:
// approved ones (booked) and requests still waiting for the office (pending).
// Members see when a machine is taken, not by whom; the office sees the renter.
export async function getMachineryAvailability(req, res) {
  refreshRentalStatusesInBackground();
  const from = cleanString(req.query.from, 10);
  const to = cleanString(req.query.to, 10);
  if (!isValidDateOnly(from) || !isValidDateOnly(to) || to < from) throw badRequest('Choose a valid date range (from and to, YYYY-MM-DD).');
  if ((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 >= MAX_CALENDAR_DAYS) throw badRequest(`Ask for at most ${MAX_CALENDAR_DAYS} days at a time.`);
  const office = req.user?.role === 'ADMIN';
  const [machinery, bookings] = await Promise.all([
    query(`SELECT id, name, type, status, pricing_mode AS "pricingMode" FROM machinery ORDER BY id`),
    query(
      `SELECT 'booked' AS status, o.machinery_id AS "machineryId", o.start_date AS "startDate", o.end_date AS "endDate",
              o.rental_request_id AS "requestId", o.member_name AS renter, o.purpose
       FROM machinery_operations o WHERE o.start_date <= $2::date AND o.end_date >= $1::date
       UNION ALL
       SELECT 'pending', r.machinery_id, r.start_date, r.end_date, r.id, r.member_name, r.purpose
       FROM rental_requests r WHERE r.status = 'pending' AND r.start_date <= $2::date AND r.end_date >= $1::date
       ORDER BY "startDate", "machineryId"`,
      [from, to]
    ),
  ]);
  const visible = bookings.rows.map(({ renter, purpose, requestId, ...booking }) => (office ? { ...booking, requestId, renter, purpose } : booking));
  return res.json({ success: true, from, to, machinery: machinery.rows, bookings: visible });
}

function readMachineryInput(body, { partial = false } = {}) {
  const values = {};
  if (!partial || body.name !== undefined) {
    values.name = cleanString(body.name, 200);
    if (!values.name) throw badRequest('Machinery name is required.');
  }
  if (!partial || body.type !== undefined) {
    values.type = cleanString(body.type, 80);
    if (!values.type) throw badRequest('Machinery type is required.');
  }
  if (!partial || body.pricingMode !== undefined) {
    const mode = body.pricingMode ?? 'per_day';
    if (!PRICING_MODES.includes(mode)) throw badRequest('Pricing must be per day or per service.');
    values.pricing_mode = mode;
  }
  // Per-service machines are priced by their service rates; a daily fee is optional.
  const dailyFeeOptional = !partial && values.pricing_mode === 'per_service' && (body.dailyFee === undefined || body.dailyFee === '');
  if (dailyFeeOptional) {
    values.daily_fee = '0.00';
  } else if (!partial || body.dailyFee !== undefined) {
    const cents = parseMoneyInput(body.dailyFee, { allowZero: true, max: 1000000 });
    if (cents === null) throw badRequest('Daily fee must be a non-negative amount.');
    values.daily_fee = centsToString(cents);
  }
  if (!partial || body.acquisitionDate !== undefined) {
    values.acquisition_date = cleanString(body.acquisitionDate, 10);
    if (!isValidDateOnly(values.acquisition_date)) throw badRequest('A valid acquisition date is required.');
  }
  if (body.deliveryDate !== undefined) {
    const value = optionalString(body.deliveryDate, 10);
    if (value && !isValidDateOnly(value)) throw badRequest('Delivery date must be a valid date.');
    values.delivery_date = value;
  }
  if (body.condition !== undefined) {
    const value = optionalString(body.condition, 20);
    if (value && !CONDITIONS.includes(value)) throw badRequest('Condition must be operational, non-operational, always under repair or idle.');
    values.condition = value;
  }
  if (body.parentMachineryId !== undefined) values.parent_machinery_id = optionalString(body.parentMachineryId, 20);
  // Optional, for the return on investment in Analytics: blank = not entered, 0 = a grant.
  if (body.purchaseCost !== undefined) {
    if (body.purchaseCost === null || String(body.purchaseCost).trim() === '') values.purchase_cost = null;
    else {
      const cents = parseMoneyInput(body.purchaseCost, { allowZero: true });
      if (cents === null) throw badRequest('Purchase cost must be a non-negative amount, or left blank.');
      values.purchase_cost = centsToString(cents);
    }
  }
  for (const [key, column] of [['lastMaintenance', 'last_maintenance'], ['nextMaintenance', 'next_maintenance']]) {
    if (body[key] !== undefined) {
      const value = optionalString(body[key], 10);
      if (value && !isValidDateOnly(value)) throw badRequest(`${key} must be a valid date.`);
      values[column] = value;
    }
  }
  if (body.status !== undefined) {
    if (!['available', 'maintenance'].includes(body.status)) throw badRequest('Status can be set to available or maintenance; in-use is set automatically by rentals.');
    values.status = body.status;
  }
  return values;
}

// An implement (e.g. a Rotavator) attaches to the machine that pulls it, one
// level deep: the parent cannot itself be attached, and a machine with
// implements cannot be attached to another.
async function assertParent(client, id, parentId) {
  if (!parentId) return;
  if (parentId === id) throw badRequest('A machine cannot be attached to itself.');
  const parent = (await client.query('SELECT id, parent_machinery_id FROM machinery WHERE id = $1', [parentId])).rows[0];
  if (!parent) throw badRequest('The machine to attach to was not found.');
  if (parent.parent_machinery_id) throw badRequest('That machine is itself attached to another machine. Attach to the main machine instead.');
  if (id && (await client.query('SELECT 1 FROM machinery WHERE parent_machinery_id = $1 LIMIT 1', [id])).rows[0]) {
    throw badRequest('This machine has implements attached, so it cannot be attached to another machine.');
  }
}

export async function createMachinery(req, res) {
  const values = readMachineryInput(req.body || {});
  const machine = await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['acifac-machinery-id']);
    await assertParent(client, null, values.parent_machinery_id);
    const next = await client.query(`SELECT COALESCE(MAX(NULLIF(regexp_replace(id, '\\D', '', 'g'), '')::int), 0) + 1 AS n FROM machinery WHERE id ~ '^M-[0-9]+$'`);
    const id = `M-${String(next.rows[0].n).padStart(3, '0')}`;
    await client.query(
      `INSERT INTO machinery (id, name, type, daily_fee, status, acquisition_date, last_maintenance, next_maintenance, delivery_date, condition, parent_machinery_id, pricing_mode, purchase_cost)
       VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, $8, $9, $10, $11, $12, $13::numeric)`,
      [id, values.name, values.type, values.daily_fee, values.status || 'available', values.acquisition_date, values.last_maintenance ?? null, values.next_maintenance ?? null,
        values.delivery_date ?? null, values.condition ?? null, values.parent_machinery_id ?? null, values.pricing_mode, values.purchase_cost ?? null]
    );
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_CREATED', module: 'Machinery', entityType: 'machinery', entityId: id, description: `Added machinery ${values.name}`, newValues: values, ...getRequestMeta(req) });
    return (await client.query(`${machinerySelect} WHERE id = $1`, [id])).rows[0];
  });
  return res.status(201).json({ success: true, machinery: machine });
}

export async function updateMachinery(req, res) {
  const id = cleanString(req.params.id, 20);
  const values = readMachineryInput(req.body || {}, { partial: true });
  if (!Object.keys(values).length) throw badRequest('Nothing to update.');
  const machine = await withTransaction(async (client) => {
    const before = (await client.query(`${machinerySelect} WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!before) throw notFound('Machinery not found.');
    if (values.parent_machinery_id !== undefined) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['acifac-machinery-id']);
      await assertParent(client, id, values.parent_machinery_id);
    }
    const columns = Object.keys(values);
    await client.query(
      `UPDATE machinery SET ${columns.map((column, index) => `${column} = $${index + 2}`).join(', ')}, updated_at = NOW() WHERE id = $1`,
      [id, ...columns.map((column) => values[column])]
    );
    if (values.status === 'available') await refreshRentalStatuses(client);
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_UPDATED', module: 'Machinery', entityType: 'machinery', entityId: id, description: `Updated machinery ${before.name}`, oldValues: before, newValues: values, ...getRequestMeta(req) });
    return (await client.query(`${machinerySelect} WHERE id = $1`, [id])).rows[0];
  });
  return res.json({ success: true, machinery: machine });
}

// Inserts a pending rental request inside the caller's transaction. Shared by
// the booking form and by OCR-posted machinery forms. A member's request names
// the member (memberId); a non-member's (clientCategory 'non_member', office
// only) has just the renter's name (clientName). A per-service machine's fee is
// charged when its work is recorded under Services; a per-day one's is its daily fee.
// requireNotice: the booking form checks the harvester's one week of notice;
// a paper form scanned later was handed in on its own date, so OCR does not.
export async function insertRentalRequest(client, req, { machineryId, memberId, clientCategory = 'member', clientName = '', purpose, notes, startDate, endDate, requireNotice = false }) {
  const machine = (await client.query('SELECT id, name, type, daily_fee, status, pricing_mode FROM machinery WHERE id = $1 FOR UPDATE', [cleanString(String(machineryId), 20)])).rows[0];
  if (!machine) throw notFound('Machinery not found.');
  if (machine.status === 'maintenance') throw conflict('That machinery is under maintenance and cannot be booked right now.');
  if (requireNotice && isHarvester(machine)) {
    const earliest = addDays(todayDateOnly(), HARVESTER_NOTICE_DAYS);
    if (startDate < earliest) {
      throw badRequest(`A harvester is scheduled at least one week before the harvest (Combined Harvester Policy). The earliest harvest day you can book now is ${formatDateOnly(earliest)}.`);
    }
  }
  await assertNoOverlap(client, machine.id, startDate, endDate);
  let renter;
  if (clientCategory === 'non_member') {
    renter = { id: null, full_name: clientName, label: `${clientName} (non-member)` };
  } else {
    const member = (await client.query(`SELECT id, TRIM(CONCAT_WS(' ', first_name, middle_name, last_name, suffix)) AS full_name FROM members WHERE id = $1 AND status = 'active'`, [memberId])).rows[0];
    if (!member) throw badRequest('Active member record not found.');
    renter = { ...member, label: member.full_name };
  }
  const inserted = await client.query(
    `INSERT INTO rental_requests (machinery_id, client_category, member_id, member_name, purpose, start_date, end_date, duration, rental_fee, notes)
     VALUES ($3, $9, $4, $5, $6, $1::date, $2::date, ${DURATION_SQL}, $7::numeric * ${DURATION_SQL}, $8) RETURNING id`,
    [startDate, endDate, machine.id, renter.id, renter.full_name, purpose, machine.daily_fee, notes, clientCategory]
  );
  const id = inserted.rows[0].id;
  await createAuditLog({ client, user: req.user, action: 'RENTAL_REQUESTED', module: 'Machinery', entityType: 'rental_request', entityId: String(id), description: `Rental request for ${machine.name} by ${renter.label}`, newValues: { machinery_id: machine.id, client_category: clientCategory, start_date: startDate, end_date: endDate }, ...getRequestMeta(req) });
  await notifyAdmins(client, { type: 'rental_requested', title: 'New rental request', message: `${renter.label} requested ${machine.name} from ${startDate} to ${endDate}.`, link: '/machinery', entityType: 'rental_request', entityId: id, dedupeKey: `rental-${id}-requested` }, { exceptUserId: req.user.role === 'ADMIN' ? currentUserId(req) : null });
  return (await client.query(`${requestSelect} WHERE r.id = $1`, [id])).rows[0];
}

export async function createRentalRequest(req, res) {
  const { machineryId, memberDatabaseId } = req.body || {};
  const purpose = cleanString(req.body?.purpose, 1000);
  const notes = cleanString(req.body?.notes, 1000);
  const startDate = cleanString(req.body?.startDate, 10);
  const endDate = cleanString(req.body?.endDate, 10);
  if (!machineryId || !purpose || !isValidDateOnly(startDate) || !isValidDateOnly(endDate)) throw badRequest('Machinery, valid dates, and purpose are required.');
  if (endDate < startDate) throw badRequest('End date cannot be before the start date.');
  if (startDate < todayDateOnly()) throw badRequest('Start date cannot be in the past.');

  // The office may record a rental for someone who is not a member, by name only.
  const clientCategory = req.body?.clientCategory ?? 'member';
  if (!['member', 'non_member'].includes(clientCategory)) throw badRequest('The renter must be a member or a non-member.');
  if (clientCategory === 'non_member') {
    if (req.user.role !== 'ADMIN') throw forbidden('Only the cooperative office can record a rental for a non-member.');
    const clientName = cleanString(req.body?.clientName, 200);
    if (!clientName) throw badRequest('Enter the non-member\'s full name.');
    const request = await withTransaction((client) => insertRentalRequest(client, req, { machineryId, clientCategory, clientName, purpose, notes, startDate, endDate, requireNotice: true }));
    return res.status(201).json({ success: true, request });
  }

  const requestedMemberId = req.user.role === 'ADMIN' ? parseId(memberDatabaseId, 'member') : Number(req.user.member_id);
  if (!Number.isInteger(requestedMemberId) || requestedMemberId <= 0) throw badRequest('A valid member is required.');

  const request = await withTransaction((client) => insertRentalRequest(client, req, { machineryId, memberId: requestedMemberId, purpose, notes, startDate, endDate, requireNotice: true }));
  void emailMember(request.memberDatabaseId, (recipient) => rentalRequestReceivedEmail({ memberName: recipient.full_name, machineryName: request.machineryName, startDate: request.startDate, endDate: request.endDate, rentalFee: request.rentalFee }));
  return res.status(201).json({ success: true, request });
}

// PATCH /api/machinery/requests/:id { status: 'approved' | 'declined', reason }
// A decline needs the reason; the member is told it (email, text, notification).
export async function reviewRentalRequest(req, res) {
  const id = parseId(req.params.id, 'rental request ID');
  const status = req.body?.status;
  if (!['approved', 'declined'].includes(status)) throw badRequest('Invalid request status.');
  const reason = status === 'declined' ? cleanString(req.body?.reason, 1000) : '';
  if (status === 'declined' && reason.length < 3) throw badRequest('Give the reason the request is declined.');

  const request = await withTransaction(async (client) => {
    const row = (await client.query('SELECT r.*, m.name AS machinery_name FROM rental_requests r JOIN machinery m ON m.id = r.machinery_id WHERE r.id = $1 FOR UPDATE OF r', [id])).rows[0];
    if (!row) throw notFound('Rental request not found.');
    if (row.status !== 'pending') throw conflict('Rental request was already reviewed.');
    if (status === 'approved') {
      // Locking the machine row serialises concurrent approvals for it.
      const machine = (await client.query('SELECT status, type FROM machinery WHERE id = $1 FOR UPDATE', [row.machinery_id])).rows[0];
      if (machine.status === 'maintenance') throw conflict('This machine is under maintenance. Set it back to available before approving.');
      if (row.end_date < todayDateOnly()) throw badRequest('This request\'s rental period has already passed.');
      // Members first: a member waiting for some of the same days is answered before a non-member.
      if (row.client_category === 'non_member' && isHarvester(machine)) {
        const member = (await client.query(
          `SELECT member_name, start_date, end_date FROM rental_requests
           WHERE machinery_id = $1 AND status = 'pending' AND client_category = 'member' AND id <> $2
             AND start_date <= $4::date AND end_date >= $3::date
           ORDER BY submitted_at LIMIT 1`,
          [row.machinery_id, row.id, row.start_date, row.end_date]
        )).rows[0];
        if (member) {
          throw conflict(`Members come first for the harvester (Combined Harvester Policy): ${member.member_name} also asked for ${formatDateOnly(member.start_date)}${member.end_date > member.start_date ? ` to ${formatDateOnly(member.end_date)}` : ''}. Approve or decline that request first.`);
        }
      }
      await assertNoOverlap(client, row.machinery_id, row.start_date, row.end_date, row.id);
      await client.query(
        `INSERT INTO machinery_operations (rental_request_id, machinery_id, machinery_name, client_category, member_id, member_name, purpose, start_date, end_date, duration, rental_fee, status)
         VALUES ($1, $2, $3, $11, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $7::date <= ${SQL_TODAY} THEN 'ongoing' ELSE 'scheduled' END)`,
        [row.id, row.machinery_id, row.machinery_name, row.member_id, row.member_name, row.purpose, row.start_date, row.end_date, row.duration, row.rental_fee, row.client_category]
      );
    }
    await client.query('UPDATE rental_requests SET status = $1, reviewed_at = NOW(), reviewed_by = $2, review_notes = $4 WHERE id = $3', [status, currentUserId(req), id, reason || null]);
    await refreshRentalStatuses(client);
    await createAuditLog({ client, user: req.user, action: status === 'approved' ? 'RENTAL_APPROVED' : 'RENTAL_DECLINED', module: 'Machinery', entityType: 'rental_request', entityId: String(id), description: `Rental request ${status} for ${row.member_name}${row.member_id ? '' : ' (non-member)'}`, oldValues: { status: row.status }, newValues: { status, ...(reason ? { reason } : {}) }, ...getRequestMeta(req) });
    // A non-member has no account to notify.
    if (row.member_id) await notifyMember(client, row.member_id, {
      type: status === 'approved' ? 'rental_approved' : 'rental_declined',
      title: status === 'approved' ? 'Rental request approved' : 'Rental request declined',
      message: `Your request for ${row.machinery_name} (${row.start_date} to ${row.end_date}) was ${status}.${reason ? ` Reason: ${reason}` : ''}`,
      severity: status === 'approved' ? 'success' : 'error',
      link: '/rental-booking',
      entityType: 'rental_request',
      entityId: id,
      dedupeKey: `rental-${id}-${status}`,
    });
    return row;
  });

  const recipient = request.member_id
    ? (await query(`SELECT u.id AS user_id, COALESCE(u.email, m.email) AS email FROM members m LEFT JOIN users u ON u.member_id = m.id WHERE m.id = $1`, [request.member_id])).rows[0]
    : null;
  if (recipient?.email) {
    const email = rentalDecisionEmail({ machineryName: request.machinery_name, startDate: request.start_date, endDate: request.end_date, status, rentalFee: request.rental_fee, reason });
    void sendEmailSafely({ ...email, to: recipient.email, relatedUserId: recipient.user_id });
  }
  // The decision is also texted to the member's mobile number (a non-member has none on record).
  if (request.member_id) {
    const rental = { machineryName: request.machinery_name, startDate: request.start_date, endDate: request.end_date, rentalFee: request.rental_fee, reason };
    void textMember(request.member_id, status === 'approved' ? rentalApprovedSms(rental) : rentalDeclinedSms(rental));
  }
  return res.json({ success: true, message: `Rental request ${status}.` });
}

export async function updateOperationStatus(req, res) {
  const id = parseId(req.params.id, 'operation ID');
  if (req.body?.status !== 'completed') throw badRequest('Operations can only be marked completed manually.');
  const operation = await withTransaction(async (client) => {
    const before = (await client.query('SELECT * FROM machinery_operations WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!before) throw notFound('Operation not found.');
    if (before.status === 'completed') throw conflict('Operation is already completed.');
    await client.query(`UPDATE machinery_operations SET status = 'completed' WHERE id = $1`, [id]);
    await refreshRentalStatuses(client);
    await createAuditLog({ client, user: req.user, action: 'OPERATION_COMPLETED', module: 'Machinery', entityType: 'machinery_operation', entityId: String(id), description: `Marked ${before.machinery_name} operation completed`, oldValues: { status: before.status }, newValues: { status: 'completed' }, ...getRequestMeta(req) });
    return (await client.query(`${operationSelect} WHERE o.id = $1`, [id])).rows[0];
  });
  return res.json({ success: true, operation });
}

// PATCH /api/machinery/operations/:id/operator { operatorName }
// Who operated the machine for an approved booking, at any time (also after
// it is completed). A blank name removes it.
export async function setOperationOperator(req, res) {
  const id = parseId(req.params.id, 'operation ID');
  const value = req.body?.operatorName;
  if (value !== undefined && value !== null && typeof value !== 'string') throw badRequest('The operator must be a name.');
  const operatorName = optionalString(value, 200);
  const operation = await withTransaction(async (client) => {
    const before = (await client.query('SELECT id, machinery_name, member_name, operator_name FROM machinery_operations WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!before) throw notFound('Operation not found.');
    await client.query('UPDATE machinery_operations SET operator_name = $2 WHERE id = $1', [id, operatorName]);
    await createAuditLog({
      client, user: req.user, action: 'OPERATION_OPERATOR_SET', module: 'Machinery', entityType: 'machinery_operation', entityId: String(id),
      description: operatorName
        ? `Set ${operatorName} as operator of the ${before.machinery_name} booking of ${before.member_name}`
        : `Removed the operator of the ${before.machinery_name} booking of ${before.member_name}`,
      oldValues: { operator_name: before.operator_name }, newValues: { operator_name: operatorName }, ...getRequestMeta(req),
    });
    return (await client.query(`${operationSelect} WHERE o.id = $1`, [id])).rows[0];
  });
  return res.json({ success: true, operation });
}

// GET /api/machinery/operators?machineryId=M-001
// Names already entered as operators (bookings and services), offered as
// suggestions: those who ran the given machine first, then the most recent.
// Names that differ only in capitals count once, spelled as last entered.
export async function listOperators(req, res) {
  const machineryId = cleanString(req.query.machineryId, 20) || null;
  const rows = (await query(
    `SELECT (array_agg(name ORDER BY used_on DESC, name))[1] AS name,
            COALESCE(bool_or(machinery_id = $1::varchar), false) AS "onMachine",
            MAX(used_on) AS "lastUsed"
     FROM (
       SELECT btrim(operator_name) AS name, machinery_id, start_date AS used_on FROM machinery_operations WHERE operator_name IS NOT NULL
       UNION ALL
       SELECT btrim(operator_name), machinery_id, service_date FROM machinery_services WHERE operator_name IS NOT NULL
     ) used
     GROUP BY lower(name)
     ORDER BY "onMachine" DESC, "lastUsed" DESC, 1
     LIMIT 50`,
    [machineryId]
  )).rows;
  return res.json({ success: true, operators: rows.map((row) => ({ name: row.name, onMachine: row.onMachine, lastUsed: row.lastUsed })) });
}
