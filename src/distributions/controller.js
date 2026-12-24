// Patronage & Dividends: the office enters, per member and year, the member's
// total and the total of all members; the pool comes from the Cash Ledger (35%
// of the year's overall income, receipts minus disbursements, for each kind) and the member's amount is
// pool / all members' total x member's total. See sql/084_member_distributions.sql.
import { query, withTransaction } from '../config/db.js';
import { createAuditLog } from '../utils/audit.js';
import { todayDateOnly } from '../utils/dates.js';
import { badRequest, currentUserId, getRequestMeta, notFound, parseId } from '../utils/http.js';
import { centsToString, parseMoneyInput, toCents } from '../utils/money.js';
import { recorderName } from '../utils/people.js';
import { centsToNumber } from '../services/netIncome.js';
import { ledgerIncomeCents } from '../cashLedger/income.js';
import { computeDividend } from '../services/dividends.js';
import { KINDS, memberDistribution } from './calculate.js';

const MAX_PESOS = 999999999;
const MEMBER_NAME = `TRIM(CONCAT_WS(' ', m.first_name, m.middle_name, m.last_name, m.suffix))`;
const pesoText = (cents) => `PHP ${Number(centsToString(cents)).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const thisYear = () => Number(todayDateOnly().slice(0, 4));

function kindOf(req) {
  const kind = String(req.params.kind || '');
  if (!Object.hasOwn(KINDS, kind)) throw badRequest('Unknown kind. Use patronage or dividends.');
  return kind;
}

function parseYear(value) {
  const latest = thisYear();
  const year = value === undefined || value === '' ? latest : Number(value);
  if (!Number.isInteger(year) || year < 2000 || year > latest) throw badRequest(`Choose a year from 2000 to ${latest}.`);
  return year;
}

function parseTotals(body = {}, { needMember = true } = {}) {
  const allCents = parseMoneyInput(body.allMembersTotal, { max: MAX_PESOS });
  if (allCents === null) throw badRequest('Enter the total of all members: an amount more than 0, with at most 2 decimals.');
  if (!needMember) return { allCents };
  const memberCents = parseMoneyInput(body.memberTotal, { allowZero: true, max: MAX_PESOS });
  if (memberCents === null) throw badRequest("Enter this member's total: an amount of 0 or more, with at most 2 decimals.");
  if (memberCents > allCents) throw badRequest("This member's total cannot be more than the total of all members.");
  return { allCents, memberCents };
}

/**
 * The year's overall income from the Cash Ledger (receipts minus disbursements
 * of that ledger year) and the two pools (35% each) taken from it now, in
 * centavos. A year not in the ledger has no income, so both pools are 0.
 */
export async function systemPools(year) {
  const today = todayDateOnly();
  const yearComplete = year < Number(today.slice(0, 4));
  const from = `${year}-01-01`;
  const asOf = yearComplete ? `${year}-12-31` : today;
  const ledger = await ledgerIncomeCents(year);
  const result = computeDividend({ netIncomeCents: ledger.net, memberShareCents: 0, totalShareCents: 0 });
  return {
    from, asOf, yearComplete, netIncome: ledger.net,
    ledger: { exists: ledger.exists, receipts: ledger.receipts, disbursements: ledger.disbursements },
    pools: { patronage: result.patronageRefundPool, dividends: result.dividendPool },
  };
}

// A member's total can never be more than the total of all members: the
// largest total of the other members already saved for that kind and year.
async function checkLargestOther(client, kind, year, memberId, allCents) {
  const largest = (await client.query(
    `SELECT d.member_total AS total, ${MEMBER_NAME} AS name FROM member_distributions d JOIN members m ON m.id = d.member_id
     WHERE d.kind = $1 AND d.year = $2 AND d.member_id <> $3 ORDER BY d.member_total DESC LIMIT 1`,
    [kind, year, memberId ?? 0]
  )).rows[0];
  if (largest && toCents(largest.total) > allCents) {
    throw badRequest(`${largest.name}'s total for ${KINDS[kind].label.toLowerCase()} ${year} is ${pesoText(toCents(largest.total))}, more than this total of all members. Enter a total of all members of at least that amount.`);
  }
}

const describeYear = (row) => {
  if (!row) return null;
  const pool = toCents(row.pool);
  const all = toCents(row.allMembersTotal);
  return { pool: centsToNumber(pool), allMembersTotal: centsToNumber(all), rate: memberDistribution({ poolCents: pool, allMembersCents: all, memberCents: 0 }).rate, updatedBy: row.updatedBy, updatedAt: row.updatedAt };
};

const describeMember = (row, yearRow) => {
  const memberCents = toCents(row.memberTotal);
  const { rate, amountCents } = memberDistribution({ poolCents: toCents(yearRow.pool), allMembersCents: toCents(yearRow.allMembersTotal), memberCents });
  return { memberTotal: centsToNumber(memberCents), rate, amount: centsToNumber(amountCents), amountCents, updatedBy: row.updatedBy, updatedAt: row.updatedAt };
};
const withoutCents = ({ amountCents, ...rest }) => rest;

const YEAR_SELECT = `SELECT kind, year, system_pool AS pool, all_members_total AS "allMembersTotal", updated_by_name AS "updatedBy", updated_at AS "updatedAt" FROM member_distribution_years`;

// GET /api/distributions?year=YYYY (admins)
// The year's pools from the system, the figures saved for each kind, and every
// member with a patronage refund or dividends that year, by name.
export async function getDistributions(req, res) {
  const year = parseYear(req.query.year);
  const [system, years, rows] = await Promise.all([
    systemPools(year),
    query(`${YEAR_SELECT} WHERE year = $1`, [year]),
    query(
      `SELECT d.kind, d.member_id AS "memberId", m.member_number AS "memberNumber", ${MEMBER_NAME} AS name, m.status,
              d.member_total AS "memberTotal", d.updated_by_name AS "updatedBy", d.updated_at AS "updatedAt"
       FROM member_distributions d JOIN members m ON m.id = d.member_id
       WHERE d.year = $1 ORDER BY m.last_name, m.first_name, d.member_id`,
      [year]
    ),
  ]);
  const yearRows = Object.fromEntries(years.rows.map((row) => [row.kind, row]));
  const members = new Map();
  const totals = { patronage: 0, dividends: 0 };
  const counts = { patronage: 0, dividends: 0 };
  for (const row of rows.rows) {
    const yearRow = yearRows[row.kind];
    if (!yearRow) continue;
    const entry = members.get(row.memberId) ?? { memberId: row.memberId, memberNumber: row.memberNumber, name: row.name, status: row.status, patronage: null, dividends: null };
    const described = describeMember(row, yearRow);
    entry[row.kind] = withoutCents(described);
    totals[row.kind] += described.amountCents;
    counts[row.kind] += 1;
    members.set(row.memberId, entry);
  }
  res.json({
    success: true,
    data: {
      year, from: system.from, asOf: system.asOf, yearComplete: system.yearComplete, netIncome: centsToNumber(system.netIncome),
      // Where the net income comes from: the Cash Ledger year (exists false when the ledger has no such year).
      ledger: { exists: system.ledger.exists, receipts: centsToNumber(system.ledger.receipts), disbursements: centsToNumber(system.ledger.disbursements) },
      kinds: Object.fromEntries(Object.entries(KINDS).map(([kind, { label, percent }]) => [kind, {
        label, percent,
        systemPool: centsToNumber(system.pools[kind]),
        saved: describeYear(yearRows[kind]),
        members: counts[kind],
        totalAmount: centsToNumber(totals[kind]),
      }])),
      members: [...members.values()],
    },
  });
}

// PUT /api/distributions/:kind/:year/members/:memberId (admins)
// Body { allMembersTotal, memberTotal }. Saves the member's total and the
// year's total of all members, and takes the pool from the system again.
export async function saveMemberDistribution(req, res) {
  const kind = kindOf(req);
  const year = parseYear(req.params.year);
  const memberId = parseId(req.params.memberId, 'member');
  const { allCents, memberCents } = parseTotals(req.body);
  const member = (await query(`SELECT m.id, m.member_number AS "memberNumber", ${MEMBER_NAME} AS name FROM members m WHERE m.id = $1 AND m.status <> 'archived'`, [memberId])).rows[0];
  if (!member) throw notFound('Member not found.');
  const system = await systemPools(year);
  const poolCents = system.pools[kind];
  const name = recorderName(req.user);
  const meta = getRequestMeta(req);

  const saved = await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`member-distribution:${kind}:${year}`]);
    const beforeYear = (await client.query(`${YEAR_SELECT} WHERE kind = $1 AND year = $2 FOR UPDATE`, [kind, year])).rows[0];
    const before = (await client.query(`SELECT member_total AS "memberTotal" FROM member_distributions WHERE kind = $1 AND year = $2 AND member_id = $3 FOR UPDATE`, [kind, year, memberId])).rows[0];
    await checkLargestOther(client, kind, year, memberId, allCents);
    const yearRow = (await client.query(
      `INSERT INTO member_distribution_years (kind, year, system_pool, all_members_total, updated_by, updated_by_name, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (kind, year) DO UPDATE SET system_pool = EXCLUDED.system_pool, all_members_total = EXCLUDED.all_members_total,
         updated_by = EXCLUDED.updated_by, updated_by_name = EXCLUDED.updated_by_name, updated_at = NOW()
       RETURNING system_pool AS pool, all_members_total AS "allMembersTotal", updated_by_name AS "updatedBy", updated_at AS "updatedAt"`,
      [kind, year, centsToString(poolCents), centsToString(allCents), currentUserId(req), name]
    )).rows[0];
    const row = (await client.query(
      `INSERT INTO member_distributions (kind, year, member_id, member_total, updated_by, updated_by_name)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (kind, year, member_id) DO UPDATE SET member_total = EXCLUDED.member_total,
         updated_by = EXCLUDED.updated_by, updated_by_name = EXCLUDED.updated_by_name, updated_at = NOW()
       RETURNING member_total AS "memberTotal", updated_by_name AS "updatedBy", updated_at AS "updatedAt"`,
      [kind, year, memberId, centsToString(memberCents), currentUserId(req), name]
    )).rows[0];
    const { amountCents, ...result } = describeMember(row, yearRow);
    await createAuditLog({
      client,
      user: req.user,
      action: 'DISTRIBUTION_SAVED',
      module: 'Finance',
      entityType: 'member_distribution',
      entityId: `${kind}:${year}:${memberId}`,
      description: `${KINDS[kind].label} ${year} of ${member.name}${member.memberNumber ? ` (${member.memberNumber})` : ''}: pool ${pesoText(poolCents)} / all members ${pesoText(allCents)} x member ${pesoText(memberCents)} = ${pesoText(amountCents)}.`,
      oldValues: {
        ...(beforeYear ? { pool: beforeYear.pool, allMembersTotal: beforeYear.allMembersTotal } : {}),
        ...(before ? { memberTotal: before.memberTotal } : {}),
      },
      newValues: { pool: centsToString(poolCents), allMembersTotal: centsToString(allCents), memberTotal: centsToString(memberCents), amount: centsToString(amountCents) },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return { ...result, kind, year, memberId, pool: centsToNumber(poolCents), allMembersTotal: centsToNumber(allCents) };
  });
  res.json({ success: true, message: `${KINDS[kind].label} saved.`, data: saved });
}

// PUT /api/distributions/:kind/:year (admins)
// Body { allMembersTotal }. Changes the year's total of all members without
// picking a member, and takes the pool from the system again; every member of
// that kind and year is worked out from the new figures.
export async function saveDistributionYear(req, res) {
  const kind = kindOf(req);
  const year = parseYear(req.params.year);
  const { allCents } = parseTotals(req.body, { needMember: false });
  const system = await systemPools(year);
  const poolCents = system.pools[kind];
  const meta = getRequestMeta(req);

  const saved = await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`member-distribution:${kind}:${year}`]);
    const before = (await client.query(`${YEAR_SELECT} WHERE kind = $1 AND year = $2 FOR UPDATE`, [kind, year])).rows[0];
    if (!before) throw notFound(`No member has ${KINDS[kind].label.toLowerCase()} for ${year} yet. Pick a member to start.`);
    await checkLargestOther(client, kind, year, null, allCents);
    const row = (await client.query(
      `UPDATE member_distribution_years SET system_pool = $3, all_members_total = $4, updated_by = $5, updated_by_name = $6, updated_at = NOW()
       WHERE kind = $1 AND year = $2
       RETURNING system_pool AS pool, all_members_total AS "allMembersTotal", updated_by_name AS "updatedBy", updated_at AS "updatedAt"`,
      [kind, year, centsToString(poolCents), centsToString(allCents), currentUserId(req), recorderName(req.user)]
    )).rows[0];
    await createAuditLog({
      client,
      user: req.user,
      action: 'DISTRIBUTION_SAVED',
      module: 'Finance',
      entityType: 'member_distribution_year',
      entityId: `${kind}:${year}`,
      description: `${KINDS[kind].label} ${year}: pool ${pesoText(poolCents)}, total of all members ${pesoText(allCents)}.`,
      oldValues: { pool: before.pool, allMembersTotal: before.allMembersTotal },
      newValues: { pool: centsToString(poolCents), allMembersTotal: centsToString(allCents) },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return describeYear(row);
  });
  res.json({ success: true, message: `${KINDS[kind].label} ${year} updated.`, data: saved });
}

// DELETE /api/distributions/:kind/:year/members/:memberId (admins)
// Removes the member's patronage refund or dividends for the year; the year's
// figures go too once no member is left.
export async function deleteMemberDistribution(req, res) {
  const kind = kindOf(req);
  const year = parseYear(req.params.year);
  const memberId = parseId(req.params.memberId, 'member');
  const meta = getRequestMeta(req);

  await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`member-distribution:${kind}:${year}`]);
    const removed = (await client.query(
      `DELETE FROM member_distributions d USING members m
       WHERE m.id = d.member_id AND d.kind = $1 AND d.year = $2 AND d.member_id = $3
       RETURNING d.member_total AS "memberTotal", ${MEMBER_NAME} AS name, m.member_number AS "memberNumber"`,
      [kind, year, memberId]
    )).rows[0];
    if (!removed) throw notFound(`This member has no ${KINDS[kind].label.toLowerCase()} for ${year}.`);
    await client.query(
      `DELETE FROM member_distribution_years y WHERE y.kind = $1 AND y.year = $2
         AND NOT EXISTS (SELECT 1 FROM member_distributions d WHERE d.kind = y.kind AND d.year = y.year)`,
      [kind, year]
    );
    await createAuditLog({
      client,
      user: req.user,
      action: 'DISTRIBUTION_DELETED',
      module: 'Finance',
      entityType: 'member_distribution',
      entityId: `${kind}:${year}:${memberId}`,
      description: `Deleted the ${KINDS[kind].label.toLowerCase()} ${year} of ${removed.name}${removed.memberNumber ? ` (${removed.memberNumber})` : ''} (member's total ${pesoText(toCents(removed.memberTotal))}).`,
      oldValues: { memberTotal: removed.memberTotal },
      newValues: {},
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  });
  res.json({ success: true, message: `${KINDS[kind].label} deleted.` });
}

// GET /api/distributions/me (members)
// The signed-in member's patronage refunds and dividends, newest year first.
export async function getMyDistributions(req, res) {
  const rows = (await query(
    `SELECT d.kind, d.year, d.member_total AS "memberTotal", d.updated_at AS "updatedAt", y.system_pool AS pool, y.all_members_total AS "allMembersTotal"
     FROM member_distributions d JOIN member_distribution_years y ON y.kind = d.kind AND y.year = d.year
     WHERE d.member_id = $1 ORDER BY d.year DESC, d.kind DESC`,
    [req.user.member_id]
  )).rows;
  res.json({
    success: true,
    data: rows.map((row) => {
      const { rate, amount, memberTotal } = describeMember(row, row);
      return { kind: row.kind, label: KINDS[row.kind].label, year: row.year, memberTotal, rate, amount, updatedAt: row.updatedAt };
    }),
  });
}
