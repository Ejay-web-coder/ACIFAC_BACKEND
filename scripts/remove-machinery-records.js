import '../src/config/env.js';

// Empties the machinery records and keeps the machines:
//  - rental requests, bookings (approved operations) and their payments,
//    services and their payments, expenses, bag sales, the PhilMech report
//    forms and the period balances;
//  - OCR scans saved as these records, and the notifications and activity log
//    entries about them.
// The machines (with their attachments, purchase cost and maintenance dates)
// and their service rates stay; a machine shown in use by a booking is
// available again (one under maintenance stays so). Kadiwa, members, loans,
// savings, activities and settings are not touched.
//
//   npm run remove-machinery-records            rehearsal: deletes inside a
//                                               transaction, prints the counts, rolls back
//   npm run remove-machinery-records -- --apply the same, keeps the result, then
//                                               deletes the scans' stored files
//
// Only against a database on this computer, unless SEED_ALLOW_REMOTE=true
// (ACIFAC_BACKEND/.env normally points at the live one).

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const apply = process.argv.includes('--apply');

function fail(message) {
  console.error(message);
  process.exit(1);
}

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

class Rehearsal extends Error {}
const STORED = /^(supabase|local):\/\/[^/]+\/.+$/;
// The records that go, as the activity log and notifications name them (not
// 'machinery' or 'machinery_service_rate': the machines and rates stay).
const ENTITY_TYPES = [
  'rental_request', 'machinery_operation', 'machinery_service', 'machinery_service_payment',
  'machinery_expense', 'machinery_bag_sale', 'machinery_report_form', 'machinery_period_balance',
];
const NOTIFICATION_TYPES = ['rental_%', 'booking_%', 'machinery_payment%'];

const tableExists = async (client, table) => Boolean((await client.query('SELECT to_regclass($1) AS t', [`public.${table}`])).rows[0].t);

async function removeMachineryRecords(client) {
  const removed = new Map();
  const files = new Set();
  const run = async (label, sql, params = []) => {
    const { rowCount } = await client.query(sql, params);
    if (rowCount) removed.set(label, (removed.get(label) || 0) + rowCount);
    return rowCount;
  };
  const keptBefore = await keptCounts(client);

  // OCR scans of machinery forms and those saved as rental requests or bookings.
  const scans = (await client.query(
    `SELECT id, stored_file_path, id_document_path, photo_path, co_maker_id_path FROM document_scans
     WHERE detected_document_type = 'Machinery Form' OR posted_module IN ('machinery', 'rental_requests')`
  )).rows;
  for (const scan of scans) for (const value of [scan.stored_file_path, scan.id_document_path, scan.photo_path, scan.co_maker_id_path]) if (STORED.test(value || '')) files.add(value);
  await run('OCR scans of machinery forms', 'DELETE FROM document_scans WHERE id = ANY($1::bigint[])', [scans.map((scan) => scan.id)]);

  // Children first: payments of bookings, bookings, services (their payments go with them), requests.
  await run('booking payments', 'DELETE FROM machinery_rental_payments');
  await run('bookings', 'DELETE FROM machinery_operations');
  await run('service payments', 'DELETE FROM machinery_service_payments');
  await run('services', 'DELETE FROM machinery_services');
  await run('rental requests', 'DELETE FROM rental_requests');
  await run('expenses', 'DELETE FROM machinery_expenses');
  if (await tableExists(client, 'machinery_bag_sales')) await run('bag sales', 'DELETE FROM machinery_bag_sales');
  await run('PhilMech report forms', 'DELETE FROM machinery_report_forms');
  await run('period balances', 'DELETE FROM machinery_period_balances');
  // No booking holds a machine any more.
  await run('machines set back to available (were in use)', `UPDATE machinery SET status = 'available', updated_at = NOW() WHERE status = 'in-use'`);

  await run('notifications about these records',
    `DELETE FROM notifications WHERE entity_type = ANY($1::text[]) OR type LIKE ANY($2::text[])`, [ENTITY_TYPES, NOTIFICATION_TYPES]);
  await run('activity log entries about these records',
    `DELETE FROM audit_logs WHERE entity_type = ANY($1::text[]) OR (entity_type = 'document_scan' AND entity_id = ANY($2::text[]))`,
    [ENTITY_TYPES, scans.map((scan) => String(scan.id))]);

  const keptAfter = await keptCounts(client);
  const changed = Object.keys(keptBefore).filter((key) => keptBefore[key] !== keptAfter[key]);
  if (changed.length) throw new Error(`Stopped: records that should stay would change (${changed.map((key) => `${key} ${keptBefore[key]} -> ${keptAfter[key]}`).join(', ')}). Nothing was removed.`);
  const machines = (await client.query('SELECT id, name, status FROM machinery ORDER BY id')).rows;
  return { removed, files, keptAfter, machines };
}

// Records that must stay, counted before and after.
async function keptCounts(client) {
  return (await client.query(
    `SELECT (SELECT COUNT(*) FROM machinery)::int AS machines,
            (SELECT COUNT(*) FROM machinery_service_rates)::int AS "service rates",
            (SELECT COUNT(*) FROM kadiwa_sales)::int AS "Kadiwa sales",
            (SELECT COUNT(*) FROM kadiwa_inventory)::int AS "Kadiwa products",
            (SELECT COUNT(*) FROM users)::int AS logins,
            (SELECT COUNT(*) FROM members)::int AS members,
            (SELECT COUNT(*) FROM loans)::int AS loans,
            (SELECT COUNT(*) FROM savings_transactions)::int AS savings,
            (SELECT COUNT(*) FROM activities)::int AS activities`
  )).rows[0];
}

const pool = getPool();
const client = await pool.connect();
let files = new Set();
let committed = false;
try {
  await client.query('BEGIN');
  const result = await removeMachineryRecords(client);
  files = result.files;
  if (!result.removed.size) {
    console.log(`There are no machinery records on ${host}. Nothing was removed.`);
    await client.query('ROLLBACK');
  } else {
    console.log(`${apply ? 'Removed' : 'Would remove'} from ${host}:`);
    for (const [label, count] of result.removed) console.log(`  ${String(count).padStart(6)}  ${label}`);
    console.log(`  ${String(files.size).padStart(6)}  stored scan files${apply ? ', deleted next' : ''}`);
    console.log(`Machines that stay: ${result.machines.map((machine) => `${machine.id} ${machine.name} (${machine.status})`).join(', ') || 'none'}.`);
    console.log(`Kept: ${Object.entries(result.keptAfter).map(([key, value]) => `${value} ${key}`).join(', ')}.`);
    if (!apply) throw new Rehearsal();
    await client.query(
      `INSERT INTO audit_logs (action, module, entity_type, description, new_values, user_agent)
       VALUES ('MACHINERY_RECORDS_REMOVED', 'System', 'database', 'Removed all machinery records; the machines and their rates stay (npm run remove-machinery-records).', $1::jsonb, 'ACIFAC remove-machinery-records')`,
      [JSON.stringify(Object.fromEntries(result.removed))]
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
if (committed) {
  for (const reference of files) await removeFile(reference);
  if (files.size) console.log(`Stored files: ${files.size} sent for deletion (any that could not be deleted are listed above as "Storage cleanup failed").`);
  console.log('Done.');
}
await pool.end();
