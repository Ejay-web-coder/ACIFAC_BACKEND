// Per-service machinery work for the PhilMech utilization report: jobs done
// for farmers (priced per hectare or per 100 bags from dated rates), their
// payments, operating expenses, beginning cash per cropping, and the report.
// Bookings (members reserve a machine for some days) stay in machineryController.js;
// the work done on them is recorded and paid here.
import { query, withTransaction } from '../config/db.js';
import { capitalChange, createAuditLog } from '../utils/audit.js';
import { formatDateOnly, isValidDateOnly, todayDateOnly } from '../utils/dates.js';
import { badRequest, cleanString, conflict, currentUserId, getRequestMeta, notFound, optionalString, paginationMeta, parseId, parsePagination } from '../utils/http.js';
import { centsToString, parseMoneyInput, toCents } from '../utils/money.js';
import {
  BAGS_RECEIVED_SQL, BAG_UNITS, CLIENT_CATEGORIES, CROPPING_PERIODS, CROPS, CROP_LABELS, SEASONS, SERVICE_UNITS, FeeInputError, computeServiceFee, findRateForDate, fromScaled, rateForClient,
  ratesForCrop, seasonForDate, toScaled,
} from '../services/machineryFees.js';
import { EXPENSE_CATEGORIES, buildPhilmechReport } from '../services/philmechReport.js';
import { notifyMember } from '../services/notificationService.js';
import { emailMember } from '../services/memberEmails.js';
import { machineryPaymentEmail } from '../services/emailTemplates.js';
import { displayName } from '../utils/people.js';

const PAYMENT_STATUSES = ['unpaid', 'partial', 'full'];

const serviceSelect = `
  SELECT s.id, s.machinery_id AS "machineryId", m.name AS "machineryName", s.service_type AS "serviceType",
         s.service_date AS "serviceDate", s.cropping_period AS "croppingPeriod", s.year,
         s.client_category AS "clientCategory", s.member_id AS "memberDatabaseId", mb.member_number AS "memberNumber",
         s.client_name AS "clientName", s.client_address AS "clientAddress", s.unit, s.season, s.crop,
         s.area_ha AS "areaHa", s.days, s.total_bags AS "totalBags", s.fee_bags AS "feeBags",
         s.bag_value AS "bagValue", s.kg_per_bag AS "kgPerBag", s.price_per_kg AS "pricePerKg",
         s.rate_id AS "rateId", s.rate_used AS "rateUsed", s.computed_fee_amount AS "computedFeeAmount",
         s.fee_amount AS "feeAmount", s.fee_override_reason AS "feeOverrideReason",
         s.amount_paid AS "amountPaid", s.balance, s.payment_status AS "paymentStatus",
         s.rental_request_id AS "rentalRequestId", s.operator_name AS "operatorName", s.notes, s.created_at AS "createdAt", s.updated_at AS "updatedAt",
         (SELECT MAX(p.payment_date) FROM machinery_service_payments p WHERE p.service_id = s.id) AS "lastPaymentDate"
  FROM machinery_services s
  JOIN machinery m ON m.id = s.machinery_id
  LEFT JOIN members mb ON mb.id = s.member_id`;

const paymentSelect = `
  SELECT p.id, p.service_id AS "serviceId", p.amount, p.payment_date AS "paymentDate", p.notes,
         ${displayName('u')} AS "recordedBy", u.position AS "recordedByPosition", p.created_at AS "createdAt"
  FROM machinery_service_payments p LEFT JOIN users u ON u.id = p.recorded_by`;

const pesos = (value) => `PHP ${Number(value).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Tells a member about a payment for machinery work done for them (in the
// app and on the phone; an email follows after the transaction). A
// non-member has no account to tell.
async function notifyMachineryPayment(client, service, { paymentId, amount, paymentDate, voided = false }) {
  if (!service.memberDatabaseId) return;
  const work = `${service.serviceType} by ${service.machineryName} on ${formatDateOnly(service.serviceDate)}`;
  await notifyMember(client, service.memberDatabaseId, voided
    ? {
      type: 'machinery_payment_voided', title: 'Machinery payment cancelled', severity: 'warning', link: '/transaction',
      message: `The ${pesos(amount)} payment of ${formatDateOnly(paymentDate)} for ${work} was cancelled by the office. Balance: ${pesos(service.balance)}.`,
      entityType: 'machinery_service_payment', entityId: paymentId, dedupeKey: `machinery-payment-${paymentId}-voided`,
    }
    : {
      type: 'machinery_payment', title: 'Machinery payment recorded', severity: 'success', link: '/transaction',
      message: `A payment of ${pesos(amount)} for ${work} was recorded on ${formatDateOnly(paymentDate)}. ${Number(service.balance) > 0 ? `Balance: ${pesos(service.balance)}.` : 'The fee is fully paid.'}`,
      entityType: 'machinery_service_payment', entityId: paymentId, dedupeKey: `machinery-payment-${paymentId}`,
    });
}

const emailMachineryPayment = (service, payment) => {
  if (!service.memberDatabaseId) return;
  void emailMember(service.memberDatabaseId, (recipient) => machineryPaymentEmail({
    memberName: recipient.full_name, amount: payment.amount, paymentDate: payment.paymentDate, serviceType: service.serviceType,
    machineryName: service.machineryName, serviceDate: service.serviceDate, balance: service.balance, voided: payment.voided,
  }));
};

const expenseSelect = `
  SELECT e.id, e.machinery_id AS "machineryId", m.name AS "machineryName", e.expense_date AS "expenseDate",
         e.cropping_period AS "croppingPeriod", e.year, e.category, e.amount, e.description,
         e.created_at AS "createdAt", e.updated_at AS "updatedAt"
  FROM machinery_expenses e JOIN machinery m ON m.id = e.machinery_id`;

const rateSelect = `
  SELECT id, machinery_id AS "machineryId", service_type AS "serviceType", unit, season, crop, member_rate AS "memberRate",
         non_member_rate AS "nonMemberRate", effective_from AS "effectiveFrom", effective_to AS "effectiveTo",
         (SELECT COUNT(*)::int FROM machinery_services s WHERE s.rate_id = machinery_service_rates.id) AS "servicesUsingRate"
  FROM machinery_service_rates`;

// ----- Input helpers -------------------------------------------------------------

function readPeriod(value, { required = true } = {}) {
  if (!required && (value === undefined || value === null || value === '')) return null;
  if (!CROPPING_PERIODS.includes(value)) throw badRequest('Cropping period must be 1st, 2nd or 3rd.');
  return value;
}

function readYear(value, { required = true } = {}) {
  if (!required && (value === undefined || value === null || value === '')) return null;
  const year = Number(value);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw badRequest('A valid year is required.');
  return year;
}

function readDate(value, label, { notFuture = true } = {}) {
  const text = cleanString(value, 10);
  if (!isValidDateOnly(text)) throw badRequest(`A valid ${label} is required.`);
  if (notFuture && text > todayDateOnly()) throw badRequest(`The ${label} cannot be in the future.`);
  return text;
}

function readMoney(value, label, { allowZero = true, required = true } = {}) {
  if (!required && (value === undefined || value === null || value === '')) return null;
  const cents = parseMoneyInput(value, { allowZero });
  if (cents === null) throw badRequest(`${label} must be an amount${allowZero ? ' of zero or more' : ' above zero'} with at most 2 decimals.`);
  return cents;
}

// Optional non-negative decimal kept as text for a NUMERIC column.
function readDecimal(value, label, scale) {
  if (value === undefined || value === null || value === '') return null;
  try {
    toScaled(value, scale, label);
  } catch (error) {
    throw badRequest(error.message);
  }
  return String(value).trim();
}

const feeError = (error) => (error instanceof FeeInputError ? badRequest(error.message) : error);
const SEASON_LABELS = { dry: 'dry season', wet: 'wet season' };
const isBagUnit = (unit) => BAG_UNITS.includes(unit);

// Optional: dry or wet; empty means the season of the service date.
function readSeason(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!SEASONS.includes(value)) throw badRequest('Season must be the dry season or the wet season.');
  return value;
}

// Optional: rice or corn, the crop of a harvest; empty means rice on a harvest.
function readCrop(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!CROPS.includes(value)) throw badRequest('Crop must be rice or corn.');
  return value;
}

// A quote only needs what the fee depends on: machine, service, date,
// member or non-member, and the quantities.
function readServiceInput(body, { quote = false } = {}) {
  const machineryId = cleanString(body.machineryId, 20);
  if (!machineryId) throw badRequest('Choose the machine.');
  const serviceType = cleanString(body.serviceType, 60);
  if (!serviceType) throw badRequest('Choose the service type.');
  const clientCategory = body.clientCategory;
  if (!CLIENT_CATEGORIES.includes(clientCategory)) throw badRequest('Choose member or non-member.');
  const serviceDate = readDate(body.serviceDate, 'service date');
  const input = {
    machineryId,
    serviceType,
    serviceDate,
    season: readSeason(body.season),
    crop: readCrop(body.crop),
    croppingPeriod: quote ? null : readPeriod(body.croppingPeriod),
    year: quote ? null : readYear(body.year),
    clientCategory,
    memberId: clientCategory === 'member' && !quote ? parseId(body.memberDatabaseId, 'member') : null,
    clientName: cleanString(body.clientName, 200),
    clientAddress: cleanString(body.clientAddress, 300),
    areaHa: readDecimal(body.areaHa, 'Area (ha)', 4),
    days: body.days === undefined || body.days === null || body.days === '' ? null : Number(body.days),
    totalBags: readDecimal(body.totalBags, 'Total bags', 2),
    // A harvest's hunos, in bags, typed in by the office.
    feeBags: readDecimal(body.feeBags, 'Hunos', 2),
    feeAmount: readMoney(body.feeAmount, 'Fee', { required: false }),
    feeOverrideReason: cleanString(body.feeOverrideReason, 500),
    rentalRequestId: body.rentalRequestId === undefined || body.rentalRequestId === null || body.rentalRequestId === '' ? null : parseId(body.rentalRequestId, 'rental request'),
    // Who operated the machine; blank means not entered.
    operatorName: optionalString(body.operatorName, 200),
    notes: cleanString(body.notes, 1000),
  };
  if (quote) return input;
  if (clientCategory === 'non_member' && !input.clientName) throw badRequest('Enter the non-member\'s name.');
  // A cropping can run into the next calendar year, so one year either side is allowed.
  if (Math.abs(Number(serviceDate.slice(0, 4)) - input.year) > 1) throw badRequest('The year does not match the service date.');
  return input;
}

// Finds the machine and the rate valid on the service date, then computes the fee.
async function priceService(db, input) {
  const machine = (await db.query('SELECT id, name, pricing_mode FROM machinery WHERE id = $1', [input.machineryId])).rows[0];
  if (!machine) throw notFound('Machinery not found.');
  const allRates = (await db.query(`${rateSelect} WHERE machinery_id = $1 AND lower(service_type) = lower($2)`, [machine.id, input.serviceType])).rows;
  if (!allRates.length) throw badRequest(`${machine.name} has no ${input.serviceType} rate. Add it in the machine's rates first.`);
  // Harvesting: the rates of the crop harvested (rice unless corn is chosen).
  const { crop, rates } = ratesForCrop(allRates, input.crop);
  if (!rates.length) throw badRequest(`${machine.name} has no ${allRates[0].serviceType} rate for ${CROP_LABELS[crop]}. Add a ${CROP_LABELS[crop]} rate in the machine's rates first.`);
  const season = input.season || seasonForDate(input.serviceDate);
  const rate = findRateForDate(rates, input.serviceType, input.serviceDate, season);
  if (!rate) {
    const seasonal = rates.some((row) => row.season);
    throw badRequest(`No ${rates[0].serviceType}${crop ? ` (${CROP_LABELS[crop]})` : ''} rate${seasonal ? ` for the ${SEASON_LABELS[season]}` : ''} for ${machine.name} covers ${formatDateOnly(input.serviceDate)}. Add a rate for that date first.`);
  }
  try {
    const fee = computeServiceFee({ unit: rate.unit, rate: rateForClient(rate, input.clientCategory), ...input });
    return { machine, rate, fee, crop: isBagUnit(rate.unit) ? crop || 'rice' : null };
  } catch (error) {
    throw feeError(error);
  }
}

// Applies an optional fee change: the computed fee is kept for the report.
// A harvest is paid in hunos (bags), so it has no peso fee to change.
function settleFee(input, fee, unit) {
  if (isBagUnit(unit)) return { feeAmount: fee.feeAmount, computedFeeAmount: null, feeOverrideReason: null };
  const computedCents = toCents(fee.feeAmount);
  if (input.feeAmount === null || input.feeAmount === computedCents) {
    return { feeAmount: fee.feeAmount, computedFeeAmount: null, feeOverrideReason: null };
  }
  if (!input.feeOverrideReason) throw badRequest('Give a reason for changing the fee from the rate.');
  return { feeAmount: centsToString(input.feeAmount), computedFeeAmount: fee.feeAmount, feeOverrideReason: input.feeOverrideReason };
}

async function resolveClient(db, input) {
  if (input.clientCategory === 'non_member') return { memberId: null, clientName: input.clientName, clientAddress: input.clientAddress };
  const member = (await db.query(
    `SELECT id, TRIM(CONCAT_WS(' ', first_name, middle_name, last_name, suffix)) AS full_name, address FROM members WHERE id = $1 AND status <> 'archived'`,
    [input.memberId]
  )).rows[0];
  if (!member) throw badRequest('Member record not found.');
  return { memberId: member.id, clientName: member.full_name, clientAddress: input.clientAddress || member.address || '' };
}

async function assertRentalRequest(db, rentalRequestId, machineryId) {
  if (!rentalRequestId) return;
  const row = (await db.query(
    `SELECT r.id FROM rental_requests r JOIN machinery m ON m.id = r.machinery_id
     WHERE r.id = $1 AND (m.id = $2 OR m.parent_machinery_id = $2)`,
    [rentalRequestId, machineryId]
  )).rows[0];
  if (!row) throw badRequest('That rental request is not for this machine.');
}

const auditService = (row) => ({
  machinery_id: row.machineryId, service_type: row.serviceType, service_date: row.serviceDate, season: row.season ?? null, crop: row.crop ?? null, cropping_period: row.croppingPeriod, year: row.year,
  client_category: row.clientCategory, client_name: row.clientName, area_ha: row.areaHa, total_bags: row.totalBags, fee_bags: row.feeBags,
  rate_used: row.rateUsed, fee_amount: row.feeAmount, computed_fee_amount: row.computedFeeAmount, fee_override_reason: row.feeOverrideReason,
  amount_paid: row.amountPaid, balance: row.balance, payment_status: row.paymentStatus, operator_name: row.operatorName ?? null,
});

// ----- Services ----------------------------------------------------------------------

export async function quoteService(req, res) {
  const input = readServiceInput(req.body || {}, { quote: true });
  const { rate, fee } = await priceService({ query }, input);
  return res.json({
    success: true,
    quote: { ...fee, unit: rate.unit, season: rate.season ?? null, rate: { id: rate.id, serviceType: rate.serviceType, season: rate.season ?? null, memberRate: rate.memberRate, nonMemberRate: rate.nonMemberRate, effectiveFrom: rate.effectiveFrom, effectiveTo: rate.effectiveTo } },
  });
}

export async function listServices(req, res) {
  const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 25, maxLimit: 200 });
  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  if (req.query.machineryId) add('s.machinery_id = ?', cleanString(req.query.machineryId, 20));
  if (req.query.croppingPeriod) add('s.cropping_period = ?', readPeriod(req.query.croppingPeriod));
  if (req.query.year) add('s.year = ?', readYear(req.query.year));
  if (req.query.paymentStatus) {
    if (!PAYMENT_STATUSES.includes(req.query.paymentStatus)) throw badRequest('Payment status must be unpaid, partial or full.');
    add('s.payment_status = ?', req.query.paymentStatus);
  }
  if (req.query.search) add(`(s.client_name ILIKE '%' || ? || '%')`, cleanString(req.query.search, 100));
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [rows, totals] = await Promise.all([
    query(`${serviceSelect} ${filter} ORDER BY s.service_date DESC, s.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]),
    query(`SELECT COUNT(*)::int AS count, COALESCE(SUM(s.area_ha), 0) AS "areaHa", COALESCE(SUM(s.fee_amount), 0) AS "feeAmount",
                  COALESCE(SUM(s.amount_paid), 0) AS "amountPaid", COALESCE(SUM(s.balance), 0) AS balance
           FROM machinery_services s ${filter}`, params),
  ]);
  return res.json({ success: true, services: rows.rows, totals: totals.rows[0], pagination: paginationMeta(page, limit, totals.rows[0].count) });
}

export async function getService(req, res) {
  const id = parseId(req.params.id, 'service ID');
  const service = (await query(`${serviceSelect} WHERE s.id = $1`, [id])).rows[0];
  if (!service) throw notFound('Service not found.');
  const payments = (await query(`${paymentSelect} WHERE p.service_id = $1 ORDER BY p.payment_date, p.id`, [id])).rows;
  return res.json({ success: true, service, payments });
}

export async function createService(req, res) {
  const input = readServiceInput(req.body || {});
  const amountPaid = readMoney(req.body?.amountPaid ?? 0, 'Amount paid');
  const paymentDate = amountPaid > 0 ? readDate(req.body?.paymentDate || input.serviceDate, 'payment date') : null;
  const service = await withTransaction(async (client) => {
    const { machine, rate, fee, crop } = await priceService(client, input);
    const settled = settleFee(input, fee, rate.unit);
    if (isBagUnit(rate.unit) && amountPaid > 0) throw badRequest('A harvest is paid in hunos (bags), not in pesos: leave the amount paid empty.');
    if (amountPaid > toCents(settled.feeAmount)) throw badRequest('The amount paid is more than the fee.');
    const who = await resolveClient(client, input);
    await assertRentalRequest(client, input.rentalRequestId, machine.id);
    const inserted = await client.query(
      `INSERT INTO machinery_services (
         machinery_id, service_type, service_date, cropping_period, year, client_category, member_id, client_name, client_address,
         unit, area_ha, days, total_bags, fee_bags, rate_id, rate_used,
         computed_fee_amount, fee_amount, fee_override_reason, rental_request_id, recorded_by, notes, season, operator_name, crop)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::numeric, 0), $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
       RETURNING id`,
      [machine.id, rate.serviceType, input.serviceDate, input.croppingPeriod, input.year, input.clientCategory, who.memberId, who.clientName, who.clientAddress,
        rate.unit, input.areaHa, rate.unit === 'per_day' ? input.days : null, isBagUnit(rate.unit) ? input.totalBags : null, fee.feeBags, rate.id, fee.rateUsed,
        settled.computedFeeAmount, settled.feeAmount, settled.feeOverrideReason, input.rentalRequestId, currentUserId(req), input.notes, rate.season ?? null, input.operatorName, crop]
    );
    const id = inserted.rows[0].id;
    let paymentId = null;
    if (amountPaid > 0) {
      paymentId = (await client.query('INSERT INTO machinery_service_payments (service_id, amount, payment_date, notes, recorded_by) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [id, centsToString(amountPaid), paymentDate, 'Paid when the service was recorded', currentUserId(req)])).rows[0].id;
    }
    const row = (await client.query(`${serviceSelect} WHERE s.id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_SERVICE_RECORDED', module: 'Machinery', entityType: 'machinery_service', entityId: String(id), description: `Recorded ${row.serviceType}${row.crop ? ` (${row.crop})` : ''} for ${row.clientName} on ${machine.name}`, newValues: auditService(row), ...getRequestMeta(req) });
    if (paymentId) await notifyMachineryPayment(client, row, { paymentId, amount: centsToString(amountPaid), paymentDate });
    return row;
  });
  if (amountPaid > 0) emailMachineryPayment(service, { amount: centsToString(amountPaid), paymentDate });
  return res.status(201).json({ success: true, service });
}

export async function updateService(req, res) {
  const id = parseId(req.params.id, 'service ID');
  const input = readServiceInput(req.body || {});
  const service = await withTransaction(async (client) => {
    const before = (await client.query(`${serviceSelect} WHERE s.id = $1 FOR UPDATE OF s`, [id])).rows[0];
    if (!before) throw notFound('Service not found.');
    const { machine, rate, fee, crop } = await priceService(client, input);
    const settled = settleFee(input, fee, rate.unit);
    if (toCents(settled.feeAmount) < toCents(before.amountPaid)) {
      const collected = `₱${Number(before.amountPaid).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`;
      throw conflict(isBagUnit(rate.unit)
        ? `${collected} was collected for this harvest when harvests were charged in pesos. A harvest is now paid in hunos (bags), so void those payments first (Payments), then save.`
        : `${collected} was already collected, so the fee cannot be lower than that. Void a payment first.`);
    }
    const who = await resolveClient(client, input);
    await assertRentalRequest(client, input.rentalRequestId, machine.id);
    // The value of a bag is no longer kept: a harvest saved again loses its old one.
    await client.query(
      `UPDATE machinery_services SET machinery_id = $2, service_type = $3, service_date = $4, cropping_period = $5, year = $6, client_category = $7,
         member_id = $8, client_name = $9, client_address = $10, unit = $11, area_ha = COALESCE($12::numeric, 0), days = $13, total_bags = $14, fee_bags = $15,
         bag_value = NULL, kg_per_bag = NULL, price_per_kg = NULL, rate_id = $16, rate_used = $17, computed_fee_amount = $18, fee_amount = $19,
         fee_override_reason = $20, rental_request_id = $21, notes = $22, season = $23, operator_name = $24, crop = $25, updated_at = NOW()
       WHERE id = $1`,
      [id, machine.id, rate.serviceType, input.serviceDate, input.croppingPeriod, input.year, input.clientCategory, who.memberId, who.clientName, who.clientAddress,
        rate.unit, input.areaHa, rate.unit === 'per_day' ? input.days : null, isBagUnit(rate.unit) ? input.totalBags : null, fee.feeBags, rate.id, fee.rateUsed,
        settled.computedFeeAmount, settled.feeAmount, settled.feeOverrideReason, input.rentalRequestId, input.notes, rate.season ?? null, input.operatorName, crop]
    );
    const row = (await client.query(`${serviceSelect} WHERE s.id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_SERVICE_UPDATED', module: 'Machinery', entityType: 'machinery_service', entityId: String(id), description: `Updated ${row.serviceType} service for ${row.clientName}`, oldValues: auditService(before), newValues: auditService(row), ...getRequestMeta(req) });
    return row;
  });
  return res.json({ success: true, service });
}

export async function deleteService(req, res) {
  const id = parseId(req.params.id, 'service ID');
  await withTransaction(async (client) => {
    const before = (await client.query(`${serviceSelect} WHERE s.id = $1 FOR UPDATE OF s`, [id])).rows[0];
    if (!before) throw notFound('Service not found.');
    // A service with payments can be deleted too: its payments go with it (ON DELETE
    // CASCADE), so the collections leave the capital; the audit entry keeps them.
    const payments = (await client.query('SELECT id, amount, payment_date, notes FROM machinery_service_payments WHERE service_id = $1 ORDER BY payment_date, id', [id])).rows;
    const paidCents = payments.reduce((sum, payment) => sum + toCents(payment.amount), 0);
    await client.query('DELETE FROM machinery_services WHERE id = $1', [id]);
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_SERVICE_DELETED', module: 'Machinery', entityType: 'machinery_service', entityId: String(id),
      description: `Deleted ${before.serviceType} service for ${before.clientName}${payments.length ? ` with its ${payments.length} payment(s)` : ''}`, oldValues: auditService(before),
      ...(payments.length ? { newValues: { capital_change: capitalChange(-paidCents), payments_removed: payments }, details: paymentAuditClient(before) } : {}), ...getRequestMeta(req) });
  });
  return res.json({ success: true, message: 'Service deleted.' });
}

// ----- Payments --------------------------------------------------------------------------

export async function receivePayment(req, res) {
  const id = parseId(req.params.id, 'service ID');
  const amount = readMoney(req.body?.amount, 'Payment', { allowZero: false });
  const paymentDate = readDate(req.body?.paymentDate, 'payment date');
  const notes = cleanString(req.body?.notes, 500);
  const result = await withTransaction(async (client) => {
    const before = (await client.query(`${serviceSelect} WHERE s.id = $1 FOR UPDATE OF s`, [id])).rows[0];
    if (!before) throw notFound('Service not found.');
    if (amount > toCents(before.balance)) throw badRequest(`The payment is more than the balance of ₱${Number(before.balance).toLocaleString('en-PH', { minimumFractionDigits: 2 })}.`);
    const payment = (await client.query(
      'INSERT INTO machinery_service_payments (service_id, amount, payment_date, notes, recorded_by) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [id, centsToString(amount), paymentDate, notes, currentUserId(req)]
    )).rows[0];
    const service = (await client.query(`${serviceSelect} WHERE s.id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_SERVICE_PAYMENT_RECEIVED', module: 'Machinery', entityType: 'machinery_service_payment', entityId: String(payment.id), description: `Received payment from ${service.clientName} for ${service.serviceType}`, oldValues: { amount_paid: before.amountPaid, balance: before.balance, payment_status: before.paymentStatus }, newValues: { amount: centsToString(amount), capital_change: capitalChange(amount), payment_date: paymentDate, amount_paid: service.amountPaid, balance: service.balance, payment_status: service.paymentStatus }, details: paymentAuditClient(service), ...getRequestMeta(req) });
    await notifyMachineryPayment(client, service, { paymentId: payment.id, amount: centsToString(amount), paymentDate });
    return service;
  });
  emailMachineryPayment(result, { amount: centsToString(amount), paymentDate });
  const payments = (await query(`${paymentSelect} WHERE p.service_id = $1 ORDER BY p.payment_date, p.id`, [id])).rows;
  return res.status(201).json({ success: true, service: result, payments });
}

// Who a payment was from, kept with its audit entry: a voided payment is
// deleted, so the audit log could not find the client through it any more.
const paymentAuditClient = (service) => ({ service_id: service.id, client_name: service.clientName, member_id: service.memberDatabaseId ?? null });

export async function voidPayment(req, res) {
  const id = parseId(req.params.id, 'service ID');
  const paymentId = parseId(req.params.paymentId, 'payment ID');
  const result = await withTransaction(async (client) => {
    await client.query('SELECT id FROM machinery_services WHERE id = $1 FOR UPDATE', [id]);
    const payment = (await client.query('SELECT * FROM machinery_service_payments WHERE id = $1 AND service_id = $2', [paymentId, id])).rows[0];
    if (!payment) throw notFound('Payment not found.');
    await client.query('DELETE FROM machinery_service_payments WHERE id = $1', [paymentId]);
    const service = (await client.query(`${serviceSelect} WHERE s.id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_SERVICE_PAYMENT_VOIDED', module: 'Machinery', entityType: 'machinery_service_payment', entityId: String(paymentId), description: `Voided a payment from ${service.clientName} for ${service.serviceType}`, oldValues: { amount: payment.amount, payment_date: payment.payment_date, notes: payment.notes }, newValues: { capital_change: capitalChange(-toCents(payment.amount)), amount_paid: service.amountPaid, balance: service.balance, payment_status: service.paymentStatus }, details: paymentAuditClient(service), ...getRequestMeta(req) });
    await notifyMachineryPayment(client, service, { paymentId, amount: payment.amount, paymentDate: payment.payment_date, voided: true });
    return { ...service, voidedPayment: payment };
  }).then(({ voidedPayment, ...service }) => {
    emailMachineryPayment(service, { amount: voidedPayment.amount, paymentDate: voidedPayment.payment_date, voided: true });
    return service;
  });
  const payments = (await query(`${paymentSelect} WHERE p.service_id = $1 ORDER BY p.payment_date, p.id`, [id])).rows;
  return res.json({ success: true, service: result, payments });
}

// ----- Expenses ----------------------------------------------------------------------------

function readExpenseInput(body) {
  const machineryId = cleanString(body.machineryId, 20);
  if (!machineryId) throw badRequest('Choose the machine.');
  if (!EXPENSE_CATEGORIES.includes(body.category)) throw badRequest('Category must be fuel, labor, repair & maintenance or other.');
  return {
    machineryId,
    expenseDate: readDate(body.expenseDate, 'expense date'),
    croppingPeriod: readPeriod(body.croppingPeriod),
    year: readYear(body.year),
    category: body.category,
    amount: centsToString(readMoney(body.amount, 'Amount', { allowZero: false })),
    description: cleanString(body.description, 1000),
  };
}

export async function listExpenses(req, res) {
  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  if (req.query.machineryId) add('e.machinery_id = ?', cleanString(req.query.machineryId, 20));
  if (req.query.croppingPeriod) add('e.cropping_period = ?', readPeriod(req.query.croppingPeriod));
  if (req.query.year) add('e.year = ?', readYear(req.query.year));
  if (req.query.category) {
    if (!EXPENSE_CATEGORIES.includes(req.query.category)) throw badRequest('Unknown expense category.');
    add('e.category = ?', req.query.category);
  }
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [rows, totals] = await Promise.all([
    query(`${expenseSelect} ${filter} ORDER BY e.expense_date DESC, e.id DESC LIMIT 1000`, params),
    query(`SELECT e.category, COALESCE(SUM(e.amount), 0) AS amount FROM machinery_expenses e ${filter} GROUP BY e.category`, params),
  ]);
  const byCategory = Object.fromEntries(EXPENSE_CATEGORIES.map((category) => [category, totals.rows.find((row) => row.category === category)?.amount ?? '0.00']));
  const total = centsToString(Object.values(byCategory).reduce((sum, value) => sum + toCents(value), 0));
  return res.json({ success: true, expenses: rows.rows, totals: { ...byCategory, total } });
}

async function assertMachine(db, machineryId) {
  const machine = (await db.query('SELECT id, name FROM machinery WHERE id = $1', [machineryId])).rows[0];
  if (!machine) throw notFound('Machinery not found.');
  return machine;
}

const auditExpense = (row) => ({ machinery_id: row.machineryId, expense_date: row.expenseDate, cropping_period: row.croppingPeriod, year: row.year, category: row.category, amount: row.amount, description: row.description });

export async function createExpense(req, res) {
  const input = readExpenseInput(req.body || {});
  const expense = await withTransaction(async (client) => {
    const machine = await assertMachine(client, input.machineryId);
    const id = (await client.query(
      `INSERT INTO machinery_expenses (machinery_id, expense_date, cropping_period, year, category, amount, description, recorded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [machine.id, input.expenseDate, input.croppingPeriod, input.year, input.category, input.amount, input.description, currentUserId(req)]
    )).rows[0].id;
    const row = (await client.query(`${expenseSelect} WHERE e.id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_EXPENSE_RECORDED', module: 'Machinery', entityType: 'machinery_expense', entityId: String(id), description: `Recorded ${input.category.replace('_', ' & ')} expense for ${machine.name}`, newValues: { ...auditExpense(row), capital_change: capitalChange(-toCents(row.amount)) }, ...getRequestMeta(req) });
    return row;
  });
  return res.status(201).json({ success: true, expense });
}

export async function updateExpense(req, res) {
  const id = parseId(req.params.id, 'expense ID');
  const input = readExpenseInput(req.body || {});
  const expense = await withTransaction(async (client) => {
    const before = (await client.query(`${expenseSelect} WHERE e.id = $1 FOR UPDATE OF e`, [id])).rows[0];
    if (!before) throw notFound('Expense not found.');
    const machine = await assertMachine(client, input.machineryId);
    await client.query(
      `UPDATE machinery_expenses SET machinery_id = $2, expense_date = $3, cropping_period = $4, year = $5, category = $6, amount = $7, description = $8, updated_at = NOW() WHERE id = $1`,
      [id, machine.id, input.expenseDate, input.croppingPeriod, input.year, input.category, input.amount, input.description]
    );
    const row = (await client.query(`${expenseSelect} WHERE e.id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_EXPENSE_UPDATED', module: 'Machinery', entityType: 'machinery_expense', entityId: String(id), description: `Updated expense for ${machine.name}`, oldValues: auditExpense(before), newValues: { ...auditExpense(row), capital_change: capitalChange(toCents(before.amount) - toCents(row.amount)) }, ...getRequestMeta(req) });
    return row;
  });
  return res.json({ success: true, expense });
}

export async function deleteExpense(req, res) {
  const id = parseId(req.params.id, 'expense ID');
  await withTransaction(async (client) => {
    const before = (await client.query(`${expenseSelect} WHERE e.id = $1 FOR UPDATE OF e`, [id])).rows[0];
    if (!before) throw notFound('Expense not found.');
    await client.query('DELETE FROM machinery_expenses WHERE id = $1', [id]);
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_EXPENSE_DELETED', module: 'Machinery', entityType: 'machinery_expense', entityId: String(id), description: `Deleted ${before.category.replace('_', ' & ')} expense for ${before.machineryName}`, oldValues: auditExpense(before), newValues: { capital_change: capitalChange(toCents(before.amount)) }, ...getRequestMeta(req) });
  });
  return res.json({ success: true, message: 'Expense deleted.' });
}

// ----- Bags of palay and corn from harvesting, and their sales ----------------------------
// Harvesting is paid in bags of the crop harvested (palay or corn), the hunos
// the office enters on the service; the cooperative has them from the day of
// the harvest. Each crop is its own stock: corn is never sold as palay. A harvest
// recorded before that, with a value of one bag (bag_value), counts what was
// paid of its peso fee divided by that value, and its balance is the bags
// still to collect. The cooperative sells the bags later at the price of the
// day: the office types the kilograms and the price the buyer paid.

const BAG_STOCK_LOCK = 'acifac-machinery-bag-stock';
const MAX_BAGS = 100000;
const MAX_KILOGRAMS = 10000000;
const MAX_SALE_AMOUNT = 100000000;

const bagSaleSelect = `
  SELECT b.id, b.sale_date AS "saleDate", b.crop, b.bags, b.kilograms, b.price_per_bag AS "pricePerBag", b.amount, b.buyer, b.notes,
         u.username AS "recordedBy", b.created_at AS "createdAt", b.updated_at AS "updatedAt"
  FROM machinery_bag_sales b LEFT JOIN users u ON u.id = b.recorded_by`;

// The bags of one crop, all time, in bags with 2 decimals (BigInt hundredths).
// excludeSaleId leaves out the sale being edited.
async function bagStock(db, crop, excludeSaleId = null) {
  const row = (await db.query(
    `SELECT
       (${BAGS_RECEIVED_SQL}) AS received,
       (SELECT COALESCE(SUM(ROUND(s.balance / s.bag_value, 2)), 0) FROM machinery_services s
         WHERE s.unit IN ('per_100_bags', 'bags_per_ha') AND s.bag_value > 0 AND s.crop = $1) AS "toCollect",
       (SELECT COALESCE(SUM(b.bags), 0) FROM machinery_bag_sales b WHERE b.crop = $1 AND ($2::int IS NULL OR b.id <> $2)) AS sold`,
    [crop, excludeSaleId]
  )).rows[0];
  const received = toScaled(row.received, 2, 'Bags received');
  const sold = toScaled(row.sold, 2, 'Bags sold');
  return { received, toCollect: toScaled(row.toCollect, 2, 'Bags to collect'), sold, onHand: received - sold };
}

const bagStockText = (stock) => Object.fromEntries(Object.entries(stock).map(([key, value]) => [key, fromScaled(value, 2)]));
const bagsText = (scaled) => `${Number(fromScaled(scaled, 2)).toLocaleString('en-PH', { maximumFractionDigits: 2 })} bag${scaled === 100n ? '' : 's'}`;
// What the bags hold: palay (rice) or corn.
const cropGoods = (crop) => (crop === 'corn' ? 'corn' : 'palay');

function readBagSaleInput(body) {
  const bagsInput = typeof body.bags === 'number' ? String(body.bags) : String(body.bags ?? '').trim();
  if (!bagsInput) throw badRequest('Enter the number of bags sold.');
  let bags;
  try {
    bags = toScaled(bagsInput, 2, 'Bags sold');
  } catch (error) {
    throw badRequest(error.message);
  }
  if (bags === 0n) throw badRequest('Bags sold must be more than zero.');
  if (bags > BigInt(MAX_BAGS) * 100n) throw badRequest(`Bags sold cannot be more than ${MAX_BAGS.toLocaleString('en-PH')}.`);
  const kilosInput = typeof body.kilograms === 'number' ? String(body.kilograms) : String(body.kilograms ?? '').trim();
  if (!kilosInput) throw badRequest('Enter how many kilograms were sold.');
  let kilograms;
  try {
    kilograms = toScaled(kilosInput, 2, 'Kilograms');
  } catch (error) {
    throw badRequest(error.message);
  }
  if (kilograms === 0n) throw badRequest('Kilograms must be more than zero.');
  if (kilograms > BigInt(MAX_KILOGRAMS) * 100n) throw badRequest(`Kilograms cannot be more than ${MAX_KILOGRAMS.toLocaleString('en-PH')}.`);
  const amountCents = parseMoneyInput(body.amount, { max: MAX_SALE_AMOUNT });
  if (amountCents === null) throw badRequest(`Price must be an amount above zero, up to ₱${MAX_SALE_AMOUNT.toLocaleString('en-PH')}, with at most 2 decimals.`);
  return {
    saleDate: readDate(body.saleDate, 'sale date'),
    // Sales recorded before corn was harvested are palay.
    crop: readCrop(body.crop) || 'rice',
    bags,
    kilograms: fromScaled(kilograms, 2),
    amount: centsToString(amountCents),
    buyer: cleanString(body.buyer, 200),
    notes: cleanString(body.notes, 1000),
  };
}

// A sale may not sell more bags than the cooperative holds. The lock keeps two
// sales recorded at the same moment from both taking the last bags.
async function assertBagsOnHand(db, crop, bags, excludeSaleId = null) {
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [BAG_STOCK_LOCK]);
  const stock = await bagStock(db, crop, excludeSaleId);
  if (bags > stock.onHand) {
    throw conflict(stock.onHand > 0n
      ? `The cooperative has only ${bagsText(stock.onHand)} of ${cropGoods(crop)} on hand, so ${bagsText(bags)} cannot be sold.`
      : `The cooperative has no bags of ${cropGoods(crop)} on hand. Bags come from the hunos of the ${CROP_LABELS[crop]} harvests recorded under Services.`);
  }
}

const auditBagSale = (row) => ({ sale_date: row.saleDate, crop: row.crop, bags: row.bags, kilograms: row.kilograms, price_per_bag: row.pricePerBag, amount: row.amount, buyer: row.buyer, notes: row.notes });

export async function listBagSales(req, res) {
  const where = [];
  const params = [];
  if (req.query.year) {
    params.push(readYear(req.query.year));
    where.push(`b.sale_date BETWEEN make_date($${params.length}::int, 1, 1) AND make_date($${params.length}::int, 12, 31)`);
  }
  if (req.query.search) {
    params.push(cleanString(req.query.search, 100));
    where.push(`b.buyer ILIKE '%' || $${params.length} || '%'`);
  }
  if (req.query.crop) {
    params.push(readCrop(req.query.crop));
    where.push(`b.crop = $${params.length}`);
  }
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [rows, totals, ...stocks] = await Promise.all([
    query(`${bagSaleSelect} ${filter} ORDER BY b.sale_date DESC, b.id DESC LIMIT 1000`, params),
    query(`SELECT COUNT(*)::int AS count, COALESCE(SUM(b.bags), 0) AS bags, COALESCE(SUM(b.kilograms), 0) AS kilograms, COALESCE(SUM(b.amount), 0) AS amount FROM machinery_bag_sales b ${filter}`, params),
    ...CROPS.map((crop) => bagStock({ query }, crop)),
  ]);
  const { count, bags, kilograms, amount } = totals.rows[0];
  return res.json({
    success: true,
    sales: rows.rows,
    totals: { count, bags: fromScaled(toScaled(bags, 2, 'Bags'), 2), kilograms: fromScaled(toScaled(kilograms, 2, 'Kilograms'), 2), amount: centsToString(toCents(amount)) },
    // Each crop's bags: { rice: { received, toCollect, sold, onHand }, corn: { ... } }.
    stock: Object.fromEntries(CROPS.map((crop, index) => [crop, bagStockText(stocks[index])])),
  });
}

export async function createBagSale(req, res) {
  const input = readBagSaleInput(req.body || {});
  const sale = await withTransaction(async (client) => {
    await assertBagsOnHand(client, input.crop, input.bags);
    const id = (await client.query(
      `INSERT INTO machinery_bag_sales (sale_date, bags, kilograms, amount, buyer, notes, recorded_by, crop)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [input.saleDate, fromScaled(input.bags, 2), input.kilograms, input.amount, input.buyer, input.notes, currentUserId(req), input.crop]
    )).rows[0].id;
    const row = (await client.query(`${bagSaleSelect} WHERE b.id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_BAG_SALE_RECORDED', module: 'Machinery', entityType: 'machinery_bag_sale', entityId: String(id), description: `Sold ${bagsText(input.bags)} (${Number(input.kilograms).toLocaleString('en-PH', { maximumFractionDigits: 2 })} kg) of ${cropGoods(input.crop)}${input.buyer ? ` to ${input.buyer}` : ''} for ₱${Number(input.amount).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`, newValues: { ...auditBagSale(row), capital_change: capitalChange(toCents(row.amount)) }, ...getRequestMeta(req) });
    return row;
  });
  return res.status(201).json({ success: true, sale });
}

export async function updateBagSale(req, res) {
  const id = parseId(req.params.id, 'sale ID');
  const input = readBagSaleInput(req.body || {});
  const sale = await withTransaction(async (client) => {
    const before = (await client.query(`${bagSaleSelect} WHERE b.id = $1 FOR UPDATE OF b`, [id])).rows[0];
    if (!before) throw notFound('Bag sale not found.');
    await assertBagsOnHand(client, input.crop, input.bags, id);
    await client.query(
      'UPDATE machinery_bag_sales SET sale_date = $2, bags = $3, kilograms = $4, amount = $5, price_per_bag = NULL, buyer = $6, notes = $7, crop = $8, updated_at = NOW() WHERE id = $1',
      [id, input.saleDate, fromScaled(input.bags, 2), input.kilograms, input.amount, input.buyer, input.notes, input.crop]
    );
    const row = (await client.query(`${bagSaleSelect} WHERE b.id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_BAG_SALE_UPDATED', module: 'Machinery', entityType: 'machinery_bag_sale', entityId: String(id), description: `Updated the sale of ${bagsText(input.bags)} of ${cropGoods(input.crop)}${input.buyer ? ` to ${input.buyer}` : ''}`, oldValues: auditBagSale(before), newValues: { ...auditBagSale(row), capital_change: capitalChange(toCents(row.amount) - toCents(before.amount)) }, ...getRequestMeta(req) });
    return row;
  });
  return res.json({ success: true, sale });
}

export async function deleteBagSale(req, res) {
  const id = parseId(req.params.id, 'sale ID');
  await withTransaction(async (client) => {
    const before = (await client.query(`${bagSaleSelect} WHERE b.id = $1 FOR UPDATE OF b`, [id])).rows[0];
    if (!before) throw notFound('Bag sale not found.');
    await client.query('DELETE FROM machinery_bag_sales WHERE id = $1', [id]);
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_BAG_SALE_DELETED', module: 'Machinery', entityType: 'machinery_bag_sale', entityId: String(id), description: `Deleted the sale of ${bagsText(toScaled(before.bags, 2, 'Bags'))} of ${cropGoods(before.crop)} of ${formatDateOnly(before.saleDate)}`, oldValues: auditBagSale(before), newValues: { capital_change: capitalChange(-toCents(before.amount)) }, ...getRequestMeta(req) });
  });
  return res.json({ success: true, message: 'Bag sale deleted.' });
}

// ----- Rates ---------------------------------------------------------------------------------

const auditRate = (row) => ({ machinery_id: row.machineryId, service_type: row.serviceType, unit: row.unit, season: row.season ?? null, crop: row.crop ?? null, member_rate: row.memberRate, non_member_rate: row.nonMemberRate, effective_from: row.effectiveFrom, effective_to: row.effectiveTo });

function readRateAmounts(body, partial = false) {
  const values = {};
  if (!partial || body.memberRate !== undefined) values.memberRate = centsToString(readMoney(body.memberRate, 'Member rate'));
  if (!partial || body.nonMemberRate !== undefined) values.nonMemberRate = centsToString(readMoney(body.nonMemberRate, 'Non-member rate'));
  return values;
}

// A dry-season and a wet-season rate may run side by side, and so may a rice
// and a corn rate; an all-year rate may not run beside either season's (the
// database trigger checks the same).
async function assertNoRateOverlap(db, machineryId, serviceType, from, to, excludeId = null, season = null, crop = null) {
  const clash = (await db.query(
    `${rateSelect} WHERE machinery_id = $1 AND lower(service_type) = lower($2) AND ($5::int IS NULL OR id <> $5)
       AND (season IS NULL OR $6::varchar IS NULL OR season = $6)
       AND (crop IS NULL OR $7::varchar IS NULL OR crop = $7)
       AND daterange(effective_from, effective_to, '[]') && daterange($3::date, $4::date, '[]') LIMIT 1`,
    [machineryId, serviceType, from, to, excludeId, season, crop]
  )).rows[0];
  if (clash) {
    const about = [clash.crop && CROP_LABELS[clash.crop], clash.season && SEASON_LABELS[clash.season]].filter(Boolean).join(', ');
    throw conflict(`This overlaps the ${clash.serviceType}${about ? ` (${about})` : ''} rate from ${formatDateOnly(clash.effectiveFrom)}${clash.effectiveTo ? ` to ${formatDateOnly(clash.effectiveTo)}` : ' onwards'}.`);
  }
}

export async function listRates(req, res) {
  const machineryId = cleanString(req.params.id, 20);
  const rates = (await query(`${rateSelect} WHERE machinery_id = $1 ORDER BY lower(service_type), crop NULLS FIRST, effective_from`, [machineryId])).rows;
  return res.json({ success: true, rates });
}

// Adding a rate that starts after an open-ended rate of the same service ends
// that rate the day before, which is how a mid-season rate change is entered.
export async function createRate(req, res) {
  const machineryId = cleanString(req.params.id, 20);
  const body = req.body || {};
  const serviceType = cleanString(body.serviceType, 60);
  if (!serviceType) throw badRequest('Enter the service type, e.g. Rotavator or Harvesting.');
  if (!SERVICE_UNITS.includes(body.unit)) throw badRequest('Unit must be per hectare, per 100 bags, bags per hectare or per day.');
  const season = readSeason(body.season);
  // Harvesting (paid in bags) is for rice or corn, each with its own rates; other work has no crop.
  const crop = isBagUnit(body.unit) ? readCrop(body.crop) || 'rice' : null;
  const effectiveFrom = readDate(body.effectiveFrom, 'start date', { notFuture: false });
  const effectiveTo = body.effectiveTo ? readDate(body.effectiveTo, 'end date', { notFuture: false }) : null;
  if (effectiveTo && effectiveTo < effectiveFrom) throw badRequest('The end date cannot be before the start date.');
  const amounts = readRateAmounts(body);
  const rate = await withTransaction(async (client) => {
    const machine = await assertMachine(client, machineryId);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`acifac-machinery-rate:${machine.id}:${serviceType.toLowerCase()}`]);
    const sameType = (await client.query(`${rateSelect} WHERE machinery_id = $1 AND lower(service_type) = lower($2) ORDER BY effective_from`, [machine.id, serviceType])).rows;
    // One unit per service and season (the dry and the wet season may differ), whatever the crop.
    const sameSeason = sameType.filter((row) => (row.season ?? null) === season);
    if (sameSeason.length && sameSeason[0].unit !== body.unit) throw badRequest(`${sameSeason[0].serviceType}${season ? ` in the ${SEASON_LABELS[season]}` : ''} on this machine is charged ${sameSeason[0].unit.replace(/_/g, ' ')}; use the same unit.`);
    // A new rate ends the open rate it follows: the same crop's and season's, or the all-year one when seasons begin.
    const open = sameType.find((row) => !row.effectiveTo && row.effectiveFrom < effectiveFrom && (!row.season || row.season === season) && (row.crop ?? null) === crop);
    if (open && !effectiveTo && body.closePrevious !== false) {
      const endDate = new Date(`${effectiveFrom}T00:00:00Z`);
      endDate.setUTCDate(endDate.getUTCDate() - 1);
      const closedTo = endDate.toISOString().slice(0, 10);
      await client.query('UPDATE machinery_service_rates SET effective_to = $2 WHERE id = $1', [open.id, closedTo]);
      await createAuditLog({ client, user: req.user, action: 'MACHINERY_RATE_UPDATED', module: 'Machinery', entityType: 'machinery_service_rate', entityId: String(open.id), description: `Ended the ${open.serviceType}${open.crop ? ` (${open.crop})` : ''} rate for ${machine.name} on ${closedTo}`, oldValues: { effective_to: null }, newValues: { effective_to: closedTo }, ...getRequestMeta(req) });
    }
    await assertNoRateOverlap(client, machine.id, serviceType, effectiveFrom, effectiveTo, null, season, crop);
    const id = (await client.query(
      `INSERT INTO machinery_service_rates (machinery_id, service_type, unit, member_rate, non_member_rate, effective_from, effective_to, created_by, season, crop)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [machine.id, sameType[0]?.serviceType || serviceType, body.unit, amounts.memberRate, amounts.nonMemberRate, effectiveFrom, effectiveTo, currentUserId(req), season, crop]
    )).rows[0].id;
    const row = (await client.query(`${rateSelect} WHERE id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_RATE_ADDED', module: 'Machinery', entityType: 'machinery_service_rate', entityId: String(id), description: `Added ${row.serviceType}${crop || season ? ` (${[crop && CROP_LABELS[crop], season && SEASON_LABELS[season]].filter(Boolean).join(', ')})` : ''} rate for ${machine.name} from ${effectiveFrom}`, newValues: auditRate(row), ...getRequestMeta(req) });
    return row;
  });
  return res.status(201).json({ success: true, rate });
}

// Recorded services keep the rate they were charged (rate_used), so editing a
// rate never changes past fees.
export async function updateRate(req, res) {
  const id = parseId(req.params.rateId, 'rate ID');
  const body = req.body || {};
  const amounts = readRateAmounts(body, true);
  const rate = await withTransaction(async (client) => {
    const before = (await client.query(`${rateSelect} WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!before) throw notFound('Rate not found.');
    const effectiveFrom = body.effectiveFrom !== undefined ? readDate(body.effectiveFrom, 'start date', { notFuture: false }) : before.effectiveFrom;
    const effectiveTo = body.effectiveTo !== undefined ? (body.effectiveTo ? readDate(body.effectiveTo, 'end date', { notFuture: false }) : null) : before.effectiveTo;
    if (effectiveTo && effectiveTo < effectiveFrom) throw badRequest('The end date cannot be before the start date.');
    await assertNoRateOverlap(client, before.machineryId, before.serviceType, effectiveFrom, effectiveTo, id, before.season ?? null, before.crop ?? null);
    await client.query(
      'UPDATE machinery_service_rates SET member_rate = $2, non_member_rate = $3, effective_from = $4, effective_to = $5 WHERE id = $1',
      [id, amounts.memberRate ?? before.memberRate, amounts.nonMemberRate ?? before.nonMemberRate, effectiveFrom, effectiveTo]
    );
    const row = (await client.query(`${rateSelect} WHERE id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_RATE_UPDATED', module: 'Machinery', entityType: 'machinery_service_rate', entityId: String(id), description: `Updated ${row.serviceType} rate for ${row.machineryId}`, oldValues: auditRate(before), newValues: auditRate(row), ...getRequestMeta(req) });
    return row;
  });
  return res.json({ success: true, rate });
}

export async function deleteRate(req, res) {
  const id = parseId(req.params.rateId, 'rate ID');
  await withTransaction(async (client) => {
    const before = (await client.query(`${rateSelect} WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!before) throw notFound('Rate not found.');
    if (before.servicesUsingRate > 0) throw conflict(`${before.servicesUsingRate} recorded service(s) used this rate. End it with an end date instead of deleting it.`);
    await client.query('DELETE FROM machinery_service_rates WHERE id = $1', [id]);
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_RATE_DELETED', module: 'Machinery', entityType: 'machinery_service_rate', entityId: String(id), description: `Deleted ${before.serviceType} rate for ${before.machineryId}`, oldValues: auditRate(before), ...getRequestMeta(req) });
  });
  return res.json({ success: true, message: 'Rate deleted.' });
}

// ----- Beginning cash and other income per cropping -------------------------------------------

const balanceSelect = `
  SELECT b.id, b.machinery_id AS "machineryId", m.name AS "machineryName", b.cropping_period AS "croppingPeriod", b.year,
         b.beginning_cash AS "beginningCash", b.other_income AS "otherIncome", b.notes, b.updated_at AS "updatedAt"
  FROM machinery_period_balances b JOIN machinery m ON m.id = b.machinery_id`;

export async function listPeriodBalances(req, res) {
  const croppingPeriod = readPeriod(req.query.croppingPeriod);
  const year = readYear(req.query.year);
  const rows = (await query(`${balanceSelect} WHERE b.cropping_period = $1 AND b.year = $2 ORDER BY b.machinery_id`, [croppingPeriod, year])).rows;
  return res.json({ success: true, balances: rows });
}

export async function savePeriodBalance(req, res) {
  const body = req.body || {};
  const machineryId = cleanString(body.machineryId, 20);
  const croppingPeriod = readPeriod(body.croppingPeriod);
  const year = readYear(body.year);
  const beginningCash = centsToString(readMoney(body.beginningCash ?? 0, 'Beginning cash'));
  const otherIncome = centsToString(readMoney(body.otherIncome ?? 0, 'Other income'));
  const notes = cleanString(body.notes, 500);
  const balance = await withTransaction(async (client) => {
    const machine = await assertMachine(client, machineryId);
    const before = (await client.query(`${balanceSelect} WHERE b.machinery_id = $1 AND b.cropping_period = $2 AND b.year = $3 FOR UPDATE OF b`, [machine.id, croppingPeriod, year])).rows[0];
    await client.query(
      `INSERT INTO machinery_period_balances (machinery_id, cropping_period, year, beginning_cash, other_income, notes, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (machinery_id, cropping_period, year)
       DO UPDATE SET beginning_cash = EXCLUDED.beginning_cash, other_income = EXCLUDED.other_income, notes = EXCLUDED.notes, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [machine.id, croppingPeriod, year, beginningCash, otherIncome, notes, currentUserId(req)]
    );
    const row = (await client.query(`${balanceSelect} WHERE b.machinery_id = $1 AND b.cropping_period = $2 AND b.year = $3`, [machine.id, croppingPeriod, year])).rows[0];
    await createAuditLog({ client, user: req.user, action: before ? 'MACHINERY_PERIOD_BALANCE_UPDATED' : 'MACHINERY_PERIOD_BALANCE_RECORDED', module: 'Machinery', entityType: 'machinery_period_balance', entityId: String(row.id), description: `Set ${croppingPeriod} cropping ${year} beginning cash for ${machine.name}`, oldValues: before ? { beginning_cash: before.beginningCash, other_income: before.otherIncome } : {}, newValues: { beginning_cash: beginningCash, other_income: otherIncome }, ...getRequestMeta(req) });
    return row;
  });
  return res.json({ success: true, balance });
}

// ----- PhilMech report ---------------------------------------------------------------------------

function readMonth(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const month = Number(value);
  if (!Number.isInteger(month) || month < 1 || month > 12) throw badRequest(`${label} must be a month from 1 to 12.`);
  return month;
}

export async function philmechReport(req, res) {
  const croppingPeriod = readPeriod(req.query.croppingPeriod);
  const year = readYear(req.query.year);
  const fromMonth = readMonth(req.query.fromMonth, 'From month');
  const toMonth = readMonth(req.query.toMonth, 'To month');
  if ((fromMonth === null) !== (toMonth === null)) throw badRequest('Choose both the first and the last month, or neither.');
  if (fromMonth && toMonth < fromMonth) throw badRequest('The last month cannot be before the first month.');
  let machineryId = cleanString(req.query.machineryId, 20) || null;
  if (machineryId) {
    const machine = (await query('SELECT COALESCE(parent_machinery_id, id) AS id FROM machinery WHERE id = $1', [machineryId])).rows[0];
    if (!machine) throw notFound('Machinery not found.');
    machineryId = machine.id;
  }

  // Each record counts under the machine an implement is attached to.
  const owner = (alias) => `COALESCE(${alias}_m.parent_machinery_id, ${alias}_m.id)`;
  const machineFilter = (alias, index) => `($${index}::varchar IS NULL OR ${owner(alias)} = $${index})`;
  const params = [croppingPeriod, year, machineryId];
  const [machines, services, expenses, balances, rates, areaTotals, expenseTotals] = await Promise.all([
    query(`SELECT id, name, type, delivery_date AS "deliveryDate", condition, pricing_mode AS "pricingMode", parent_machinery_id AS "parentMachineryId"
           FROM machinery WHERE $1::varchar IS NULL OR id = $1 OR parent_machinery_id = $1 ORDER BY id`, [machineryId]),
    query(`SELECT s.id, s.machinery_id AS "machineryId", ${owner('s')} AS "reportMachineId", s.service_type AS "serviceType", s.service_date AS "serviceDate",
                  s.client_category AS "clientCategory", s.member_id AS "memberId", s.client_name AS "clientName", s.client_address AS "clientAddress",
                  s.unit, s.crop, s.area_ha AS "areaHa", s.total_bags AS "totalBags", s.fee_bags AS "feeBags", s.rate_used AS "rateUsed",
                  s.computed_fee_amount AS "computedFeeAmount", s.fee_amount AS "feeAmount", s.fee_override_reason AS "feeOverrideReason",
                  s.amount_paid AS "amountPaid", s.balance, s.payment_status AS "paymentStatus",
                  (SELECT COUNT(*)::int FROM machinery_service_payments p WHERE p.service_id = s.id) AS "paymentCount"
           FROM machinery_services s JOIN machinery s_m ON s_m.id = s.machinery_id
           WHERE s.cropping_period = $1 AND s.year = $2 AND ${machineFilter('s', 3)}`, params),
    query(`SELECT e.id, ${owner('e')} AS "reportMachineId", e.expense_date AS "expenseDate", e.category, e.amount, e.description
           FROM machinery_expenses e JOIN machinery e_m ON e_m.id = e.machinery_id
           WHERE e.cropping_period = $1 AND e.year = $2 AND ${machineFilter('e', 3)}`, params),
    query(`SELECT b.machinery_id AS "machineryId", ${owner('b')} AS "reportMachineId", b.beginning_cash AS "beginningCash", b.other_income AS "otherIncome"
           FROM machinery_period_balances b JOIN machinery b_m ON b_m.id = b.machinery_id
           WHERE b.cropping_period = $1 AND b.year = $2 AND ${machineFilter('b', 3)}`, params),
    query(`SELECT ${owner('r')} AS "reportMachineId", r.service_type AS "serviceType", r.unit, r.season, r.crop, r.member_rate AS "memberRate", r.non_member_rate AS "nonMemberRate",
                  r.effective_from AS "effectiveFrom", r.effective_to AS "effectiveTo"
           FROM machinery_service_rates r JOIN machinery r_m ON r_m.id = r.machinery_id
           WHERE $1::varchar IS NULL OR ${owner('r')} = $1 ORDER BY lower(r.service_type), r.crop NULLS FIRST, r.effective_from`, [machineryId]),
    query(`SELECT ${owner('s')} AS "reportMachineId", s.client_category AS category, SUM(s.area_ha) AS area
           FROM machinery_services s JOIN machinery s_m ON s_m.id = s.machinery_id
           WHERE s.cropping_period = $1 AND s.year = $2 AND ${machineFilter('s', 3)} GROUP BY 1, 2`, params),
    query(`SELECT ${owner('e')} AS "reportMachineId", SUM(e.amount) AS amount
           FROM machinery_expenses e JOIN machinery e_m ON e_m.id = e.machinery_id
           WHERE e.cropping_period = $1 AND e.year = $2 AND ${machineFilter('e', 3)} GROUP BY 1`, params),
  ]);

  const aggregates = {};
  for (const row of areaTotals.rows) {
    aggregates[row.reportMachineId] ??= { area: {}, expenses: '0' };
    aggregates[row.reportMachineId].area[row.category] = row.area;
  }
  for (const row of expenseTotals.rows) {
    aggregates[row.reportMachineId] ??= { area: {}, expenses: '0' };
    aggregates[row.reportMachineId].expenses = row.amount;
  }

  const report = buildPhilmechReport({
    croppingPeriod, year, fromMonth, toMonth,
    machines: machines.rows, services: services.rows, expenses: expenses.rows, balances: balances.rows, rates: rates.rows, aggregates,
  });
  return res.json({ success: true, report });
}

// ----- PhilMech report form: header, feedback and signatories per cropping -------------------------

// The "Problems Encountered" boxes of the paper form, in its order.
export const REPORT_PROBLEMS = [
  'low_acceptability', 'officer_conflict', 'management_training',
  'frequent_breakdown', 'high_maintenance_cost', 'not_compatible',
  'unpaid_collectibles', 'lack_operating_capital', 'poor_fund_management',
];

const reportFormSelect = `
  SELECT cropping_period AS "croppingPeriod", year, from_month AS "fromMonth", to_month AS "toMonth", submission_date AS "submissionDate",
         fca_name AS "fcaName", address, contact_person AS "contactPerson", contact_number AS "contactNumber",
         land_preparation AS "landPreparation", harvesting_threshing AS "harvestingThreshing",
         palay_price_fresh AS "palayPriceFresh", palay_price_dry AS "palayPriceDry", problems,
         organization_others AS "organizationOthers", technical_others AS "technicalOthers", financial_others AS "financialOthers",
         other_problems AS "otherProblems", suggested_solutions AS "suggestedSolutions", other_comments AS "otherComments",
         prepared_by AS "preparedBy", prepared_by_position AS "preparedByPosition", approved_by AS "approvedBy", approved_by_position AS "approvedByPosition",
         updated_at AS "updatedAt"
  FROM machinery_report_forms`;

// Land preparation machines (tractor and its implements) and harvest machines, by machine type.
const LAND_PREPARATION_TYPES = '(tractor|rotavator|plow|plough|harrow|tiller|seeder|planter|transplant)';
const HARVEST_TYPES = '(harvest|thresh|reaper)';

export async function getReportForm(req, res) {
  const croppingPeriod = readPeriod(req.query.croppingPeriod);
  const year = readYear(req.query.year);
  const saved = (await query(`${reportFormSelect} WHERE cropping_period = $1 AND year = $2`, [croppingPeriod, year])).rows[0];
  if (saved) return res.json({ success: true, form: { ...saved, saved: true } });

  // A cropping without a form starts from the last form's header and
  // signatories; the type of farm operation follows the machines that served
  // farmers in this cropping.
  const [latest, operations] = await Promise.all([
    query(`${reportFormSelect} ORDER BY updated_at DESC, id DESC LIMIT 1`),
    query(`SELECT COALESCE(bool_or(lower(m.type || ' ' || m.name) ~ $3), FALSE) AS "landPreparation",
                  COALESCE(bool_or(lower(m.type || ' ' || m.name) ~ $4), FALSE) AS "harvestingThreshing"
           FROM machinery_services s JOIN machinery m ON m.id = s.machinery_id
           WHERE s.cropping_period = $1 AND s.year = $2`, [croppingPeriod, year, LAND_PREPARATION_TYPES, HARVEST_TYPES]),
  ]);
  const last = latest.rows[0] || {};
  return res.json({
    success: true,
    form: {
      croppingPeriod, year, fromMonth: null, toMonth: null, submissionDate: null,
      fcaName: last.fcaName ?? '', address: last.address ?? '', contactPerson: last.contactPerson ?? '', contactNumber: last.contactNumber ?? '',
      ...operations.rows[0],
      palayPriceFresh: null, palayPriceDry: null, problems: [],
      organizationOthers: '', technicalOthers: '', financialOthers: '', otherProblems: '', suggestedSolutions: '', otherComments: '',
      preparedBy: last.preparedBy ?? '', preparedByPosition: last.preparedByPosition ?? '', approvedBy: last.approvedBy ?? '', approvedByPosition: last.approvedByPosition ?? '',
      updatedAt: null, saved: false,
    },
  });
}

export async function saveReportForm(req, res) {
  const body = req.body || {};
  const croppingPeriod = readPeriod(body.croppingPeriod);
  const year = readYear(body.year);
  const fromMonth = readMonth(body.fromMonth, 'From month');
  const toMonth = readMonth(body.toMonth, 'To month');
  if ((fromMonth === null) !== (toMonth === null)) throw badRequest('Choose both the first and the last month, or neither.');
  if (fromMonth && toMonth < fromMonth) throw badRequest('The last month cannot be before the first month.');
  // The date of submission may be set ahead of the day the form is handed in.
  const submissionDate = body.submissionDate ? readDate(body.submissionDate, 'date of submission', { notFuture: false }) : null;
  const price = (value, label) => {
    const cents = readMoney(value, label, { required: false });
    return cents === null ? null : centsToString(cents);
  };
  if (body.problems !== undefined && !Array.isArray(body.problems)) throw badRequest('Problems encountered must be a list.');
  const problems = [...new Set(body.problems ?? [])];
  if (problems.some((code) => !REPORT_PROBLEMS.includes(code))) throw badRequest('Unknown problem in Problems Encountered.');

  const form = {
    fromMonth, toMonth, submissionDate,
    fcaName: cleanString(body.fcaName, 200),
    address: cleanString(body.address, 300),
    contactPerson: cleanString(body.contactPerson, 200),
    contactNumber: cleanString(body.contactNumber, 40),
    landPreparation: body.landPreparation === true,
    harvestingThreshing: body.harvestingThreshing === true,
    palayPriceFresh: price(body.palayPriceFresh, 'Fresh palay price'),
    palayPriceDry: price(body.palayPriceDry, 'Dry palay price'),
    problems: REPORT_PROBLEMS.filter((code) => problems.includes(code)),
    organizationOthers: cleanString(body.organizationOthers, 500),
    technicalOthers: cleanString(body.technicalOthers, 500),
    financialOthers: cleanString(body.financialOthers, 500),
    otherProblems: cleanString(body.otherProblems, 1000),
    suggestedSolutions: cleanString(body.suggestedSolutions, 2000),
    otherComments: cleanString(body.otherComments, 2000),
    preparedBy: cleanString(body.preparedBy, 200),
    preparedByPosition: cleanString(body.preparedByPosition, 100),
    approvedBy: cleanString(body.approvedBy, 200),
    approvedByPosition: cleanString(body.approvedByPosition, 100),
  };

  const saved = await withTransaction(async (client) => {
    const before = (await client.query(`${reportFormSelect} WHERE cropping_period = $1 AND year = $2 FOR UPDATE`, [croppingPeriod, year])).rows[0];
    await client.query(
      `INSERT INTO machinery_report_forms (
         cropping_period, year, from_month, to_month, submission_date, fca_name, address, contact_person, contact_number,
         land_preparation, harvesting_threshing, palay_price_fresh, palay_price_dry, problems,
         organization_others, technical_others, financial_others, other_problems, suggested_solutions, other_comments,
         prepared_by, prepared_by_position, approved_by, approved_by_position, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
       ON CONFLICT (cropping_period, year) DO UPDATE SET
         from_month = EXCLUDED.from_month, to_month = EXCLUDED.to_month, submission_date = EXCLUDED.submission_date,
         fca_name = EXCLUDED.fca_name, address = EXCLUDED.address, contact_person = EXCLUDED.contact_person, contact_number = EXCLUDED.contact_number,
         land_preparation = EXCLUDED.land_preparation, harvesting_threshing = EXCLUDED.harvesting_threshing,
         palay_price_fresh = EXCLUDED.palay_price_fresh, palay_price_dry = EXCLUDED.palay_price_dry, problems = EXCLUDED.problems,
         organization_others = EXCLUDED.organization_others, technical_others = EXCLUDED.technical_others, financial_others = EXCLUDED.financial_others,
         other_problems = EXCLUDED.other_problems, suggested_solutions = EXCLUDED.suggested_solutions, other_comments = EXCLUDED.other_comments,
         prepared_by = EXCLUDED.prepared_by, prepared_by_position = EXCLUDED.prepared_by_position,
         approved_by = EXCLUDED.approved_by, approved_by_position = EXCLUDED.approved_by_position,
         updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [croppingPeriod, year, form.fromMonth, form.toMonth, form.submissionDate, form.fcaName, form.address, form.contactPerson, form.contactNumber,
        form.landPreparation, form.harvestingThreshing, form.palayPriceFresh, form.palayPriceDry, form.problems,
        form.organizationOthers, form.technicalOthers, form.financialOthers, form.otherProblems, form.suggestedSolutions, form.otherComments,
        form.preparedBy, form.preparedByPosition, form.approvedBy, form.approvedByPosition, currentUserId(req)]
    );
    const row = (await client.query(`${reportFormSelect} WHERE cropping_period = $1 AND year = $2`, [croppingPeriod, year])).rows[0];
    const audited = ({ updatedAt, ...values }) => values;
    await createAuditLog({ client, user: req.user, action: 'MACHINERY_REPORT_FORM_SAVED', module: 'Machinery', entityType: 'machinery_report_form', entityId: `${year}-${croppingPeriod}`, description: `Saved the PhilMech report form for the ${croppingPeriod} cropping of ${year}`, oldValues: before ? audited(before) : {}, newValues: audited(row), ...getRequestMeta(req) });
    return row;
  });
  return res.json({ success: true, form: { ...saved, saved: true } });
}
