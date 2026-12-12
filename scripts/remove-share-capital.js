import '../src/config/env.js';

// Removes all the share capital of ONE member: every share capital
// contribution they have, and their share capital total goes to PHP 0.00. The
// member, their login and all their other records stay. The app itself can
// only add contributions, never take one out.
//
//   npm run remove-share-capital -- "Juan Dela Cruz"            rehearsal: prints the
//                                                                contributions, removes them
//                                                                inside a transaction, rolls back
//   npm run remove-share-capital -- "Juan Dela Cruz" --apply    the same, and keeps the result
//   npm run remove-share-capital -- ACIFAC-2026-015 --apply     by member number instead
//
// A name finds the member whose name has all of its words (first, middle and
// last name and suffix, any order, upper or lower case). When more than one
// member matches, nothing is done: use the member number.
//
// Also removed: the notifications and activity log entries about these
// contributions. One SHARE_CAPITAL_REMOVED entry in the activity log keeps
// what was removed. A contribution that came from a dues payment or a loan's
// Capital Build-Up is removed too and is listed as such: the dues stay paid and
// the loan's deductions stay as recorded.
//
// Only against a database on this computer, unless SEED_ALLOW_REMOTE=true
// (ACIFAC_BACKEND/.env normally points at the live one).

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const wanted = args.filter((arg) => arg !== '--apply').join(' ').trim();

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!wanted) fail('Name the member: npm run remove-share-capital -- "First Last" (or a member number such as ACIFAC-2026-015).');
const databaseUrl = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL;
if (!databaseUrl) fail('Set SUPABASE_DB_URL (or DATABASE_URL) to the database to change.');
let host = '';
try { host = new URL(databaseUrl).hostname; } catch { fail('SUPABASE_DB_URL / DATABASE_URL is not a valid connection string.'); }
const local = LOCAL_HOSTS.has(host);
if (!local && process.env.SEED_ALLOW_REMOTE !== 'true') {
  fail(`Refusing to touch ${host}: it is not a database on this computer. Set SEED_ALLOW_REMOTE=true to change a database elsewhere on purpose.`);
}
if (local && !process.env.DATABASE_SSL) process.env.DATABASE_SSL = 'disable';

const { getPool } = await import('../src/config/db.js');

class Rehearsal extends Error {}
class Stop extends Error {}
const MEMBER_NAME = `TRIM(CONCAT_WS(' ', m.first_name, m.middle_name, m.last_name, m.suffix))`;
const pesos = (value) => `PHP ${Number(value).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value));
const tableExists = async (client, table) => Boolean((await client.query('SELECT to_regclass($1) AS t', [`public.${table}`])).rows[0].t);

async function removeShareCapital(client) {
  const words = wanted.toLowerCase().split(/\s+/).filter(Boolean);
  const members = (await client.query(
    `SELECT m.id, m.member_number, ${MEMBER_NAME} AS name, m.share_capital
     FROM members m
     WHERE LOWER(m.member_number) = LOWER($1)
        OR string_to_array(LOWER(regexp_replace(${MEMBER_NAME}, '\\s+', ' ', 'g')), ' ') @> $2::text[]
     ORDER BY m.id FOR UPDATE`,
    [wanted, words]
  )).rows;
  if (!members.length) throw new Stop(`No member on ${host} matches "${wanted}". Nothing was changed.`);
  if (members.length > 1) {
    throw new Stop(`${members.length} members match "${wanted}"; nothing was changed. Run it again with the member number:\n${members
      .map((member) => `  ${member.member_number || `(no number, id ${member.id})`}  ${member.name}  share capital ${pesos(member.share_capital)}`).join('\n')}`);
  }
  const member = members[0];
  // Same lock as a contribution in the app, so none is recorded meanwhile.
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('share-capital-cap'))`);

  const dues = await tableExists(client, 'member_dues_payments');
  const cbu = (await client.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'loans' AND column_name = 'capital_build_up_contribution_id'`)).rowCount > 0;
  const contributions = (await client.query(
    `SELECT c.id, c.amount, c.contribution_date, c.payment_method, c.reference_number, c.notes,
            ${dues ? '(SELECT string_agg(p.id::text, \', \') FROM member_dues_payments p WHERE p.share_contribution_id = c.id)' : 'NULL'} AS dues_payment,
            ${cbu ? '(SELECT string_agg(COALESCE(l.loan_number, l.id::text), \', \') FROM loans l WHERE l.capital_build_up_contribution_id = c.id)' : 'NULL'} AS loan
     FROM share_contributions c WHERE c.member_id = $1 ORDER BY c.contribution_date, c.id`,
    [member.id]
  )).rows;
  const ids = contributions.map((row) => row.id);
  const total = contributions.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0);

  const removed = new Map();
  const run = async (label, sql, params) => {
    const { rowCount } = await client.query(sql, params);
    if (rowCount) removed.set(label, rowCount);
  };
  await run('notifications about them', `DELETE FROM notifications WHERE entity_type = 'share_contribution' AND entity_id = ANY($1::text[])`, [ids.map(String)]);
  await run('activity log entries about them', `DELETE FROM audit_logs WHERE entity_type = 'share_contribution' AND entity_id = ANY($1::text[])`, [ids.map(String)]);
  await run('share capital contributions', 'DELETE FROM share_contributions WHERE id = ANY($1::int[])', [ids]);
  await client.query('UPDATE members SET share_capital = 0, updated_at = NOW() WHERE id = $1', [member.id]);
  return { member, contributions, total, removed };
}

const pool = getPool();
const client = await pool.connect();
try {
  await client.query('BEGIN');
  const { member, contributions, total, removed } = await removeShareCapital(client);
  console.log(`Member: ${member.name} (${member.member_number || `id ${member.id}`}) on ${host}, share capital ${pesos(member.share_capital)}.`);
  if (!contributions.length) {
    console.log(Number(member.share_capital) ? 'No contributions are recorded; the share capital total is set to PHP 0.00.' : 'No share capital to remove.');
  } else {
    console.log(`${apply ? 'Removed' : 'Would remove'} ${contributions.length} contribution${contributions.length === 1 ? '' : 's'}, ${pesos(total / 100)} in all:`);
    for (const row of contributions) {
      const from = [row.dues_payment && `from dues payment ${row.dues_payment} (the dues stay paid)`, row.loan && `Capital Build-Up of loan ${row.loan} (its deductions stay as recorded)`].filter(Boolean).join('; ');
      console.log(`  ${day(row.contribution_date)}  ${pesos(row.amount).padStart(16)}  ${row.payment_method || ''}${row.reference_number ? ` ref ${row.reference_number}` : ''}${row.notes ? `  "${row.notes}"` : ''}${from ? `  <- ${from}` : ''}`);
    }
    for (const [label, count] of removed) if (label !== 'share capital contributions') console.log(`  and ${count} ${label}`);
  }
  console.log(`Share capital ${apply ? 'is now' : 'would be'} PHP 0.00. The member and their other records stay.`);
  if (!apply) throw new Rehearsal();
  if (!contributions.length && !Number(member.share_capital)) {
    await client.query('ROLLBACK');
  } else {
    await client.query(
      `INSERT INTO audit_logs (action, module, entity_type, entity_id, description, old_values, new_values, user_agent)
       VALUES ('SHARE_CAPITAL_REMOVED', 'Shares', 'member', $1, $2, $3::jsonb, $4::jsonb, 'ACIFAC remove-share-capital')`,
      [
        String(member.id),
        `Removed all share capital of member ${member.member_number || member.id} (npm run remove-share-capital).`,
        JSON.stringify({ total: member.share_capital, contributions: contributions.map((row) => ({ date: day(row.contribution_date), amount: row.amount, method: row.payment_method, reference: row.reference_number })) }),
        JSON.stringify({ member_id: member.id, total: '0.00' }),
      ]
    );
    await client.query('COMMIT');
    console.log('Done.');
  }
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  if (error instanceof Rehearsal) console.log('\nRehearsal only: nothing was changed. Run again with --apply to remove it.');
  else if (error instanceof Stop) console.log(error.message);
  else {
    console.error(error.message || error);
    process.exitCode = 1;
  }
} finally {
  client.release();
  await pool.end();
}
