import '../src/config/env.js';

// Removes the members you name and everything that belongs to them, and
// nothing else:
//
//   npm run remove-member -- "Juan Dela Cruz"            rehearsal: deletes inside a
//                                                         transaction, prints who and
//                                                         what it would remove, then
//                                                         rolls back
//   npm run remove-member -- "Juan Dela Cruz" --apply    the same, keeps the result,
//                                                         then deletes their stored
//                                                         files (photo, ID, RSBSA copy,
//                                                         signatures, payment screenshots)
//   npm run remove-member -- ACIFAC-2026-015 --apply     by member number instead
//
// A name finds every member whose name has all of its words (first, middle and
// last name and suffix, any order, upper or lower case): "Juan Cruz" also finds
// "Juan Santos Dela Cruz". Every member found goes, so read the rehearsal's list
// before --apply.
//
// What goes, for each member found:
//  - what `npm run seed:member` added to them, first (by the ids it kept);
//  - the member record and their member login (sessions, codes, notifications,
//    queued texts go with the login). An administrator or vendor login linked
//    to the member stays and is only unlinked;
//  - loan applications, loans, installments, restructurings, payments and
//    online payment reports (GCash/Maya); savings, share capital, dues and dues
//    payments; attendance and activity invitations; Kadiwa purchase links (the
//    sales stay); machinery rental requests, bookings and their payments, and
//    services recorded for them;
//  - OCR scans saved as their records, notifications to anyone about their
//    records, and the activity log entries by, about or for them and their records.
// Other members, their records, machines, rates, Kadiwa sales and products,
// activities, announcements and settings stay. Everything happens in one
// transaction: if anything would break, or records of other members would
// change, nothing is removed.
//
// Like the seeder it only runs against a database on this computer, unless
// SEED_ALLOW_REMOTE=true (ACIFAC_BACKEND/.env normally points at the live one).

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const wanted = args.filter((arg) => arg !== '--apply').join(' ').trim();

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!wanted) fail('Name the member to remove: npm run remove-member -- "First Last" (or a member number such as ACIFAC-2026-015).');
const databaseUrl = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL;
if (!databaseUrl) fail('Set SUPABASE_DB_URL (or DATABASE_URL) to the database to clean.');
let host = '';
try { host = new URL(databaseUrl).hostname; } catch { fail('SUPABASE_DB_URL / DATABASE_URL is not a valid connection string.'); }
const local = LOCAL_HOSTS.has(host);
if (!local && process.env.SEED_ALLOW_REMOTE !== 'true') {
  fail(`Refusing to touch ${host}: it is not a database on this computer. Set SEED_ALLOW_REMOTE=true to clean a database elsewhere on purpose.`);
}
if (local && !process.env.DATABASE_SSL) process.env.DATABASE_SSL = 'disable';

const { getPool } = await import('../src/config/db.js');
const { removeFile } = await import('../src/services/storage.js');
const { removeMemberHistory } = await import('./seeders/memberHistoryRemoval.js');

class Rehearsal extends Error {}
const STORED = /^(supabase|local):\/\/[^/]+\/.+$/;

// Every stored-file reference anywhere inside a row (also inside JSON columns).
function collectFiles(value, into) {
  if (typeof value === 'string') { if (STORED.test(value)) into.add(value); }
  else if (Array.isArray(value)) value.forEach((item) => collectFiles(item, into));
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => collectFiles(item, into));
}

const tableExists = async (client, table) => Boolean((await client.query('SELECT to_regclass($1) AS t', [`public.${table}`])).rows[0].t);
const MEMBER_NAME = `TRIM(CONCAT_WS(' ', m.first_name, m.middle_name, m.last_name, m.suffix))`;

async function findMembers(client) {
  const words = wanted.toLowerCase().split(/\s+/).filter(Boolean);
  return (await client.query(
    `SELECT m.id, m.member_number, ${MEMBER_NAME} AS name, m.email, m.status
     FROM members m
     WHERE LOWER(m.member_number) = LOWER($1)
        OR string_to_array(LOWER(regexp_replace(${MEMBER_NAME}, '\\s+', ' ', 'g')), ' ') @> $2::text[]
     ORDER BY m.id`,
    [wanted, words]
  )).rows;
}

async function removeMembers(client, members) {
  const removed = new Map();
  const files = new Set();
  const run = async (label, sql, params = []) => {
    const { rowCount } = await client.query(sql, params);
    if (rowCount) removed.set(label, (removed.get(label) || 0) + rowCount);
    return rowCount;
  };
  const filesOf = async (table, idsTable) => {
    const { rows } = await client.query(`SELECT row_to_json(t) AS row FROM ${table} t WHERE id IN (SELECT id FROM ${idsTable})`);
    for (const row of rows) collectFiles(row, files);
  };
  const ids = members.map((member) => member.id);

  // What npm run seed:member added to them, by the ids it kept.
  for (const id of ids) {
    const history = await removeMemberHistory(client, { memberId: id });
    for (const [label, count] of history.removed) removed.set(`${label} (seed:member)`, (removed.get(`${label} (seed:member)`) || 0) + count);
  }

  await client.query('CREATE TEMP TABLE gone_members ON COMMIT DROP AS SELECT id, member_number FROM members WHERE id = ANY($1::int[])', [ids]);
  await client.query(`CREATE TEMP TABLE gone_users ON COMMIT DROP AS SELECT id FROM users WHERE member_id IN (SELECT id FROM gone_members) AND role = 'MEMBER'`);
  // Every record that goes, by the entity type the activity log and notifications use.
  await client.query('CREATE TEMP TABLE gone_entities (entity_type TEXT NOT NULL, entity_id TEXT NOT NULL) ON COMMIT DROP');
  const track = (type, idsTable) => client.query(`INSERT INTO gone_entities SELECT $1, id::text FROM ${idsTable}`, [type]);
  const keptBefore = await keptCounts(client);

  await client.query('CREATE TEMP TABLE gone_requests ON COMMIT DROP AS SELECT id FROM loan_requests WHERE member_id IN (SELECT id FROM gone_members)');
  await client.query(
    `CREATE TEMP TABLE gone_loans ON COMMIT DROP AS SELECT id FROM loans
     WHERE member_id IN (SELECT id FROM gone_members) OR loan_request_id IN (SELECT id FROM gone_requests)`
  );
  await client.query('CREATE TEMP TABLE gone_loan_payments ON COMMIT DROP AS SELECT id FROM loan_payments WHERE loan_id IN (SELECT id FROM gone_loans)');
  await client.query('CREATE TEMP TABLE gone_savings ON COMMIT DROP AS SELECT id FROM savings_transactions WHERE member_id IN (SELECT id FROM gone_members)');
  await client.query('CREATE TEMP TABLE gone_shares ON COMMIT DROP AS SELECT id FROM share_contributions WHERE member_id IN (SELECT id FROM gone_members)');
  await client.query('CREATE TEMP TABLE gone_attendance ON COMMIT DROP AS SELECT id FROM activity_attendance WHERE member_id IN (SELECT id FROM gone_members)');
  await client.query('CREATE TEMP TABLE gone_rentals ON COMMIT DROP AS SELECT id FROM rental_requests WHERE member_id IN (SELECT id FROM gone_members)');
  await client.query(
    `CREATE TEMP TABLE gone_operations ON COMMIT DROP AS SELECT id FROM machinery_operations
     WHERE member_id IN (SELECT id FROM gone_members) OR rental_request_id IN (SELECT id FROM gone_rentals)`
  );
  await client.query('CREATE TEMP TABLE gone_services ON COMMIT DROP AS SELECT id FROM machinery_services WHERE member_id IN (SELECT id FROM gone_members)');
  await client.query('CREATE TEMP TABLE gone_service_payments ON COMMIT DROP AS SELECT id FROM machinery_service_payments WHERE service_id IN (SELECT id FROM gone_services)');
  const dues = await tableExists(client, 'member_dues');
  if (dues) {
    await client.query('CREATE TEMP TABLE gone_dues ON COMMIT DROP AS SELECT id FROM member_dues WHERE member_id IN (SELECT id FROM gone_members)');
    await client.query('CREATE TEMP TABLE gone_dues_payments ON COMMIT DROP AS SELECT id FROM member_dues_payments WHERE member_id IN (SELECT id FROM gone_members)');
  }
  const submissions = await tableExists(client, 'payment_submissions');
  if (submissions) {
    await client.query(
      `CREATE TEMP TABLE gone_submissions ON COMMIT DROP AS SELECT id FROM payment_submissions
       WHERE member_id IN (SELECT id FROM gone_members) OR loan_id IN (SELECT id FROM gone_loans)`
    );
  }
  // OCR scans saved as their records (a membership form is posted under the member number).
  await client.query(
    `CREATE TEMP TABLE gone_scans ON COMMIT DROP AS SELECT id FROM document_scans
     WHERE (posted_module = 'members' AND posted_record_id IN (SELECT member_number FROM gone_members WHERE member_number IS NOT NULL))
        OR (posted_module = 'members' AND posted_record_id IN (SELECT id::text FROM gone_members))
        OR (posted_module IN ('loans', 'loan_requests') AND (posted_record_id IN (SELECT id::text FROM gone_requests) OR posted_record_id IN (SELECT id::text FROM gone_loans)))
        OR (posted_module = 'savings' AND posted_record_id IN (SELECT id::text FROM gone_savings))
        OR (posted_module IN ('machinery', 'rental_requests') AND (posted_record_id IN (SELECT id::text FROM gone_rentals) OR posted_record_id IN (SELECT id::text FROM gone_operations)))`
  );
  for (const [type, table] of [
    ['member', 'gone_members'], ['user', 'gone_users'], ['loan_request', 'gone_requests'], ['loan', 'gone_loans'],
    ['loan_payment', 'gone_loan_payments'], ['savings_transaction', 'gone_savings'], ['share_contribution', 'gone_shares'],
    ['activity_attendance', 'gone_attendance'], ['rental_request', 'gone_rentals'], ['machinery_operation', 'gone_operations'],
    ['machinery_service', 'gone_services'], ['machinery_service_payment', 'gone_service_payments'], ['document_scan', 'gone_scans'],
    ...(dues ? [['member_due', 'gone_dues'], ['member_dues_payment', 'gone_dues_payments']] : []),
    ...(submissions ? [['payment_submission', 'gone_submissions']] : []),
  ]) await track(type, table);

  for (const [table, idsTable] of [
    ['members', 'gone_members'], ['users', 'gone_users'], ['loan_requests', 'gone_requests'], ['loans', 'gone_loans'],
    ['loan_payments', 'gone_loan_payments'], ['savings_transactions', 'gone_savings'], ['share_contributions', 'gone_shares'],
    ['machinery_services', 'gone_services'], ['document_scans', 'gone_scans'],
    ...(dues ? [['member_dues_payments', 'gone_dues_payments']] : []),
    ...(submissions ? [['payment_submissions', 'gone_submissions']] : []),
  ]) await filesOf(table, idsTable);

  // Online payment reports first (they point at the loans and at what approving recorded).
  if (submissions) await run('online payment reports (GCash/Maya)', 'DELETE FROM payment_submissions WHERE id IN (SELECT id FROM gone_submissions)');

  // Machinery: bookings and their payments, services of the member, rental requests.
  await run('machinery rental payments', 'DELETE FROM machinery_rental_payments WHERE operation_id IN (SELECT id FROM gone_operations)');
  await run('machinery bookings', 'DELETE FROM machinery_operations WHERE id IN (SELECT id FROM gone_operations)');
  await run('machinery services (with their payments)', 'DELETE FROM machinery_services WHERE id IN (SELECT id FROM gone_services)');
  await run('rental requests', 'DELETE FROM rental_requests WHERE id IN (SELECT id FROM gone_rentals)');

  // Loans: the schedules first (an installment can point at a restructuring).
  await run('loan installments', 'DELETE FROM loan_installments WHERE loan_id IN (SELECT id FROM gone_loans)');
  await run('loan restructurings', 'DELETE FROM loan_restructurings WHERE loan_id IN (SELECT id FROM gone_loans)');
  await run('loan payments', 'DELETE FROM loan_payments WHERE id IN (SELECT id FROM gone_loan_payments)');
  await run('loans', 'DELETE FROM loans WHERE id IN (SELECT id FROM gone_loans)');
  await run('loan applications', 'DELETE FROM loan_requests WHERE id IN (SELECT id FROM gone_requests)');

  // Dues (they point at their payment), then the dues payments.
  if (dues) {
    await run('dues', 'DELETE FROM member_dues WHERE id IN (SELECT id FROM gone_dues)');
    await run('dues payments', 'DELETE FROM member_dues_payments WHERE id IN (SELECT id FROM gone_dues_payments)');
  }

  // Savings, share capital, attendance, invitations and Kadiwa purchase links.
  await run('savings transactions', 'DELETE FROM savings_transactions WHERE id IN (SELECT id FROM gone_savings)');
  await run('share capital contributions', 'DELETE FROM share_contributions WHERE id IN (SELECT id FROM gone_shares)');
  await run('attendance records', 'DELETE FROM activity_attendance WHERE id IN (SELECT id FROM gone_attendance)');
  await run('activity invitations', 'DELETE FROM activity_invitees WHERE member_id IN (SELECT id FROM gone_members)');
  await run('Kadiwa purchase links (the sales stay)', 'DELETE FROM kadiwa_sale_members WHERE member_id IN (SELECT id FROM gone_members)');
  await run('OCR scans saved as their records', 'DELETE FROM document_scans WHERE id IN (SELECT id FROM gone_scans)');

  // Notifications to anyone about their records, and the activity log by, about or for them.
  await run('notifications',
    `DELETE FROM notifications
     WHERE user_id IN (SELECT id FROM gone_users)
        OR (entity_type, entity_id) IN (SELECT entity_type, entity_id FROM gone_entities)`);
  await run('activity log entries',
    `DELETE FROM audit_logs
     WHERE user_id IN (SELECT id FROM gone_users) OR target_user_id IN (SELECT id FROM gone_users)
        OR (entity_type, entity_id) IN (SELECT entity_type, entity_id FROM gone_entities)
        OR COALESCE(new_values ->> 'member_id', old_values ->> 'member_id', details ->> 'member_id') IN (SELECT id::text FROM gone_members)`);

  // An administrator or vendor login linked to the member stays (deleting the
  // member would otherwise delete it too: users.member_id cascades).
  const unlinked = (await client.query(
    `UPDATE users SET member_id = NULL, updated_at = NOW()
     WHERE member_id IN (SELECT id FROM gone_members) AND id NOT IN (SELECT id FROM gone_users)
     RETURNING username, role`
  )).rows;
  await run('member logins (with their sessions and codes)', 'DELETE FROM users WHERE id IN (SELECT id FROM gone_users)');
  await run('members', 'DELETE FROM members WHERE id IN (SELECT id FROM gone_members)');

  const keptAfter = await keptCounts(client);
  const changed = Object.keys(keptBefore).filter((key) => keptBefore[key] !== keptAfter[key]);
  if (changed.length) throw new Error(`Stopped: records that should stay would change (${changed.map((key) => `${key} ${keptBefore[key]} -> ${keptAfter[key]}`).join(', ')}). Nothing was removed.`);

  // Bag Sales may have sold bags of their harvests: then it would show fewer than none on hand.
  let warning = null;
  if (await tableExists(client, 'machinery_bag_sales')) {
    const stock = (await client.query(
      `SELECT (SELECT COALESCE(SUM(ROUND(s.amount_paid / s.bag_value, 2)), 0) FROM machinery_services s WHERE s.unit IN ('per_100_bags', 'bags_per_ha') AND s.bag_value > 0)
              - (SELECT COALESCE(SUM(bags), 0) FROM machinery_bag_sales) AS on_hand`
    )).rows[0].on_hand;
    if (Number(stock) < 0) warning = `Warning: after this, Bag Sales would show ${stock} bags on hand (bags of their harvests were sold).`;
  }
  return { removed, files, keptAfter, unlinked, warning };
}

// Records that must stay, counted before and after.
async function keptCounts(client) {
  const dues = await tableExists(client, 'member_dues');
  return (await client.query(
    `SELECT (SELECT COUNT(*) FROM members WHERE id NOT IN (SELECT id FROM gone_members))::int AS "other members",
            (SELECT COUNT(*) FROM users WHERE id NOT IN (SELECT id FROM gone_users))::int AS "other logins",
            (SELECT COUNT(*) FROM loans WHERE member_id NOT IN (SELECT id FROM gone_members))::int AS "other members' loans",
            (SELECT COUNT(*) FROM loan_payments p JOIN loans l ON l.id = p.loan_id WHERE l.member_id NOT IN (SELECT id FROM gone_members))::int AS "other members' loan payments",
            (SELECT COUNT(*) FROM savings_transactions WHERE member_id NOT IN (SELECT id FROM gone_members))::int AS "other members' savings",
            (SELECT COUNT(*) FROM share_contributions WHERE member_id NOT IN (SELECT id FROM gone_members))::int AS "other members' share capital",
            ${dues ? '(SELECT COUNT(*) FROM member_dues WHERE member_id NOT IN (SELECT id FROM gone_members))::int' : '0'} AS "other members' dues",
            (SELECT COUNT(*) FROM activity_attendance WHERE member_id NOT IN (SELECT id FROM gone_members))::int AS "other members' attendance",
            (SELECT COUNT(*) FROM machinery_services WHERE member_id IS NULL OR member_id NOT IN (SELECT id FROM gone_members))::int AS "other machinery services",
            (SELECT COUNT(*) FROM machinery)::int AS machines,
            (SELECT COUNT(*) FROM kadiwa_sales)::int AS "Kadiwa sales",
            (SELECT COUNT(*) FROM kadiwa_inventory)::int AS "Kadiwa products",
            (SELECT COUNT(*) FROM activities)::int AS activities,
            (SELECT COUNT(*) FROM announcements)::int AS announcements`
  )).rows[0];
}

const pool = getPool();
const client = await pool.connect();
let files = new Set();
let committed = false;
try {
  await client.query('BEGIN');
  const members = await findMembers(client);
  if (!members.length) {
    console.log(`No member on ${host} matches "${wanted}". Nothing was removed.`);
    await client.query('ROLLBACK');
  } else {
    console.log(`${members.length} member${members.length === 1 ? '' : 's'} on ${host} match${members.length === 1 ? 'es' : ''} "${wanted}":`);
    for (const member of members) console.log(`  ${member.member_number || `(no number, id ${member.id})`}  ${member.name}${member.email ? `  <${member.email}>` : ''}  ${member.status || ''}`);
    const result = await removeMembers(client, members);
    files = result.files;
    console.log(`${apply ? 'Removed' : 'Would remove'}:`);
    for (const [label, count] of result.removed) console.log(`  ${String(count).padStart(6)}  ${label}`);
    console.log(`  ${String(files.size).padStart(6)}  stored files (photo, ID, RSBSA copy, signatures, screenshots, scans)${apply ? ', deleted next' : ''}`);
    for (const user of result.unlinked) console.log(`Kept the ${user.role} login ${user.username}, no longer linked to a member.`);
    console.log(`Kept: ${Object.entries(result.keptAfter).map(([key, value]) => `${value} ${key}`).join(', ')}.`);
    if (result.warning) console.log(result.warning);
    if (!apply) throw new Rehearsal();
    await client.query(
      `INSERT INTO audit_logs (action, module, entity_type, description, new_values, user_agent)
       VALUES ('MEMBER_REMOVED', 'System', 'database', $1, $2::jsonb, 'ACIFAC remove-member')`,
      [
        `Removed ${members.map((member) => `${member.name} (${member.member_number || `id ${member.id}`})`).join(', ')} and their records (npm run remove-member).`,
        JSON.stringify({ members: members.map((member) => member.member_number || member.id), removed: Object.fromEntries(result.removed) }),
      ]
    );
    await client.query('COMMIT');
    committed = true;
  }
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  files = new Set();
  if (error instanceof Rehearsal) console.log('\nRehearsal only: nothing was removed. Run again with --apply to remove it.');
  else {
    console.error(error.message || error);
    process.exitCode = 1;
  }
} finally {
  client.release();
}
// Files only after the database change is kept; a file that cannot be removed is reported, not fatal.
for (const reference of files) await removeFile(reference);
if (apply && files.size) console.log(`Stored files: ${files.size} sent for deletion (any that could not be deleted are listed above as "Storage cleanup failed").`);
if (committed) console.log('Done.');
await pool.end();
