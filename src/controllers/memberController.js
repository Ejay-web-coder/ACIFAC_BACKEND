import { query, withTransaction } from '../config/db.js';
import { SQL_TODAY } from '../config/env.js';
import { capitalChange, createAuditLog } from '../utils/audit.js';
import { formatDateOnly, isValidDateOnly, todayDateOnly } from '../utils/dates.js';
import { AppError, badRequest, cleanString, conflict, currentUserId, getRequestMeta, notFound, optionalString, paginationMeta, parseId, parsePagination, parseYearFilter } from '../utils/http.js';
import { centsToString, parseMoneyInput, toCents } from '../utils/money.js';
import { assertValidUpload, BUCKETS, removeFile, safeOriginalName, sendStoredFile, uploadFile } from '../services/storage.js';
import { notifyMember } from '../services/notificationService.js';
import { emailMember } from '../services/memberEmails.js';
import {
  membershipRestoredEmail, membershipTerminatedEmail, savingsDepositEmail, savingsWithdrawalEmail, shareContributionEmail, welcomeMemberEmail,
} from '../services/emailTemplates.js';
import { savingsTypeLabel, signedSavings } from '../services/savingsLedger.js';
import { LOYALTY_MIN_ATTENDANCE, loyaltyStanding, membershipAgeError, restoreBlockedReason } from '../services/membershipRules.js';
import { displayName } from '../utils/people.js';
import { IMAGE_TYPES, MEMBER_FILE_TYPES } from '../middleware/upload.js';
import { loanSelect, paymentSelect, requestSelect } from './loanController.js';
import { refreshLoanStatusesInBackground } from '../services/loanService.js';
import { photoMimeType } from './profilePhotoController.js';

const STATUSES = ['active', 'inactive', 'suspended', 'archived'];
const EDITABLE_STATUSES = ['active', 'inactive', 'suspended'];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^[+0-9()\s.-]{7,30}$/;
// Share capital is recorded as share contributions and capped per member.
// Savings deposits and withdrawals are a separate ledger (savings_transactions).
export const CONTRIBUTION_METHODS = ['Cash', 'Deposit', 'GCash', 'Bank Transfer', 'Check', 'Initial', 'Legacy', 'Other'];

const memberSelect = `
  SELECT m.id, m.member_number, m.first_name, m.middle_name, m.last_name, m.suffix,
         m.email, m.phone, m.address, m.barangay, m.municipality, m.province,
         m.date_of_birth, m.gender, m.civil_status, m.education, m.id_type, m.id_number,
         m.rsbsa_no, m.livelihood, m.farm_area_ha, m.corn_area_ha, m.palay_area_ha,
         m.yearly_income, m.spouse_name, m.spouse_age, m.spouse_contact, m.children,
         m.emergency_contact, m.id_document_name, m.id_document_type, m.id_document_size,
         (m.id_document_path IS NOT NULL) AS has_id_document, (m.profile_photo IS NOT NULL) AS has_profile_photo,
         m.rsbsa_document_name, (m.rsbsa_document_path IS NOT NULL) AS has_rsbsa_document,
         COALESCE(cardinality(m.signature_paths), 0) AS signature_count,
         m.membership_date, m.share_capital, m.status, m.archived_at, m.archived_by, m.additional_info,
         archived_user.username AS archived_by_username, m.created_at, m.updated_at,
         TRIM(CONCAT_WS(' ', m.first_name, m.middle_name, m.last_name, m.suffix)) AS full_name
  FROM members m
  LEFT JOIN users archived_user ON archived_user.id = m.archived_by`;

// Minimal columns for list/search views.
const memberListSelect = `
  SELECT m.id, m.member_number, m.first_name, m.middle_name, m.last_name, m.suffix, m.email, m.phone, m.address,
         m.barangay, m.municipality, m.province, m.date_of_birth, m.gender, m.civil_status, m.livelihood, m.farm_area_ha,
         m.membership_date, m.share_capital, m.status, m.archived_at, archived_user.username AS archived_by_username,
         m.additional_info->'termination' AS termination, m.id_document_name, m.created_at, m.updated_at,
         TRIM(CONCAT_WS(' ', m.first_name, m.middle_name, m.last_name, m.suffix)) AS full_name
  FROM members m
  LEFT JOIN users archived_user ON archived_user.id = m.archived_by`;

// fromDues and loanNumber: the contribution belongs to a meeting dues payment
// or is a loan's Capital Build-Up, so it is not edited or deleted on its own.
const shareContributionSelect = `
  SELECT sc.id, sc.member_id AS "memberId", sc.amount, sc.contribution_date AS "contributionDate",
         sc.payment_method AS "paymentMethod", sc.reference_number AS "referenceNumber", sc.notes,
         sc.created_at AS "createdAt", sc.updated_at AS "updatedAt", sc.recorded_by AS "recordedBy",
         ${displayName('u')} AS "recordedByName", u.position AS "recordedByPosition",
         EXISTS (SELECT 1 FROM member_dues_payments dp WHERE dp.share_contribution_id = sc.id) AS "fromDues",
         (SELECT l.loan_number FROM loans l WHERE l.capital_build_up_contribution_id = sc.id LIMIT 1) AS "loanNumber"
  FROM share_contributions sc
  LEFT JOIN users u ON u.id = sc.recorded_by`;

function numericOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  return Number(value);
}

const ADDITIONAL_TEXT_FIELDS = [
  'motherMaidenName', 'motherLastName', 'motherFirstName', 'motherMiddleName', 'membershipType', 'separationDate',
  'bodResolution', 'membershipFee', 'dateReceived', 'preMembershipSeminar', 'paymentOfMembershipFee', 'orNumber', 'initialPaidUpCapital',
  // "For cooperative" certifications on the paper form: OR numbers and who certified each.
  'seminarOrNumber', 'seminarCertifiedBy', 'feeCertifiedBy', 'capitalOrNumber', 'capitalCertifiedBy',
];

// Details from the Add Member form without a column of their own (mother's
// name, children, income sources, membership information). Only known keys
// are kept, as short plain text; arrives as an object (JSON) or a string (form upload).
export function readAdditionalInfo(raw) {
  let value = raw;
  if (typeof value === 'string') {
    // A blank form field means no details (JSON.parse would reject it).
    if (!value.trim()) return {};
    try { value = JSON.parse(value); } catch { throw badRequest('Additional member information is not valid.'); }
  }
  if (value === undefined || value === null || value === '') return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw badRequest('Additional member information is not valid.');
  const info = {};
  for (const key of ADDITIONAL_TEXT_FIELDS) {
    const text = cleanString(typeof value[key] === 'number' ? String(value[key]) : value[key], 200);
    if (text) info[key] = text;
  }
  const rows = (list, fields) => (Array.isArray(list) ? list.slice(0, 30) : [])
    .map((item) => Object.fromEntries(fields.map((field) => [field, cleanString(typeof item?.[field] === 'number' ? String(item[field]) : item?.[field], 200)])))
    .filter((item) => fields.some((field) => item[field]));
  const children = rows(value.children, ['name', 'age']);
  const incomeSources = rows(value.incomeSources, ['source', 'amount']);
  if (children.length) info.children = children;
  if (incomeSources.length) info.incomeSources = incomeSources;
  return info;
}

// checkAge: false when editing a member whose birthday and membership date
// stay the same (the limit applies when joining; updateMember checks a change).
export function validateMemberInput(body, { checkAge = true } = {}) {
  const errors = [];
  const values = {
    firstName: cleanString(body.first_name, 100),
    lastName: cleanString(body.last_name, 100),
    // Optional: a member without one signs in with their mobile number. Blank is saved as none (emails are unique).
    email: cleanString(body.email, 255).toLowerCase() || null,
    phone: cleanString(body.phone, 50),
    address: cleanString(body.address, 2000),
    membershipDate: cleanString(body.membership_date, 10),
    status: cleanString(body.status, 30) || 'active',
  };
  if (!values.firstName) errors.push('First name is required.');
  if (!values.lastName) errors.push('Last name is required.');
  if (!isValidDateOnly(values.membershipDate)) errors.push('A valid membership date is required.');
  else if (values.membershipDate > todayDateOnly()) errors.push('Membership date cannot be in the future.');
  if (values.email && !EMAIL_PATTERN.test(values.email)) errors.push('Email format is invalid.');
  if (!values.phone) errors.push('Phone number is required.');
  else if (!PHONE_PATTERN.test(values.phone)) errors.push('Phone number format is invalid.');
  if (!values.address) errors.push('Address is required.');
  if (!EDITABLE_STATUSES.includes(values.status)) errors.push('Status must be active, inactive, or suspended.');
  if (body.date_of_birth) {
    if (!isValidDateOnly(body.date_of_birth)) errors.push('Date of birth is invalid.');
    else if (body.date_of_birth > todayDateOnly()) errors.push('Date of birth cannot be in the future.');
    else if (checkAge) {
      const ageError = membershipAgeError(cleanString(body.date_of_birth, 10), values.membershipDate);
      if (ageError) errors.push(ageError);
    }
  }
  for (const field of ['farm_area_ha', 'corn_area_ha', 'palay_area_ha', 'yearly_income']) {
    const amount = numericOrNull(body[field]);
    if (amount !== null && (!Number.isFinite(amount) || amount < 0 || amount > 1e10)) errors.push(`${field.replaceAll('_', ' ')} must be a non-negative number.`);
  }
  if (body.spouse_age !== undefined && body.spouse_age !== null && body.spouse_age !== '' && (!Number.isInteger(Number(body.spouse_age)) || Number(body.spouse_age) < 0 || Number(body.spouse_age) > 130)) {
    errors.push('Spouse age must be a whole number between 0 and 130.');
  }
  return { errors, values };
}

function mapMember(row) {
  return {
    ...row,
    id: Number(row.id),
    share_capital: Number(row.share_capital || 0),
    farm_area_ha: row.farm_area_ha === null || row.farm_area_ha === undefined ? null : Number(row.farm_area_ha),
    corn_area_ha: row.corn_area_ha === null || row.corn_area_ha === undefined ? null : Number(row.corn_area_ha),
    palay_area_ha: row.palay_area_ha === null || row.palay_area_ha === undefined ? null : Number(row.palay_area_ha),
    yearly_income: row.yearly_income === null || row.yearly_income === undefined ? null : Number(row.yearly_income),
  };
}

// No member may own more than 10% of the cooperative's share capital (RA 9520).
// Every member has the same maximum: 10% of the cooperative's total share
// capital as it is now, every member's included (terminated members left out).
// A payment is checked against it before it is added, so the member's part
// stays at most 10% after it too. (Until November 2026 it was a ninth of the
// other members' share capital, which differed from member to member.) The
// office chose no exception for a young cooperative: with little capital in
// all, a member may add little or nothing.
export const SHARE_CAPITAL_PERCENT_CAP = 10;

/** The cooperative's total share capital and the most any member may hold (10% of it), in cents. */
export async function shareCapitalLimit(db) {
  const runner = db?.query ? db.query.bind(db) : query;
  const { rows } = await runner(`SELECT COALESCE(SUM(share_capital), 0) AS total FROM members WHERE status <> 'archived'`);
  const totalCents = toCents(rows[0].total);
  return { totalCents, maxCents: Math.floor((totalCents * SHARE_CAPITAL_PERCENT_CAP) / 100) };
}

/** The most share capital a member may hold, in cents: the same for every member. */
export async function shareCapitalMaxCents(db) {
  return (await shareCapitalLimit(db)).maxCents;
}

// Holds share-capital checks in one line, so two payments at once can't both pass on the same totals.
const lockShareCapital = (client) => client.query(`SELECT pg_advisory_xact_lock(hashtext('share-capital-cap'))`);

/**
 * How much more share capital the member may hold now (cents, never below 0),
 * with the totals locked until the caller's transaction ends (as a contribution
 * checks them). Used for the Capital Build-Up taken from a loan's proceeds.
 */
export async function shareCapitalRoomCents(client, memberId) {
  await lockShareCapital(client);
  const current = toCents((await client.query('SELECT COALESCE(SUM(amount), 0) AS total FROM share_contributions WHERE member_id = $1', [memberId])).rows[0].total);
  return Math.max(0, (await shareCapitalMaxCents(client)) - current);
}
const pesosFromCents = (cents) => `PHP ${Number(centsToString(Math.max(0, cents))).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`;

async function getShareDetails(db, memberId) {
  const runner = db?.query ? db.query.bind(db) : query;
  const result = await runner(`${shareContributionSelect} WHERE sc.member_id = $1 ORDER BY sc.contribution_date DESC, sc.id DESC`, [memberId]);
  const contributions = result.rows.map((row) => ({ ...row, amount: Number(row.amount) }));
  const totalCents = result.rows.reduce((sum, row) => sum + toCents(row.amount), 0);
  const limit = await shareCapitalLimit(db);
  return {
    contributions,
    total: Number(centsToString(totalCents)),
    maximum: Number(centsToString(limit.maxCents)),
    remaining: Number(centsToString(Math.max(0, limit.maxCents - totalCents))),
    maximumPercent: SHARE_CAPITAL_PERCENT_CAP,
    // The cooperative's total share capital the maximum is 10% of.
    cooperativeTotal: Number(centsToString(limit.totalCents)),
  };
}

function memberSearchCondition(params, search) {
  params.push(`%${search}%`);
  const p = `$${params.length}`;
  return `(m.first_name ILIKE ${p} OR m.last_name ILIKE ${p} OR m.middle_name ILIKE ${p} OR m.member_number ILIKE ${p} OR m.email ILIKE ${p} OR m.phone ILIKE ${p}
           OR TRIM(CONCAT_WS(' ', m.first_name, m.middle_name, m.last_name)) ILIKE ${p} OR TRIM(CONCAT_WS(' ', m.first_name, m.last_name)) ILIKE ${p})`;
}

async function sendMemberList(req, res, statusOverride = null) {
  const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
  const search = cleanString(req.query.search, 100);
  const status = statusOverride || cleanString(req.query.status, 20) || 'active';
  const params = [];
  const conditions = [];
  if (status === 'all') conditions.push(`m.status <> 'archived'`);
  else if (STATUSES.includes(status)) { params.push(status); conditions.push(`m.status = $${params.length}`); }
  else throw badRequest('Invalid status filter.');
  if (search) conditions.push(memberSearchCondition(params, search));
  const where = `WHERE ${conditions.join(' AND ')}`;
  const orderBy = status === 'archived' ? 'm.archived_at DESC NULLS LAST, m.id DESC' : 'm.membership_date DESC NULLS LAST, m.id DESC';
  const [result, countResult] = await Promise.all([
    query(`${memberListSelect} ${where} ORDER BY ${orderBy} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]),
    query(`SELECT COUNT(*)::int AS total FROM members m ${where}`, params),
  ]);
  return res.status(200).json({ success: true, data: result.rows.map(mapMember), pagination: paginationMeta(page, limit, countResult.rows[0].total) });
}

export const listMembers = (req, res) => sendMemberList(req, res);
export const listArchivedMembers = (req, res) => sendMemberList(req, res, 'archived');

export async function getMemberStatistics(req, res) {
  const result = await query(
    `SELECT COUNT(*) FILTER (WHERE status = 'active')::int AS "totalMembers",
            COUNT(*) FILTER (WHERE status <> 'archived')::int AS "nonArchivedMembers",
            COUNT(*) FILTER (WHERE status IN ('inactive', 'suspended'))::int AS "inactiveMembers",
            (SELECT COALESCE(SUM(sc.amount), 0) FROM share_contributions sc JOIN members am ON am.id = sc.member_id WHERE am.status = 'active') AS "totalShareCapital",
            COUNT(*) FILTER (WHERE membership_date >= DATE_TRUNC('month', ${SQL_TODAY})::date
                              AND membership_date < (DATE_TRUNC('month', ${SQL_TODAY}) + INTERVAL '1 month')::date
                              AND status = 'active')::int AS "newThisMonth",
            COUNT(*) FILTER (WHERE status = 'archived')::int AS "archivedMembers"
     FROM members`
  );
  const row = result.rows[0];
  return res.status(200).json({ success: true, data: { ...row, totalShareCapital: Number(row.totalShareCapital) } });
}

// Loyalty awards: every active member with the full years of membership
// completed on the award date (?asOf=YYYY-MM-DD, today if not given), longest
// membership first. Members who joined after that day are left out. The award
// date may be ahead, to prepare the awards for a coming general assembly.
// Each member also has their standing for the award: good standing means, in
// the 12 months up to the award date, attending at least ?minAttendance
// percent (75 if not given) of the activities they had to attend (a member
// with none is not held back by it) and paying loans on time (no payment that
// carried a late penalty, and no loan overdue now).
export async function getLoyaltyReport(req, res) {
  const asOf = cleanString(req.query.asOf, 10) || todayDateOnly();
  if (!isValidDateOnly(asOf)) throw badRequest('The award date must be a valid date (YYYY-MM-DD).');
  const minAttendance = req.query.minAttendance === undefined || req.query.minAttendance === '' ? LOYALTY_MIN_ATTENDANCE : Number(req.query.minAttendance);
  if (!Number.isInteger(minAttendance) || minAttendance < 0 || minAttendance > 100) throw badRequest('The attendance needed must be a whole percent from 0 to 100.');
  const result = await query(
    `SELECT m.id, m.member_number, TRIM(CONCAT_WS(' ', m.first_name, m.middle_name, m.last_name, m.suffix)) AS full_name,
            m.membership_date, m.barangay, m.municipality,
            EXTRACT(YEAR FROM age($1::date::timestamp, m.membership_date::timestamp))::int AS years,
            att.eligible, att.attended, late.payments AS late_payments, od.loans AS overdue_loans
     FROM members m
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS eligible, COUNT(*) FILTER (WHERE r.attendance_status IN ('present', 'late'))::int AS attended
       FROM activity_attendance r JOIN activities a ON a.id = r.activity_id
       WHERE r.member_id = m.id AND a.status = 'completed' AND a.attendance_finalized_at IS NOT NULL
         AND a.activity_date > ($1::date - INTERVAL '12 months') AND a.activity_date <= $1::date
     ) att ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS payments FROM loan_payments p JOIN loans l ON l.id = p.loan_id
       WHERE l.member_id = m.id AND p.penalty_paid > 0 AND p.payment_date > ($1::date - INTERVAL '12 months') AND p.payment_date <= $1::date
     ) late ON TRUE
     LEFT JOIN LATERAL (SELECT COUNT(*)::int AS loans FROM loans l WHERE l.member_id = m.id AND l.status = 'overdue') od ON TRUE
     WHERE m.status = 'active' AND m.membership_date <= $1::date
     ORDER BY m.membership_date ASC, m.id ASC`,
    [asOf]
  );
  return res.status(200).json({
    success: true,
    data: {
      asOf,
      minAttendance,
      members: result.rows.map((row) => ({
        id: Number(row.id),
        memberNumber: row.member_number || '',
        name: row.full_name || '',
        membershipDate: row.membership_date,
        years: Number(row.years),
        barangay: row.barangay || '',
        municipality: row.municipality || '',
        standing: loyaltyStanding({ eligible: row.eligible, attended: row.attended, latePayments: row.late_payments, overdueLoans: row.overdue_loans }, minAttendance),
      })),
    },
  });
}

export async function getMember(req, res) {
  const id = parseId(req.params.id, 'member ID');
  const result = await query(`${memberSelect} WHERE m.id = $1`, [id]);
  if (!result.rows[0]) throw notFound('Member not found.');
  const member = mapMember(result.rows[0]);
  member.shareDetails = await getShareDetails(null, id);
  return res.status(200).json({ success: true, data: member });
}

export async function downloadMemberDocument(req, res) {
  const id = req.params.id === undefined ? Number(req.user.member_id) : parseId(req.params.id, 'member ID');
  if (req.user.role !== 'ADMIN' && id !== Number(req.user.member_id)) throw notFound('Document not found.');
  const kind = req.params.kind;
  // signature-1 to signature-3: the specimen signatures, in the order they were signed.
  const signatureIndex = /^signature-[1-3]$/.test(kind) ? Number(kind.slice(-1)) : 0;
  if (!signatureIndex && !['id-document', 'rsbsa-document', 'photo', 'avatar'].includes(kind)) throw notFound('Document not found.');
  // "avatar": the picture the member chose for their account, else their 2x2 photo.
  const result = await query(
    `SELECT m.id_document_path, m.id_document_name, m.id_document_type, m.profile_photo, m.signature_paths,
            m.rsbsa_document_path, m.rsbsa_document_name, m.rsbsa_document_type,
            (SELECT u.profile_photo FROM users u WHERE u.member_id = m.id AND u.profile_photo IS NOT NULL ORDER BY u.id LIMIT 1) AS account_photo
     FROM members m WHERE m.id = $1`,
    [id]
  );
  const row = result.rows[0];
  if (kind === 'rsbsa-document') {
    if (!row?.rsbsa_document_path) throw notFound('Document not found.');
    const sentRsbsa = await sendStoredFile(res, { reference: row.rsbsa_document_path, mimeType: row.rsbsa_document_type, fileName: row.rsbsa_document_name || 'rsbsa-enrollment' });
    if (!sentRsbsa) throw notFound('The stored file could not be found.');
    return undefined;
  }
  const reference = signatureIndex ? row?.signature_paths?.[signatureIndex - 1]
    : kind === 'id-document' ? row?.id_document_path : kind === 'avatar' ? (row?.account_photo || row?.profile_photo) : row?.profile_photo;
  if (!reference) throw notFound('Document not found.');
  const sent = await sendStoredFile(res, {
    reference,
    mimeType: kind === 'id-document' ? row.id_document_type : photoMimeType(reference),
    fileName: kind === 'id-document' ? row.id_document_name : signatureIndex ? kind : 'profile-photo',
  });
  if (!sent) throw notFound('The stored file could not be found.');
  return undefined;
}

export async function getMyMemberData(req, res) {
  const memberId = Number(req.user?.member_id);
  if (!Number.isInteger(memberId) || memberId <= 0) throw notFound('No member record is linked to this account.');
  refreshLoanStatusesInBackground();

  const [memberResult, loansResult, shareDetails, paymentsResult, requestsResult, rentalsResult, savings] = await Promise.all([
    query(`${memberSelect} WHERE m.id = $1 AND m.status <> 'archived'`, [memberId]),
    query(`${loanSelect} WHERE l.member_id = $1 ORDER BY l.created_at DESC, l.id DESC`, [memberId]),
    getShareDetails(null, memberId),
    query(`${paymentSelect} WHERE l.member_id = $1 ORDER BY p.payment_date DESC, p.id DESC LIMIT 200`, [memberId]),
    query(`${requestSelect} WHERE r.member_id = $1 ORDER BY r.submitted_at DESC, r.id DESC LIMIT 100`, [memberId]),
    query(
      `SELECT r.id, r.machinery_id AS "machineryId", mc.name AS "machineryName", r.purpose, r.start_date AS "startDate", r.end_date AS "endDate",
              r.duration, r.rental_fee AS "rentalFee", r.notes, r.status, r.submitted_at AS "submittedAt", r.reviewed_at AS "reviewedAt",
              r.review_notes AS "reviewNotes", o.status AS "operationStatus"
       FROM rental_requests r
       JOIN machinery mc ON mc.id = r.machinery_id
       LEFT JOIN machinery_operations o ON o.rental_request_id = r.id
       WHERE r.member_id = $1 ORDER BY r.submitted_at DESC LIMIT 100`,
      [memberId]
    ),
    getSavingsDetails(null, memberId),
  ]);
  if (!memberResult.rows[0]) throw notFound('Linked member record not found.');
  // Payments for machinery work done for the member (per-service fees), each
  // with the balance of that service left after it and who recorded it.
  const machineryPayments = (await query(
    `SELECT p.id, p.amount, p.payment_date AS "paymentDate", p.notes, s.id AS "serviceId", s.service_type AS "serviceType",
            mc.name AS "machineryName", s.service_date AS "serviceDate", s.fee_amount AS "feeAmount",
            s.fee_amount - SUM(p.amount) OVER (PARTITION BY s.id ORDER BY p.payment_date, p.id) AS "balanceAfter",
            ${displayName('u')} AS "recordedBy", u.position AS "recordedByPosition"
     FROM machinery_service_payments p
     JOIN machinery_services s ON s.id = p.service_id
     JOIN machinery mc ON mc.id = s.machinery_id
     LEFT JOIN users u ON u.id = p.recorded_by
     WHERE s.member_id = $1
     ORDER BY p.payment_date DESC, p.id DESC LIMIT 200`,
    [memberId]
  )).rows;

  const member = mapMember(memberResult.rows[0]);
  return res.status(200).json({
    success: true,
    data: {
      member: { ...member, share_capital: shareDetails.total, shareDetails },
      loans: loansResult.rows,
      payments: paymentsResult.rows,
      loanRequests: requestsResult.rows,
      rentalRequests: rentalsResult.rows,
      machineryPayments,
      shareDetails,
      savings,
    },
  });
}

// Records a share-capital contribution. The member total is always
// recomputed from share_contributions, which is the source of truth.
function readContributionAmountAndDate(body) {
  const amountCents = parseMoneyInput(body?.amount);
  const contributionDate = cleanString(body?.contributionDate ?? body?.date, 10);
  if (amountCents === null) throw badRequest('Amount must be greater than zero with at most two decimals.');
  if (!isValidDateOnly(contributionDate)) throw badRequest('A valid contribution date (YYYY-MM-DD) is required.');
  if (contributionDate > todayDateOnly()) throw badRequest('Contribution date cannot be in the future.');
  return { amountCents, contributionDate };
}

async function recordContribution(req, memberId, body) {
  const { amountCents, contributionDate } = readContributionAmountAndDate(body);
  const paymentMethod = cleanString(body?.paymentMethod ?? '', 50) || null;
  const referenceNumber = optionalString(body?.referenceNumber ?? body?.reference, 100);
  const notes = cleanString(body?.notes, 1000);
  if (paymentMethod && !CONTRIBUTION_METHODS.includes(paymentMethod)) throw badRequest(`Payment method must be one of: ${CONTRIBUTION_METHODS.join(', ')}.`);

  return withTransaction((client) => insertShareContribution(client, req, memberId, { amountCents, contributionDate, paymentMethod, referenceNumber, notes }));
}

// Inserts one share-capital contribution inside the caller's transaction
// (also used by dues payments). The 10% limit is checked as for any contribution.
export async function insertShareContribution(client, req, memberId, { amountCents, contributionDate, paymentMethod, referenceNumber, notes }) {
  const member = (await client.query('SELECT id, member_number, status, membership_date FROM members WHERE id = $1 FOR UPDATE', [memberId])).rows[0];
  if (!member) throw notFound('Member not found.');
  if (member.status === 'archived') throw badRequest('Contributions cannot be recorded for a member whose membership is terminated.');
  if (referenceNumber) {
    const duplicate = await client.query('SELECT 1 FROM share_contributions WHERE member_id = $1 AND LOWER(reference_number) = LOWER($2)', [memberId, referenceNumber]);
    if (duplicate.rows[0]) throw conflict('A contribution with this reference number was already recorded for this member.');
  }
  const totalResult = await client.query('SELECT COALESCE(SUM(amount), 0) AS total FROM share_contributions WHERE member_id = $1', [memberId]);
  const currentCents = toCents(totalResult.rows[0].total);
  await lockShareCapital(client);
  const { totalCents, maxCents } = await shareCapitalLimit(client);
  const remainingCents = maxCents - currentCents;
  if (amountCents > remainingCents) {
    throw badRequest(`A member's share capital can't be more than ${SHARE_CAPITAL_PERCENT_CAP}% of the cooperative's total share capital (${pesosFromCents(totalCents)}), so every member can hold at most ${pesosFromCents(maxCents)}. This member has ${pesosFromCents(currentCents)}, so the most that can be added now is ${pesosFromCents(remainingCents)}.`);
  }
  const insert = await client.query(
    `INSERT INTO share_contributions (member_id, amount, contribution_date, payment_method, reference_number, notes, recorded_by)
     VALUES ($1, $2::numeric, $3, $4, $5, $6, $7)
     RETURNING id, member_id AS "memberId", amount, contribution_date AS date, payment_method AS "paymentMethod", reference_number AS reference, notes`,
    [memberId, centsToString(amountCents), contributionDate, paymentMethod, referenceNumber, notes, currentUserId(req)]
  );
  const newTotal = centsToString(currentCents + amountCents);
  await client.query('UPDATE members SET share_capital = $1::numeric, updated_at = NOW() WHERE id = $2', [newTotal, memberId]);
  await createAuditLog({
    client,
    user: req.user,
    action: 'SHARE_CONTRIBUTION_CREATED',
    module: 'Shares',
    entityType: 'share_contribution',
    entityId: String(insert.rows[0].id),
    description: `Recorded share contribution for member ${member.member_number || memberId}`,
    oldValues: { total: centsToString(currentCents) },
    newValues: { member_id: memberId, amount: centsToString(amountCents), capital_change: capitalChange(amountCents), total: newTotal, contribution_date: contributionDate, payment_method: paymentMethod, reference_number: referenceNumber },
    ...getRequestMeta(req),
  });
  await notifyMember(client, memberId, {
    type: 'savings_recorded',
    title: 'Share contribution recorded',
    message: `A contribution of PHP ${Number(centsToString(amountCents)).toLocaleString('en-PH', { minimumFractionDigits: 2 })} was recorded. Your total share capital is PHP ${Number(newTotal).toLocaleString('en-PH', { minimumFractionDigits: 2 })}.`,
    severity: 'success',
    link: '/member-profile',
    entityType: 'share_contribution',
    entityId: insert.rows[0].id,
    dedupeKey: `share-contribution-${insert.rows[0].id}`,
  });
  return { contribution: { ...insert.rows[0], amount: Number(insert.rows[0].amount) }, shareDetails: await getShareDetails(client, memberId) };
}

export async function addShareContribution(req, res) {
  const memberId = parseId(req.params.id, 'member ID');
  const result = await recordContribution(req, memberId, req.body);
  void emailMember(memberId, (recipient) => shareContributionEmail({ memberName: recipient.full_name, amount: result.contribution.amount, date: result.contribution.date, total: result.shareDetails.total, maximum: result.shareDetails.maximum }));
  return res.status(201).json({ success: true, data: result.shareDetails, contribution: result.contribution, message: 'Share contribution recorded.' });
}

// A contribution the office recorded (e.g. one saved twice when Save was
// clicked again on a slow connection) is corrected or deleted here. One that a
// meeting dues payment or a loan's Capital Build-Up recorded belongs to that
// record, so it stays as it is. Locks the member and the contribution.
async function lockEditableContribution(client, memberId, contributionId) {
  const member = (await client.query('SELECT id, member_number, status FROM members WHERE id = $1 FOR UPDATE', [memberId])).rows[0];
  if (!member) throw notFound('Member not found.');
  if (member.status === 'archived') throw badRequest('Contributions of a member whose membership is terminated cannot be changed.');
  const contribution = (await client.query(
    `SELECT id, amount, contribution_date, payment_method, reference_number, notes FROM share_contributions WHERE id = $1 AND member_id = $2 FOR UPDATE`,
    [contributionId, memberId]
  )).rows[0];
  if (!contribution) throw notFound('Share contribution not found. It may have been deleted already.');
  const link = (await client.query(
    `SELECT EXISTS (SELECT 1 FROM member_dues_payments WHERE share_contribution_id = $1) AS from_dues,
            (SELECT loan_number FROM loans WHERE capital_build_up_contribution_id = $1 LIMIT 1) AS loan_number`,
    [contributionId]
  )).rows[0];
  if (link.from_dues) throw conflict('This contribution was recorded with a meeting dues payment, so it cannot be changed or deleted here.');
  if (link.loan_number) throw conflict(`This contribution is the Capital Build-Up taken from loan ${link.loan_number}, so it cannot be changed or deleted here.`);
  return { member, contribution };
}

const contributionAudit = (row) => ({
  amount: centsToString(toCents(row.amount)), contribution_date: row.contribution_date, payment_method: row.payment_method, reference_number: row.reference_number, notes: row.notes,
});

const memberShareCents = async (client, memberId) => toCents((await client.query('SELECT COALESCE(SUM(amount), 0) AS total FROM share_contributions WHERE member_id = $1', [memberId])).rows[0].total);

// PUT /api/members/:id/share-contributions/:contributionId { amount, contributionDate, notes }
// A larger amount must still fit under the 10% limit; a smaller one always may.
export async function updateShareContribution(req, res) {
  const memberId = parseId(req.params.id, 'member ID');
  const contributionId = parseId(req.params.contributionId, 'contribution ID');
  const { amountCents, contributionDate } = readContributionAmountAndDate(req.body);
  const shareDetails = await withTransaction(async (client) => {
    const { member, contribution } = await lockEditableContribution(client, memberId, contributionId);
    const notes = req.body?.notes === undefined ? contribution.notes : cleanString(req.body.notes, 1000);
    const oldCents = toCents(contribution.amount);
    const currentCents = await memberShareCents(client, memberId);
    if (amountCents > oldCents) {
      await lockShareCapital(client);
      const { totalCents, maxCents } = await shareCapitalLimit(client);
      const roomCents = maxCents - currentCents;
      if (amountCents - oldCents > roomCents) {
        throw badRequest(`A member's share capital can't be more than ${SHARE_CAPITAL_PERCENT_CAP}% of the cooperative's total share capital (${pesosFromCents(totalCents)}), so every member can hold at most ${pesosFromCents(maxCents)}. This member has ${pesosFromCents(currentCents)}, so this contribution can be at most ${pesosFromCents(oldCents + Math.max(0, roomCents))}.`);
      }
    }
    await client.query(
      'UPDATE share_contributions SET amount = $2::numeric, contribution_date = $3, notes = $4, updated_at = NOW() WHERE id = $1',
      [contributionId, centsToString(amountCents), contributionDate, notes]
    );
    const newTotalCents = currentCents - oldCents + amountCents;
    await client.query('UPDATE members SET share_capital = $1::numeric, updated_at = NOW() WHERE id = $2', [centsToString(newTotalCents), memberId]);
    // The member's notification of this contribution shows the corrected amount.
    if (amountCents !== oldCents) {
      await client.query(
        `UPDATE notifications SET message = $2 WHERE entity_type = 'share_contribution' AND entity_id = $1`,
        [String(contributionId), `A contribution of ${pesosFromCents(amountCents)} was recorded. Your total share capital is ${pesosFromCents(newTotalCents)}.`]
      );
    }
    await createAuditLog({
      client,
      user: req.user,
      action: 'SHARE_CONTRIBUTION_UPDATED',
      module: 'Shares',
      entityType: 'share_contribution',
      entityId: String(contributionId),
      description: `Corrected a share contribution of member ${member.member_number || memberId}`,
      oldValues: { ...contributionAudit(contribution), total: centsToString(currentCents) },
      newValues: {
        member_id: memberId, amount: centsToString(amountCents), contribution_date: contributionDate, notes, total: centsToString(newTotalCents),
        ...(amountCents !== oldCents ? { capital_change: capitalChange(amountCents - oldCents) } : {}),
      },
      ...getRequestMeta(req),
    });
    return getShareDetails(client, memberId);
  });
  return res.status(200).json({ success: true, data: shareDetails, message: 'Share contribution updated.' });
}

// DELETE /api/members/:id/share-contributions/:contributionId: recorded by
// mistake, e.g. twice. The member's notification of it is removed too; the
// audit log keeps what it was.
export async function deleteShareContribution(req, res) {
  const memberId = parseId(req.params.id, 'member ID');
  const contributionId = parseId(req.params.contributionId, 'contribution ID');
  const shareDetails = await withTransaction(async (client) => {
    const { member, contribution } = await lockEditableContribution(client, memberId, contributionId);
    const oldTotalCents = await memberShareCents(client, memberId);
    await client.query('DELETE FROM share_contributions WHERE id = $1', [contributionId]);
    const newTotalCents = oldTotalCents - toCents(contribution.amount);
    await client.query('UPDATE members SET share_capital = $1::numeric, updated_at = NOW() WHERE id = $2', [centsToString(newTotalCents), memberId]);
    const removed = await client.query(`DELETE FROM notifications WHERE entity_type = 'share_contribution' AND entity_id = $1`, [String(contributionId)]);
    await createAuditLog({
      client,
      user: req.user,
      action: 'SHARE_CONTRIBUTION_DELETED',
      module: 'Shares',
      entityType: 'share_contribution',
      entityId: String(contributionId),
      description: `Deleted a share contribution of member ${member.member_number || memberId}`,
      oldValues: { ...contributionAudit(contribution), total: centsToString(oldTotalCents) },
      newValues: { member_id: memberId, capital_change: capitalChange(-toCents(contribution.amount)), total: centsToString(newTotalCents), notifications_removed: removed.rowCount },
      ...getRequestMeta(req),
    });
    return getShareDetails(client, memberId);
  });
  return res.status(200).json({ success: true, data: shareDetails, message: 'Share contribution deleted.' });
}

export const SAVINGS_METHODS = ['Cash', 'Deposit', 'GCash', 'Maya', 'Bank Transfer', 'Check', 'Other'];

const savingsMemberName = `TRIM(CONCAT_WS(' ', m.first_name, m.middle_name, m.last_name, m.suffix))`;
const savingsBalanceOf = (db, memberId) => db.query(`SELECT COALESCE(SUM(${signedSavings('st')}), 0) AS total FROM savings_transactions st WHERE st.member_id = $1`, [memberId]);

// The member's savings: deposits and withdrawals, newest first, each with the
// balance after it, and the balance now (deposits minus withdrawals).
async function getSavingsDetails(db, memberId) {
  const runner = db?.query ? db.query.bind(db) : query;
  const result = await runner(
    `SELECT * FROM (
       SELECT st.id, st.amount, ${savingsTypeLabel('st')} AS "type", st.transaction_date AS "date", st.payment_method AS "paymentMethod",
              st.reference_number AS "reference", st.notes, st.created_at AS "createdAt",
              ${displayName('u')} AS "recordedBy", u.position AS "recordedByPosition",
              SUM(${signedSavings('st')}) OVER (ORDER BY st.transaction_date, st.id) AS "balance"
       FROM savings_transactions st LEFT JOIN users u ON u.id = st.recorded_by WHERE st.member_id = $1
     ) t ORDER BY t."date" DESC, t.id DESC LIMIT 200`,
    [memberId]
  );
  const total = await runner(`SELECT COALESCE(SUM(${signedSavings('st')}), 0) AS total FROM savings_transactions st WHERE st.member_id = $1`, [memberId]);
  return { transactions: result.rows.map((row) => ({ ...row, amount: Number(row.amount), balance: Number(row.balance) })), total: Number(total.rows[0].total) };
}

// The most a withdrawal dated `date` can take out: the balance on that date,
// and every later balance, must stay at zero or more. Withdrawals are placed
// after the other entries of their day.
async function savingsAvailableOn(db, memberId, date) {
  const result = await db.query(
    `WITH running AS (
       SELECT st.transaction_date, SUM(${signedSavings('st')}) OVER (ORDER BY st.transaction_date, st.id) AS balance
       FROM savings_transactions st WHERE st.member_id = $1
     )
     SELECT LEAST(
       (SELECT COALESCE(SUM(${signedSavings('st')}), 0) FROM savings_transactions st WHERE st.member_id = $1 AND st.transaction_date <= $2),
       (SELECT MIN(balance) FROM running WHERE transaction_date > $2)
     ) AS available`,
    [memberId, date]
  );
  return result.rows[0].available;
}

// A member keeps at least PHP 500 in savings (the maintaining balance): a
// withdrawal never takes the balance below it. A terminated member's savings
// can be paid out in full.
const SAVINGS_MAINTAINING_CENTS = 50000;
const maintainingCentsFor = (status) => (status === 'archived' ? 0 : SAVINGS_MAINTAINING_CENTS);

const SAVINGS_KINDS = {
  deposit: { action: 'SAVINGS_DEPOSIT_CREATED', label: 'deposit', title: 'Savings deposit recorded', notification: 'savings_recorded' },
  withdrawal: { action: 'SAVINGS_WITHDRAWAL_CREATED', label: 'withdrawal', title: 'Savings withdrawal recorded', notification: 'savings_withdrawn' },
};
const pesos = (value) => `PHP ${Number(value).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`;

// Inserts one savings deposit or withdrawal inside the caller's transaction.
// Locking the member row keeps two entries for the same member from reading
// the same balance.
async function insertSavingsTransaction(client, req, { kind, memberId, amountCents, date, paymentMethod, reference, notes }) {
  const details = SAVINGS_KINDS[kind];
  const member = (await client.query('SELECT id, member_number, status FROM members WHERE id = $1 FOR UPDATE', [memberId])).rows[0];
  if (!member) throw notFound('Member not found.');
  if (kind === 'deposit' && member.status === 'archived') throw badRequest('Savings cannot be recorded for a member whose membership is terminated.');
  if (reference) {
    const duplicate = await client.query('SELECT 1 FROM savings_transactions WHERE member_id = $1 AND LOWER(reference_number) = LOWER($2)', [memberId, reference]);
    if (duplicate.rows[0]) throw conflict('A savings record with this reference number already exists for this member.');
  }
  const before = (await savingsBalanceOf(client, memberId)).rows[0].total;
  if (kind === 'withdrawal') {
    const keepCents = maintainingCentsFor(member.status);
    const keep = pesos(centsToString(keepCents));
    if (amountCents > toCents(before) - keepCents) {
      throw badRequest(keepCents
        ? `${keep} must stay in the member's savings. With a balance of ${pesos(before)}, the most that can be withdrawn is ${pesos(centsToString(Math.max(0, toCents(before) - keepCents)))}.`
        : `The withdrawal is more than the member's savings balance of ${pesos(before)}.`);
    }
    const available = await savingsAvailableOn(client, memberId, date);
    if (amountCents > toCents(available) - keepCents) throw badRequest(`On ${date} the member's savings balance was only ${pesos(available)}${keepCents ? `, and ${keep} must stay in savings` : ''}. Use a later date or a smaller amount.`);
  }
  const inserted = (await client.query(
    `INSERT INTO savings_transactions (member_id, transaction_type, amount, transaction_date, payment_method, reference_number, notes, recorded_by)
     VALUES ($1, $2, $3::numeric, $4, $5, $6, $7, $8)
     RETURNING id, member_id AS "memberId", amount, transaction_date AS date, payment_method AS "paymentMethod", reference_number AS reference, notes, created_at AS "createdAt"`,
    [memberId, kind, centsToString(amountCents), date, paymentMethod, reference, notes, currentUserId(req)]
  )).rows[0];
  const newTotal = centsToString(toCents(before) + (kind === 'withdrawal' ? -amountCents : amountCents));
  await createAuditLog({
    client,
    user: req.user,
    action: details.action,
    module: 'Savings',
    entityType: 'savings_transaction',
    entityId: String(inserted.id),
    description: `Recorded savings ${details.label} for member ${member.member_number || memberId}`,
    oldValues: { total_savings: before },
    newValues: { member_id: memberId, amount: centsToString(amountCents), capital_change: capitalChange(kind === 'withdrawal' ? -amountCents : amountCents), total_savings: newTotal, date, payment_method: paymentMethod, reference_number: reference },
    ...getRequestMeta(req),
  });
  await notifyMember(client, memberId, {
    type: details.notification,
    title: details.title,
    message: `A savings ${details.label} of ${pesos(centsToString(amountCents))} was recorded. Your total savings are ${pesos(newTotal)}.`,
    severity: 'success',
    link: '/member/savings',
    entityType: 'savings_transaction',
    entityId: inserted.id,
    dedupeKey: `savings-${inserted.id}`,
  });
  return { record: { ...inserted, amount: Number(inserted.amount), type: kind === 'withdrawal' ? 'Withdrawal' : 'Deposit', status: 'Completed' }, total: Number(newTotal) };
}

// Shared by the savings form and by OCR-posted savings forms.
export const insertSavingsDeposit = (client, req, input) => insertSavingsTransaction(client, req, { ...input, kind: 'deposit' });

function readSavingsInput(body, defaultMethod) {
  const memberId = parseId(body?.memberId, 'member');
  const amountCents = parseMoneyInput(body?.amount);
  const date = cleanString(body?.date ?? body?.transactionDate, 10);
  const paymentMethod = cleanString(body?.paymentMethod || defaultMethod, 50);
  const reference = optionalString(body?.reference ?? body?.referenceNumber, 100);
  const notes = cleanString(body?.notes, 1000);
  if (amountCents === null) throw badRequest('Amount must be greater than zero with at most two decimals.');
  if (!isValidDateOnly(date)) throw badRequest('A valid date (YYYY-MM-DD) is required.');
  if (date > todayDateOnly()) throw badRequest('Savings date cannot be in the future.');
  if (!SAVINGS_METHODS.includes(paymentMethod)) throw badRequest(`Payment method must be one of: ${SAVINGS_METHODS.join(', ')}.`);
  return { memberId, amountCents, date, paymentMethod, reference, notes };
}

// POST /api/members/savings  { memberId, amount, date, paymentMethod?, reference?, notes? }
// Savings deposits are a separate ledger from share capital (no PHP 20,000 cap).
export async function createSavingsRecord(req, res) {
  const input = readSavingsInput(req.body, 'Deposit');
  const result = await withTransaction((client) => insertSavingsDeposit(client, req, input));
  void emailMember(input.memberId, (recipient) => savingsDepositEmail({ memberName: recipient.full_name, amount: result.record.amount, date: input.date, reference: input.reference, total: result.total }));
  return res.status(201).json({ success: true, data: result.record, memberTotal: result.total, message: 'Savings recorded.' });
}

// POST /api/members/savings/withdrawals  { memberId, amount, date, paymentMethod?, reference?, notes? }
// Takes money out of the member's savings, leaving at least PHP 500 (all of
// it can go to a terminated member).
export async function createSavingsWithdrawal(req, res) {
  const input = readSavingsInput(req.body, 'Cash');
  const result = await withTransaction((client) => insertSavingsTransaction(client, req, { ...input, kind: 'withdrawal' }));
  void emailMember(input.memberId, (recipient) => savingsWithdrawalEmail({ memberName: recipient.full_name, amount: result.record.amount, date: input.date, reference: input.reference, total: result.total }));
  return res.status(201).json({ success: true, data: result.record, memberTotal: result.total, message: 'Withdrawal recorded.' });
}

// GET /api/members/savings/members?search=&page=&limit=
// Every member with savings entries (archived members left out), by name, with
// the balance, the deposits and withdrawals, and the last entry's date.
// search matches the name or the member ID.
export async function listSavingsMembers(req, res) {
  const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 25, maxLimit: 100 });
  const params = [];
  const conditions = [`m.status <> 'archived'`];
  const search = cleanString(req.query.search, 100);
  if (search) {
    params.push(`%${search}%`);
    const p = `$${params.length}`;
    conditions.push(`(${savingsMemberName} ILIKE ${p} OR CONCAT_WS(' ', m.first_name, m.last_name) ILIKE ${p} OR CONCAT_WS(', ', m.last_name, m.first_name) ILIKE ${p} OR m.member_number ILIKE ${p})`);
  }
  const from = `FROM members m JOIN (
      SELECT st.member_id, SUM(${signedSavings('st')}) AS balance,
             COALESCE(SUM(st.amount) FILTER (WHERE st.transaction_type = 'deposit'), 0) AS deposits,
             COALESCE(SUM(st.amount) FILTER (WHERE st.transaction_type = 'withdrawal'), 0) AS withdrawals,
             COUNT(*)::int AS entries, MAX(st.transaction_date) AS last_date
      FROM savings_transactions st GROUP BY st.member_id
    ) s ON s.member_id = m.id
    WHERE ${conditions.join(' AND ')}`;
  const [rows, count] = await Promise.all([
    query(
      `SELECT m.id, m.member_number AS "memberNumber", ${savingsMemberName} AS "memberName", s.balance, s.deposits, s.withdrawals,
              s.entries AS "transactions", s.last_date AS "lastTransactionDate"
       ${from} ORDER BY LOWER(m.last_name), LOWER(m.first_name), m.id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    ),
    query(`SELECT COUNT(*)::int AS total ${from}`, params),
  ]);
  const members = rows.rows.map((row) => ({
    id: Number(row.id), memberNumber: row.memberNumber || '—', memberName: row.memberName || 'Unknown Member',
    balance: Number(row.balance), deposits: Number(row.deposits), withdrawals: Number(row.withdrawals),
    transactions: row.transactions, lastTransactionDate: row.lastTransactionDate,
  }));
  return res.status(200).json({ success: true, data: members, pagination: paginationMeta(page, limit, count.rows[0].total) });
}

// GET /api/members/:id/savings?page=&limit=
// One member's savings history, newest first, with the balance after each entry.
export async function getMemberSavings(req, res) {
  const memberId = parseId(req.params.id, 'member ID');
  const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 25, maxLimit: 100 });
  const member = (await query(`SELECT m.id, m.member_number, ${savingsMemberName} AS name, m.status FROM members m WHERE m.id = $1`, [memberId])).rows[0];
  if (!member) throw notFound('Member not found.');
  const [rows, totals] = await Promise.all([
    query(
      `SELECT * FROM (
         SELECT st.id, ${savingsTypeLabel('st')} AS "type", st.amount, st.transaction_date AS "date", st.payment_method AS "paymentMethod",
                st.reference_number AS "reference", st.notes, st.created_at AS "createdAt", ${displayName('u')} AS "recordedBy",
                u.position AS "recordedByPosition",
                SUM(${signedSavings('st')}) OVER (ORDER BY st.transaction_date, st.id) AS "balance"
         FROM savings_transactions st LEFT JOIN users u ON u.id = st.recorded_by
         WHERE st.member_id = $1
       ) t ORDER BY t."date" DESC, t.id DESC LIMIT $2 OFFSET $3`,
      [memberId, limit, offset]
    ),
    query(
      `SELECT COUNT(*)::int AS entries, COALESCE(SUM(${signedSavings('st')}), 0) AS balance,
              COALESCE(SUM(st.amount) FILTER (WHERE st.transaction_type = 'deposit'), 0) AS deposits,
              COALESCE(SUM(st.amount) FILTER (WHERE st.transaction_type = 'withdrawal'), 0) AS withdrawals
       FROM savings_transactions st WHERE st.member_id = $1`,
      [memberId]
    ),
  ]);
  const t = totals.rows[0];
  // What must stay in savings, and so the most a withdrawal can take now.
  const keepCents = maintainingCentsFor(member.status);
  return res.status(200).json({
    success: true,
    member: { id: Number(member.id), memberNumber: member.member_number || '—', memberName: member.name, status: member.status },
    summary: {
      balance: Number(t.balance), deposits: Number(t.deposits), withdrawals: Number(t.withdrawals), transactions: t.entries,
      maintainingBalance: keepCents / 100, withdrawable: Number(centsToString(Math.max(0, toCents(t.balance) - keepCents))),
    },
    data: rows.rows.map((row) => ({
      id: Number(row.id), type: row.type, amount: Number(row.amount), balance: Number(row.balance), date: row.date,
      paymentMethod: row.paymentMethod || 'Not specified', reference: row.reference || `SAV-${row.id}`, notes: row.notes || '',
      recordedBy: row.recordedBy || null, recordedByPosition: row.recordedByPosition || null, createdAt: row.createdAt,
    })),
    pagination: paginationMeta(page, limit, t.entries),
  });
}

export async function listSavingsRecords(req, res) {
  const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 25, maxLimit: 100 });
  const params = [];
  const conditions = [`m.status <> 'archived'`];
  const search = cleanString(req.query.search, 100);
  if (search) {
    params.push(`%${search}%`);
    const p = `$${params.length}`;
    conditions.push(`(TRIM(CONCAT_WS(' ', m.first_name, m.middle_name, m.last_name)) ILIKE ${p} OR m.member_number ILIKE ${p} OR st.reference_number ILIKE ${p} OR st.notes ILIKE ${p})`);
  }
  if (req.query.memberId) { params.push(parseId(req.query.memberId, 'member ID')); conditions.push(`st.member_id = $${params.length}`); }
  if (req.query.date) {
    if (!isValidDateOnly(req.query.date)) throw badRequest('date must be YYYY-MM-DD.');
    params.push(req.query.date); conditions.push(`st.transaction_date = $${params.length}`);
  }
  const where = `WHERE ${conditions.join(' AND ')}`;
  const from = `FROM savings_transactions st INNER JOIN members m ON m.id = st.member_id`;
  const deposit = `st.transaction_type = 'deposit'`;
  // ?year= (the operation year) narrows the transactions listed only: the totals are balances and carry over.
  const period = parseYearFilter(req.query.year);
  const rowParams = period ? [...params, period.from, period.to] : params;
  const rowWhere = period ? `${where} AND st.transaction_date BETWEEN $${params.length + 1}::date AND $${params.length + 2}::date` : where;
  const [rows, totals] = await Promise.all([
    query(
      `SELECT st.id, st.member_id AS "memberId", ${savingsMemberName} AS "memberName",
              m.member_number AS "memberNumber", ${savingsTypeLabel('st')} AS "type", st.amount, st.transaction_date AS "date", st.payment_method AS "paymentMethod",
              st.reference_number AS "reference", st.notes, st.created_at AS "createdAt"
       ${from} ${rowWhere} ORDER BY st.transaction_date DESC, st.id DESC LIMIT $${rowParams.length + 1} OFFSET $${rowParams.length + 2}`,
      [...rowParams, limit, offset]
    ),
    // totalAmount is the savings balance (deposits minus withdrawals); today and
    // thisMonth are the deposits made then.
    query(
      `SELECT COUNT(*)::int AS total, COALESCE(SUM(${signedSavings('st')}), 0) AS amount, COUNT(DISTINCT st.member_id)::int AS members,
              COALESCE(SUM(st.amount) FILTER (WHERE ${deposit} AND st.transaction_date = ${SQL_TODAY}), 0) AS today,
              COALESCE(SUM(st.amount) FILTER (WHERE ${deposit} AND DATE_TRUNC('month', st.transaction_date) = DATE_TRUNC('month', ${SQL_TODAY})), 0) AS month,
              COALESCE(SUM(st.amount) FILTER (WHERE st.transaction_type = 'withdrawal'), 0) AS withdrawals
       ${from} ${where}`,
      params
    ),
  ]);
  const records = rows.rows.map((row) => ({
    id: Number(row.id),
    memberId: Number(row.memberId),
    memberName: row.memberName || 'Unknown Member',
    memberNumber: row.memberNumber || '—',
    date: row.date,
    amount: Number(row.amount),
    type: row.type,
    paymentMethod: row.paymentMethod || 'Not specified',
    reference: row.reference || `SAV-${row.id}`,
    notes: row.notes || '',
    status: 'Completed',
    createdAt: row.createdAt,
  }));
  const t = totals.rows[0];
  return res.status(200).json({
    success: true,
    data: records,
    summary: { totalAmount: Number(t.amount), totalRecords: t.total, members: t.members, today: Number(t.today), thisMonth: Number(t.month), withdrawals: Number(t.withdrawals) },
    pagination: paginationMeta(page, limit, t.total),
  });
}

async function findDuplicateMember(client, values, dateOfBirth, rsbsaNo, excludeId = null) {
  const duplicates = await client.query(
    `SELECT id, member_number FROM members
     WHERE ($4::bigint IS NULL OR id <> $4)
       AND (LOWER(email) = LOWER($1)
            OR (NULLIF(TRIM($2), '') IS NOT NULL AND LOWER(TRIM(rsbsa_no)) = LOWER(TRIM($2)))
            OR ($3::date IS NOT NULL AND date_of_birth = $3::date AND LOWER(first_name) = LOWER($5) AND LOWER(last_name) = LOWER($6)))
     LIMIT 1`,
    [values.email, rsbsaNo || '', dateOfBirth || null, excludeId, values.firstName, values.lastName]
  );
  return duplicates.rows[0] || null;
}

export function parseShareCapital(body, errors) {
  const shareCapitalCents = body.share_capital === undefined || body.share_capital === null || body.share_capital === '' ? 0 : parseMoneyInput(body.share_capital, { allowZero: true });
  if (shareCapitalCents === null) errors.push('Share capital must be a non-negative amount with up to two decimals.');
  // The 10% limit needs the cooperative's totals, so insertMemberRecord checks it.
  return shareCapitalCents;
}

// The next ACIFAC-YYYY-NNN membership number. The system always gives the
// number; registration takes an advisory lock first so it is never reused.
export async function nextMemberNumber(db) {
  const year = todayDateOnly().slice(0, 4);
  const numberResult = await db.query(
    `SELECT COALESCE(MAX(NULLIF(SPLIT_PART(member_number, '-', 3), '')::int), 0) + 1 AS next_number
     FROM members WHERE member_number ~ $1`,
    [`^ACIFAC-${year}-[0-9]+$`]
  );
  return `ACIFAC-${year}-${String(numberResult.rows[0].next_number).padStart(3, '0')}`;
}

// Inserts one validated member inside an open transaction and assigns the next
// ACIFAC-YYYY-NNN number. The advisory lock serialises numbering across requests.
export async function insertMemberRecord(client, req, { body, values, shareCapitalCents, idDocument = null, idDocumentRef = null, photoRef = null, signatureRefs = [], source = 'registration' }) {
  const duplicate = await findDuplicateMember(client, values, cleanString(body.date_of_birth, 10), cleanString(body.rsbsa_no, 100));
  if (duplicate) throw conflict(`This member appears to be already registered (${duplicate.member_number}). Check the email, RSBSA number, or name and birth date.`);
  // The initial share capital counts toward the 10% limit like any contribution.
  if (shareCapitalCents > 0) {
    await lockShareCapital(client);
    const { totalCents, maxCents } = await shareCapitalLimit(client);
    if (shareCapitalCents > maxCents) {
      throw badRequest(`A member's share capital can't be more than ${SHARE_CAPITAL_PERCENT_CAP}% of the cooperative's total share capital (${pesosFromCents(totalCents)}). A new member can start with at most ${pesosFromCents(maxCents)}.`);
    }
  }

  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['acifac-member-number']);
  const memberNumber = await nextMemberNumber(client);
  const insert = await client.query(
    `INSERT INTO members (member_number, first_name, middle_name, last_name, suffix, email, phone, address,
                          barangay, municipality, province, date_of_birth, gender, civil_status, education,
                          id_type, id_number, rsbsa_no, livelihood, farm_area_ha, corn_area_ha, palay_area_ha,
                          yearly_income, spouse_name, spouse_age, spouse_contact, children, emergency_contact,
                          id_document_path, id_document_name, id_document_type, id_document_size, membership_date,
                          share_capital, status, profile_photo, additional_info, signature_paths, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
             $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34::numeric, $35, $36, $37::jsonb, $38::text[], NOW())
     RETURNING id`,
    [memberNumber, values.firstName, optionalString(body.middle_name, 100), values.lastName, optionalString(body.suffix, 20), values.email,
      values.phone, values.address, optionalString(body.barangay, 150), optionalString(body.municipality, 150), optionalString(body.province, 150),
      optionalString(body.date_of_birth, 10), optionalString(body.gender, 30), optionalString(body.civil_status, 30), optionalString(body.education, 50), optionalString(body.id_type, 50),
      optionalString(body.id_number, 100), optionalString(body.rsbsa_no, 100), optionalString(body.livelihood, 255), numericOrNull(body.farm_area_ha),
      numericOrNull(body.corn_area_ha), numericOrNull(body.palay_area_ha), numericOrNull(body.yearly_income),
      optionalString(body.spouse_name, 200), numericOrNull(body.spouse_age), optionalString(body.spouse_contact, 30), optionalString(body.children, 2000),
      optionalString(body.emergency_contact, 255), idDocumentRef, idDocument ? safeOriginalName(idDocument.originalname) : null, idDocument?.mimetype ?? null, idDocument?.size ?? null,
      values.membershipDate, centsToString(shareCapitalCents), values.status, photoRef, JSON.stringify(readAdditionalInfo(body.additional_info)), signatureRefs]
  );
  const id = insert.rows[0].id;
  if (shareCapitalCents > 0) {
    await client.query(
      `INSERT INTO share_contributions (member_id, amount, contribution_date, payment_method, reference_number, notes, recorded_by)
       VALUES ($1, $2::numeric, $3, 'Initial', $4, 'Initial share capital recorded with member registration.', $5)`,
      [id, centsToString(shareCapitalCents), values.membershipDate, `INITIAL-${memberNumber}`, currentUserId(req)]
    );
  }
  await createAuditLog({
    client,
    user: req.user,
    action: 'MEMBER_CREATED',
    module: 'Members',
    entityType: 'member',
    entityId: String(id),
    description: source === 'import' ? `Imported member ${memberNumber}` : `Created member ${memberNumber}`,
    newValues: { member_number: memberNumber, name: `${values.firstName} ${values.lastName}`, share_capital: centsToString(shareCapitalCents), source },
    ...getRequestMeta(req),
  });
  return { id, memberNumber };
}

export async function createMember(req, res) {
  const body = req.body || {};
  const idDocument = req.files?.idDocument?.[0] || null;
  const profilePhoto = req.files?.profilePhoto?.[0] || null;
  const signatures = req.files?.signatures || [];
  // Optional: a picture or scan of the RSBSA Enrollment Client's Copy.
  const rsbsaDocument = req.files?.rsbsaDocument?.[0] || null;
  const { errors, values } = validateMemberInput(body);
  const shareCapitalCents = parseShareCapital(body, errors);
  if (errors.length) throw badRequest(errors[0], errors);
  if (idDocument) assertValidUpload(idDocument, MEMBER_FILE_TYPES, 'ID document');
  if (profilePhoto) assertValidUpload(profilePhoto, IMAGE_TYPES, 'profile photo');
  if (rsbsaDocument) assertValidUpload(rsbsaDocument, MEMBER_FILE_TYPES, 'RSBSA enrollment copy');
  signatures.forEach((signature) => assertValidUpload(signature, IMAGE_TYPES, 'signature'));
  // The valid ID (optional): a back-to-back copy with the applicant's 3 specimen
  // signatures. It is stored as submitted; AI does not read it (the office checks it).

  // Upload first; if the database transaction fails the files are removed again.
  const folder = `members/${todayDateOnly().slice(0, 7)}`;
  const idDocumentRef = idDocument ? await uploadFile({ bucket: BUCKETS.memberDocuments, folder, file: idDocument }) : null;
  const photoRef = profilePhoto ? await uploadFile({ bucket: BUCKETS.memberPhotos, folder, file: profilePhoto }) : null;
  const signatureRefs = [];
  let rsbsaRef = null;

  try {
    for (const signature of signatures) signatureRefs.push(await uploadFile({ bucket: BUCKETS.memberDocuments, folder, file: signature }));
    if (rsbsaDocument) rsbsaRef = await uploadFile({ bucket: BUCKETS.memberDocuments, folder, file: rsbsaDocument });
    const { id: memberId } = await withTransaction(async (client) => {
      const inserted = await insertMemberRecord(client, req, { body, values, shareCapitalCents, idDocument, idDocumentRef, photoRef, signatureRefs });
      if (rsbsaRef) {
        await client.query(
          'UPDATE members SET rsbsa_document_path = $2, rsbsa_document_name = $3, rsbsa_document_type = $4, rsbsa_document_size = $5 WHERE id = $1',
          [inserted.id, rsbsaRef, safeOriginalName(rsbsaDocument.originalname), rsbsaDocument.mimetype, rsbsaDocument.size]
        );
      }
      return inserted;
    });
    const created = await query(`${memberSelect} WHERE m.id = $1`, [memberId]);
    void emailMember(memberId, welcomeMemberEmail({ memberName: created.rows[0].full_name, memberNumber: created.rows[0].member_number, membershipDate: created.rows[0].membership_date }));
    return res.status(201).json({ success: true, data: mapMember(created.rows[0]), message: 'Member created successfully.' });
  } catch (error) {
    if (idDocumentRef) await removeFile(idDocumentRef);
    if (photoRef) await removeFile(photoRef);
    if (rsbsaRef) await removeFile(rsbsaRef);
    for (const reference of signatureRefs) await removeFile(reference);
    throw error;
  }
}

export const MEMBER_IMPORT_MAX_ROWS = 200;

// Bulk registration from a spreadsheet parsed in the browser. Each row is saved
// on its own savepoint, so one bad row is reported without losing the others.
// ID documents are not part of an import; they can be attached later.
export async function importMembers(req, res) {
  const rows = req.body?.rows;
  if (!Array.isArray(rows) || rows.length === 0) throw badRequest('No member rows were provided.');
  if (rows.length > MEMBER_IMPORT_MAX_ROWS) throw badRequest(`Import at most ${MEMBER_IMPORT_MAX_ROWS} members per request.`);

  const results = await withTransaction(async (client) => {
    const outcome = [];
    for (const [index, raw] of rows.entries()) {
      const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
      const rowNumber = Number.isInteger(body.row_number) ? body.row_number : index + 1;
      if (!body.membership_date) body.membership_date = todayDateOnly();
      const { errors, values } = validateMemberInput(body);
      const shareCapitalCents = parseShareCapital(body, errors);
      if (errors.length) {
        outcome.push({ row: rowNumber, success: false, errors });
        continue;
      }
      await client.query('SAVEPOINT member_import_row');
      try {
        const { id, memberNumber } = await insertMemberRecord(client, req, { body, values, shareCapitalCents, source: 'import' });
        await client.query('RELEASE SAVEPOINT member_import_row');
        outcome.push({ row: rowNumber, success: true, id: Number(id), memberNumber, name: `${values.firstName} ${values.lastName}` });
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT member_import_row');
        const message = error instanceof AppError ? error.message
          : error?.code === '23505' ? 'A member with this email already exists.'
          : error?.code?.startsWith?.('22') ? 'One of the values has an invalid format.'
          : null;
        if (!message) throw error;
        outcome.push({ row: rowNumber, success: false, errors: [message] });
      }
    }
    return outcome;
  });

  const imported = results.filter((row) => row.success).length;
  // Always 200: a partly failed import is a normal outcome reported per row.
  return res.status(200).json({
    success: true,
    message: `${imported} of ${rows.length} member(s) imported.`,
    data: { imported, failed: rows.length - imported, results },
  });
}

export async function updateMember(req, res) {
  const id = parseId(req.params.id, 'member ID');
  const body = req.body || {};
  const { errors, values } = validateMemberInput(body, { checkAge: false });
  if (errors.length) throw badRequest(errors[0], errors);

  const updated = await withTransaction(async (client) => {
    const before = (await client.query(`${memberSelect} WHERE m.id = $1 FOR UPDATE OF m`, [id])).rows[0];
    if (!before) throw notFound('Member not found.');
    if (before.status === 'archived') throw badRequest('Restore this member before editing.');
    // The age limit is checked again only when the birthday or the membership date changes.
    const birthDate = cleanString(body.date_of_birth, 10);
    if (birthDate && (birthDate !== before.date_of_birth || values.membershipDate !== before.membership_date)) {
      const ageError = membershipAgeError(birthDate, values.membershipDate);
      if (ageError) throw badRequest(ageError);
    }
    const duplicate = await findDuplicateMember(client, values, cleanString(body.date_of_birth, 10), cleanString(body.rsbsa_no, 100), id);
    if (duplicate) throw conflict(`Another member (${duplicate.member_number}) already uses this email, RSBSA number, or name and birth date.`);
    await client.query(
      `UPDATE members SET first_name = $1, middle_name = $2, last_name = $3, suffix = $4, email = $5, phone = $6,
                          address = $7, barangay = $8, municipality = $9, province = $10, date_of_birth = $11,
                          gender = $12, civil_status = $13, education = $14, id_type = $15, id_number = $16,
                          rsbsa_no = $17, livelihood = $18, farm_area_ha = $19, corn_area_ha = $20,
                          palay_area_ha = $21, yearly_income = $22, spouse_name = $23, spouse_age = $24,
                          spouse_contact = $25, children = $26, emergency_contact = $27, membership_date = $28,
                          share_capital = COALESCE((SELECT SUM(amount) FROM share_contributions WHERE member_id = $30), 0),
                          status = $29, additional_info = COALESCE($31::jsonb, additional_info), updated_at = NOW()
       WHERE id = $30`,
      [values.firstName, optionalString(body.middle_name, 100), values.lastName, optionalString(body.suffix, 20), values.email, values.phone,
        values.address, optionalString(body.barangay, 150), optionalString(body.municipality, 150), optionalString(body.province, 150), optionalString(body.date_of_birth, 10),
        optionalString(body.gender, 30), optionalString(body.civil_status, 30), optionalString(body.education, 50), optionalString(body.id_type, 50), optionalString(body.id_number, 100),
        optionalString(body.rsbsa_no, 100), optionalString(body.livelihood, 255), numericOrNull(body.farm_area_ha), numericOrNull(body.corn_area_ha),
        numericOrNull(body.palay_area_ha), numericOrNull(body.yearly_income), optionalString(body.spouse_name, 200), numericOrNull(body.spouse_age),
        optionalString(body.spouse_contact, 30), optionalString(body.children, 2000), optionalString(body.emergency_contact, 255), values.membershipDate,
        values.status, id, body.additional_info === undefined ? null : JSON.stringify(readAdditionalInfo(body.additional_info))]
    );
    const after = (await client.query(`${memberSelect} WHERE m.id = $1`, [id])).rows[0];
    await createAuditLog({ client, user: req.user, action: 'MEMBER_UPDATED', module: 'Members', entityType: 'member', entityId: String(id), description: `Updated member ${after.member_number}`, oldValues: before, newValues: after, ...getRequestMeta(req) });
    return after;
  });
  return res.status(200).json({ success: true, data: mapMember(updated), message: 'Member updated successfully.' });
}

// Edit Member: replaces the 2x2 photo, the valid ID and/or single specimen
// signatures (signature1..signature3). Files not sent are kept. New files are
// stored first; the old ones are deleted only after the database is updated.
export async function replaceMemberDocuments(req, res) {
  const id = parseId(req.params.id, 'member ID');
  const idDocument = req.files?.idDocument?.[0] || null;
  const profilePhoto = req.files?.profilePhoto?.[0] || null;
  const signatures = [1, 2, 3].map((number) => req.files?.[`signature${number}`]?.[0] || null);
  const rsbsaDocument = req.files?.rsbsaDocument?.[0] || null;
  if (!idDocument && !profilePhoto && !rsbsaDocument && !signatures.some(Boolean)) throw badRequest('No files were provided.');
  if (idDocument) assertValidUpload(idDocument, MEMBER_FILE_TYPES, 'ID document');
  if (profilePhoto) assertValidUpload(profilePhoto, IMAGE_TYPES, 'profile photo');
  if (rsbsaDocument) assertValidUpload(rsbsaDocument, MEMBER_FILE_TYPES, 'RSBSA enrollment copy');
  signatures.forEach((signature) => { if (signature) assertValidUpload(signature, IMAGE_TYPES, 'signature'); });

  const folder = `members/${todayDateOnly().slice(0, 7)}`;
  const stored = [];
  const store = async (bucket, file) => {
    const reference = await uploadFile({ bucket, folder, file });
    stored.push(reference);
    return reference;
  };

  const replaced = [];
  let updated;
  try {
    const idDocumentRef = idDocument ? await store(BUCKETS.memberDocuments, idDocument) : null;
    const photoRef = profilePhoto ? await store(BUCKETS.memberPhotos, profilePhoto) : null;
    const rsbsaRef = rsbsaDocument ? await store(BUCKETS.memberDocuments, rsbsaDocument) : null;
    const signatureRefs = [];
    for (const signature of signatures) signatureRefs.push(signature ? await store(BUCKETS.memberDocuments, signature) : null);

    updated = await withTransaction(async (client) => {
      const before = (await client.query('SELECT id, member_number, status, id_document_path, profile_photo, signature_paths, rsbsa_document_path FROM members WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!before) throw notFound('Member not found.');
      if (before.status === 'archived') throw badRequest('Restore this member before editing.');
      const paths = [...(before.signature_paths || [])];
      signatureRefs.forEach((reference, index) => {
        if (!reference) return;
        if (paths[index]) replaced.push(paths[index]);
        paths[index] = reference;
      });
      // A member with fewer than three signatures gets the new ones in order, without gaps.
      const signaturePaths = paths.filter(Boolean);
      // An ID or 2x2 picture that came with an OCR scan is also the scan's file; the scan keeps it.
      const scanFile = async (reference) => (await client.query(
        'SELECT 1 FROM document_scans WHERE stored_file_path = $1 OR id_document_path = $1 OR photo_path = $1 LIMIT 1', [reference]
      )).rowCount > 0;
      if (idDocumentRef && before.id_document_path && !(await scanFile(before.id_document_path))) replaced.push(before.id_document_path);
      if (photoRef && before.profile_photo && !(await scanFile(before.profile_photo))) replaced.push(before.profile_photo);
      await client.query(
        `UPDATE members SET id_document_path = COALESCE($2, id_document_path),
                            id_document_name = CASE WHEN $2::text IS NULL THEN id_document_name ELSE $3 END,
                            id_document_type = CASE WHEN $2::text IS NULL THEN id_document_type ELSE $4 END,
                            id_document_size = CASE WHEN $2::text IS NULL THEN id_document_size ELSE $5::integer END,
                            profile_photo = COALESCE($6, profile_photo), signature_paths = $7::text[], updated_at = NOW()
         WHERE id = $1`,
        [id, idDocumentRef, idDocument ? safeOriginalName(idDocument.originalname) : null, idDocument?.mimetype ?? null, idDocument?.size ?? null, photoRef, signaturePaths]
      );
      if (rsbsaRef) {
        if (before.rsbsa_document_path) replaced.push(before.rsbsa_document_path);
        await client.query(
          'UPDATE members SET rsbsa_document_path = $2, rsbsa_document_name = $3, rsbsa_document_type = $4, rsbsa_document_size = $5, updated_at = NOW() WHERE id = $1',
          [id, rsbsaRef, safeOriginalName(rsbsaDocument.originalname), rsbsaDocument.mimetype, rsbsaDocument.size]
        );
      }
      const changed = [idDocument && 'valid ID', profilePhoto && '2x2 photo', rsbsaDocument && 'RSBSA enrollment copy',...signatures.map((signature, index) => signature && `signature ${index + 1}`)].filter(Boolean);
      await createAuditLog({ client, user: req.user, action: 'MEMBER_DOCUMENTS_UPDATED', module: 'Members', entityType: 'member', entityId: String(id), description: `Replaced ${changed.join(', ')} of member ${before.member_number}`, ...getRequestMeta(req) });
      return (await client.query(`${memberSelect} WHERE m.id = $1`, [id])).rows[0];
    });
  } catch (error) {
    for (const reference of stored) await removeFile(reference);
    throw error;
  }
  for (const reference of replaced) await removeFile(reference).catch(() => {});
  return res.status(200).json({ success: true, data: mapMember(updated), message: 'Member documents updated.' });
}

// Termination of membership under the by-laws (RA 9520, Art. 30): automatic
// (death or insanity), voluntary (withdrawal on 60 days' notice), or
// involuntary (majority vote of the Board of Directors for one of the causes).
export const TERMINATION_TYPES = ['automatic', 'voluntary', 'involuntary'];
export const INVOLUNTARY_CAUSES = ['noPatronage', 'failedObligations', 'violatedBylaws', 'injuriousAct'];

function readTermination(body) {
  const type = cleanString(body?.terminationType, 20);
  if (!TERMINATION_TYPES.includes(type)) throw badRequest('Choose the kind of termination: automatic, voluntary or involuntary.');
  if (type !== 'involuntary') return { type };
  const cause = cleanString(body?.cause, 40);
  if (!INVOLUNTARY_CAUSES.includes(cause)) throw badRequest('Choose the cause of the involuntary termination.');
  return { type, cause };
}

const TERMINATION_LABELS = { automatic: 'automatic termination', voluntary: 'resignation', involuntary: 'involuntary termination' };

// Terminating a member moves them to the terminated (archived) list. The kind
// of termination, its cause and date are kept with the member, and the date
// is the Separation date on their membership form. Restoring clears both.
// The member is told either way (notification, phone and email).
async function changeArchiveState(req, res, archive) {
  const id = parseId(req.params.id, 'member ID');
  const termination = archive ? { ...readTermination(req.body), date: todayDateOnly() } : null;
  const member = await withTransaction(async (client) => {
    const before = (await client.query(`SELECT id, member_number, status, archived_at, additional_info FROM members WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!before) throw notFound('Member not found.');
    if (archive && before.status === 'archived') throw conflict('Membership is already terminated.');
    if (!archive && before.status !== 'archived') throw conflict('Membership is not terminated.');
    const { termination: previous, separationDate: _separation, ...info } = before.additional_info || {};
    const blocked = archive ? null : restoreBlockedReason(previous);
    if (blocked) throw conflict(blocked);
    const result = archive
      ? await client.query(
        `UPDATE members SET status = 'archived', archived_at = NOW(), archived_by = $1, additional_info = $3::jsonb, updated_at = NOW()
         WHERE id = $2 RETURNING id, member_number, status, archived_at, archived_by`,
        [currentUserId(req), id, JSON.stringify({ ...info, separationDate: termination.date, termination })]
      )
      : await client.query(
        `UPDATE members SET status = 'active', archived_at = NULL, archived_by = NULL, additional_info = $2::jsonb, updated_at = NOW()
         WHERE id = $1 RETURNING id, member_number, status`,
        [id, JSON.stringify(info)]
      );
    const row = result.rows[0];
    await createAuditLog({
      client,
      user: req.user,
      action: archive ? 'MEMBER_ARCHIVED' : 'MEMBER_RESTORED',
      module: 'Members',
      entityType: 'member',
      entityId: String(id),
      description: archive ? `Terminated the membership of ${row.member_number} (${termination.type})` : `Restored member ${row.member_number}`,
      oldValues: { status: before.status, archived_at: before.archived_at, termination: previous ?? null },
      newValues: { status: row.status, archived_at: row.archived_at ?? null, archived_by: row.archived_by ?? null, termination },
      ...getRequestMeta(req),
    });
    const kind = archive ? TERMINATION_LABELS[termination.type] : null;
    await notifyMember(client, id, archive
      ? {
        type: 'membership_terminated', title: 'Membership terminated', severity: 'warning', link: '/member-profile',
        message: `Your ACIFAC membership (${row.member_number}) was terminated on ${formatDateOnly(termination.date)} (${kind}). For your share capital and savings, please visit the ACIFAC office.`,
        entityType: 'member', entityId: id, dedupeKey: `membership-terminated-${id}-${Date.now()}`,
      }
      : {
        type: 'membership_restored', title: 'Membership restored', severity: 'success', link: '/member-profile',
        message: `Your ACIFAC membership (${row.member_number}) was restored. You are an active member again.`,
        entityType: 'member', entityId: id, dedupeKey: `membership-restored-${id}-${Date.now()}`,
      });
    return { ...row, termination, kind };
  });
  void emailMember(id, (recipient) => (archive
    ? membershipTerminatedEmail({ memberName: recipient.full_name, memberNumber: member.member_number, kind: member.kind, date: member.termination.date })
    : membershipRestoredEmail({ memberName: recipient.full_name, memberNumber: member.member_number })), { includeTerminated: true });
  const { kind: _kind, ...data } = member;
  return res.status(200).json({ success: true, message: archive ? 'Membership terminated.' : 'Member restored successfully.', data });
}

export const archiveMember = (req, res) => changeArchiveState(req, res, true);
export const restoreMember = (req, res) => changeArchiveState(req, res, false);
