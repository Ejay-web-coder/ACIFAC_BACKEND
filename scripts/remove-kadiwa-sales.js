import '../src/config/env.js';

// Removes EVERY Kadiwa Store sale and puts what they sold back into stock:
//  - every sale (daily sales and vendors' sales, pending, confirmed or
//    rejected) with its items, goods, expenses and member purchase links;
//  - the quantities the sales took from the inventory go back to each
//    product's stock, as rejecting a sale does (a rejected sale already gave
//    its stock back, so it gives none again);
//  - OCR scans saved as these sales, and the notifications and activity log
//    entries about them.
// The products, branches, vendor logins and everything outside the Kadiwa
// Store (members, loans, savings, machinery, activities) stay.
//
//   npm run remove-kadiwa-sales            rehearsal: deletes inside a
//                                          transaction, prints the counts, rolls back
//   npm run remove-kadiwa-sales -- --apply the same, keeps the result, then
//                                          deletes the scans' stored files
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
const SALE_SCAN_TYPES = ['Kadiwa Daily Sales Form', 'Kadiwa Sales Form'];

async function removeKadiwaSales(client) {
  const removed = new Map();
  const files = new Set();
  const run = async (label, sql, params = []) => {
    const { rowCount } = await client.query(sql, params);
    if (rowCount) removed.set(label, (removed.get(label) || 0) + rowCount);
    return rowCount;
  };
  const keptBefore = await keptCounts(client);
  const totals = (await client.query(
    `SELECT COUNT(*)::int AS sales,
            COUNT(*) FILTER (WHERE status = 'completed')::int AS confirmed,
            COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
            COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
            MIN(sale_date) AS first_day, MAX(sale_date) AS last_day,
            COALESCE(SUM(net_sales) FILTER (WHERE status = 'completed'), 0) AS net
     FROM kadiwa_sales`
  )).rows[0];

  // Sold quantities back into stock (not for rejected sales: rejecting already returned them).
  await client.query('SELECT id FROM kadiwa_inventory WHERE id IN (SELECT inventory_id FROM kadiwa_sale_items) ORDER BY id FOR UPDATE');
  const returned = (await client.query(
    `WITH sold AS (
       SELECT i.inventory_id, SUM(i.quantity) AS quantity
       FROM kadiwa_sale_items i JOIN kadiwa_sales s ON s.id = i.sale_id
       WHERE s.status <> 'rejected'
       GROUP BY i.inventory_id
     )
     UPDATE kadiwa_inventory p SET stock = p.stock + sold.quantity, updated_at = NOW()
     FROM sold WHERE sold.inventory_id = p.id
     RETURNING p.id, p.name, p.unit, sold.quantity, p.stock, p.deleted_at`
  )).rows;

  // OCR scans saved as these sales (a scan of several days holds "first to last").
  const scans = (await client.query(
    `SELECT id, stored_file_path FROM document_scans
     WHERE (posted_module = 'kadiwa' AND detected_document_type = ANY($1::text[]))
        OR (posted_module = 'kadiwa' AND posted_record_id IN (SELECT id FROM kadiwa_sales))`,
    [SALE_SCAN_TYPES]
  )).rows;
  scans.forEach((scan) => { if (STORED.test(scan.stored_file_path || '')) files.add(scan.stored_file_path); });
  await run('OCR scans saved as Kadiwa sales', 'DELETE FROM document_scans WHERE id = ANY($1::bigint[])', [scans.map((scan) => scan.id)]);

  // Notifications and the activity log about the sales, then the sales (their lines go with them).
  await run('notifications about the sales',
    `DELETE FROM notifications WHERE (entity_type = 'kadiwa_sale' AND entity_id IN (SELECT id FROM kadiwa_sales)) OR type LIKE 'kadiwa_sale_%'`);
  await run('activity log entries about the sales',
    `DELETE FROM audit_logs WHERE entity_type = 'kadiwa_sale' OR (entity_type = 'document_scan' AND entity_id = ANY($1::text[]))`,
    [scans.map((scan) => String(scan.id))]);
  for (const [label, table] of [
    ['sale items (products sold)', 'kadiwa_sale_items'], ['sale goods', 'kadiwa_sale_goods'],
    ['sale expenses', 'kadiwa_sale_expenses'], ['member purchase links', 'kadiwa_sale_members'],
  ]) await run(label, `DELETE FROM ${table} WHERE sale_id IN (SELECT id FROM kadiwa_sales)`);
  await run('Kadiwa sales', 'DELETE FROM kadiwa_sales');

  const keptAfter = await keptCounts(client);
  const changed = Object.keys(keptBefore).filter((key) => keptBefore[key] !== keptAfter[key]);
  if (changed.length) throw new Error(`Stopped: records that should stay would change (${changed.map((key) => `${key} ${keptBefore[key]} -> ${keptAfter[key]}`).join(', ')}). Nothing was removed.`);
  return { removed, files, totals, returned, keptAfter };
}

// Records that must stay, counted before and after.
async function keptCounts(client) {
  return (await client.query(
    `SELECT (SELECT COUNT(*) FROM kadiwa_inventory)::int AS "Kadiwa products",
            (SELECT COUNT(*) FROM kadiwa_branches)::int AS "Kadiwa branches",
            (SELECT COUNT(*) FROM users)::int AS logins,
            (SELECT COUNT(*) FROM members)::int AS members,
            (SELECT COUNT(*) FROM loans)::int AS loans,
            (SELECT COUNT(*) FROM savings_transactions)::int AS savings,
            (SELECT COUNT(*) FROM machinery_services)::int AS "machinery services",
            (SELECT COUNT(*) FROM activities)::int AS activities`
  )).rows[0];
}

const pesos = (value) => `PHP ${Number(value).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value));
const pool = getPool();
const client = await pool.connect();
let files = new Set();
let committed = false;
try {
  await client.query('BEGIN');
  const result = await removeKadiwaSales(client);
  files = result.files;
  const { totals } = result;
  if (!totals.sales) {
    console.log(`There are no Kadiwa sales on ${host}. Nothing was removed.`);
    await client.query('ROLLBACK');
  } else {
    console.log(`${apply ? 'Removed' : 'Would remove'} from ${host}: ${totals.sales} Kadiwa sales from ${day(totals.first_day)} to ${day(totals.last_day)}`
      + ` (${totals.confirmed} confirmed, net ${pesos(totals.net)}; ${totals.pending} pending; ${totals.rejected} rejected), with:`);
    for (const [label, count] of result.removed) console.log(`  ${String(count).padStart(6)}  ${label}`);
    console.log(`  ${String(files.size).padStart(6)}  stored scan files${apply ? ', deleted next' : ''}`);
    console.log(result.returned.length ? 'Stock put back:' : 'Stock put back: none (the sales took nothing from the inventory).');
    for (const row of result.returned) {
      console.log(`  ${row.id.padEnd(10)} ${row.name}: +${Number(row.quantity)} ${row.unit}, stock now ${Number(row.stock)}${row.deleted_at ? ' (product deleted from the inventory)' : ''}`);
    }
    console.log(`Kept: ${Object.entries(result.keptAfter).map(([key, value]) => `${value} ${key}`).join(', ')}.`);
    if (!apply) throw new Rehearsal();
    await client.query(
      `INSERT INTO audit_logs (action, module, entity_type, description, new_values, user_agent)
       VALUES ('KADIWA_SALES_REMOVED', 'System', 'database', $1, $2::jsonb, 'ACIFAC remove-kadiwa-sales')`,
      [
        `Removed all ${totals.sales} Kadiwa sales and put their stock back (npm run remove-kadiwa-sales).`,
        JSON.stringify({ ...Object.fromEntries(result.removed), stock_returned: result.returned.map((row) => ({ id: row.id, name: row.name, quantity: row.quantity })) }),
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
if (committed) {
  for (const reference of files) await removeFile(reference);
  if (files.size) console.log(`Stored files: ${files.size} sent for deletion (any that could not be deleted are listed above as "Storage cleanup failed").`);
  console.log('Done.');
}
await pool.end();
