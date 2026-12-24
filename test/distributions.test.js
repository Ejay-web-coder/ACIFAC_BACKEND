// Patronage & Dividends API against a real PostgreSQL database (see integration.test.js
// for how to run it): TEST_DATABASE_URL must point at a disposable, migrated database.
// The year used (2005) has only the Cash Ledger year seeded here: PHP 130,000 of
// receipts less PHP 30,000 of disbursements is PHP 100,000 of overall income, so
// each pool (35%) is PHP 35,000. Other income recorded elsewhere does not count.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DB = process.env.TEST_DATABASE_URL;
const skip = !TEST_DB && 'TEST_DATABASE_URL not set';
const ORIGIN = 'http://localhost:5173';
const YEAR = 2005;
const API = '/api/distributions';

let baseUrl;
let server;
let pool;
const members = {};

class Client {
  constructor() { this.cookies = new Map(); }
  async request(method, url, body) {
    const headers = { Origin: ORIGIN, 'X-Requested-With': 'XMLHttpRequest' };
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const init = { method, headers };
    if (body !== undefined) { init.body = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
    const response = await fetch(`${baseUrl}${url}`, init);
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const name = pair.slice(0, pair.indexOf('=')).trim();
      const value = pair.slice(pair.indexOf('=') + 1).trim();
      if (value) this.cookies.set(name, value); else this.cookies.delete(name);
    }
    return { status: response.status, data: await response.json().catch(() => ({})) };
  }
  get(url) { return this.request('GET', url); }
  put(url, body) { return this.request('PUT', url, body ?? {}); }
  post(url, body) { return this.request('POST', url, body ?? {}); }
  delete(url) { return this.request('DELETE', url); }
}

const admin = new Client();
const memberA = new Client();

// One Cash Ledger entry in the test year, under the first income or expense category.
async function ledgerEntry(entryType, date, amount) {
  const type = entryType === 'receipt' ? 'income' : 'expense';
  const category = (await pool.query('SELECT id FROM ledger_categories WHERE type = $1 ORDER BY sort_order, id LIMIT 1', [type])).rows[0].id;
  const entry = (await pool.query(
    `INSERT INTO ledger_entries (year_id, entry_date, entry_type, particulars) SELECT id, $1, $2, 'Distributions test' FROM ledger_years WHERE year = ${YEAR} RETURNING id`,
    [date, entryType]
  )).rows[0].id;
  await pool.query('INSERT INTO ledger_entry_lines (entry_id, category_id, amount) VALUES ($1, $2, $3)', [entry, category, amount]);
}

const dropLedgerYear = async () => {
  await pool.query(`DELETE FROM ledger_entries WHERE year_id IN (SELECT id FROM ledger_years WHERE year = ${YEAR})`);
  await pool.query(`DELETE FROM ledger_years WHERE year = ${YEAR}`);
};

async function addMember(number, first, last, status = 'active') {
  return (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, phone, address, membership_date, share_capital, status, farm_area_ha, date_of_birth)
     VALUES ($1, $2, $3, NULL, 'Purok 1', '2004-01-15', 0, $4, 1, '1980-01-01') RETURNING id`,
    [number, first, last, status]
  )).rows[0].id;
}

before(async () => {
  if (skip) return;
  // Blank (not delete): dotenv fills only unset variables, and .env points at the real services.
  Object.assign(process.env, {
    DATABASE_URL: TEST_DB, SUPABASE_DB_URL: TEST_DB, SUPABASE_DB_LISTEN_URL: TEST_DB, DATABASE_SSL: 'disable', NODE_ENV: 'test',
    CORS_ORIGIN: ORIGIN, FRONTEND_URL: ORIGIN, API_RATE_LIMIT_PER_MINUTE: '100000', DISABLE_LIVE_UPDATES: 'true',
    GEMINI_API_KEY: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', TEXTBEE_API_KEY: '', TEXTBEE_DEVICE_ID: '',
  });
  const { createApp } = await import('../src/app.js');
  const { getPool } = await import('../src/config/db.js');
  const { hashPassword } = await import('../src/utils/password.js');
  pool = getPool();
  await pool.query('DELETE FROM member_distribution_years');
  await dropLedgerYear();
  await pool.query(`INSERT INTO ledger_years (year, beginning_balance) VALUES (${YEAR}, 50000)`);
  await ledgerEntry('receipt', `${YEAR}-06-01`, 130000);
  await ledgerEntry('disbursement', `${YEAR}-06-15`, 30000);
  // Not in the ledger, so not in the pools.
  await pool.query(`INSERT INTO other_income (received_on, source, amount) VALUES ('${YEAR}-06-01', 'Grant', 100000)`);
  members.a = await addMember('DIST-001', 'Ana', 'Abad');
  members.b = await addMember('DIST-002', 'Ben', 'Bautista');
  members.archived = await addMember('DIST-003', 'Cora', 'Cruz', 'archived');
  await pool.query(`INSERT INTO users (username, email, password_hash, role, account_status, must_change_password, full_name)
                    VALUES ('distadmin', 'distadmin@acifac.local', $1, 'ADMIN', 'ACTIVE', FALSE, 'Dist Admin') ON CONFLICT DO NOTHING`, [await hashPassword('DistPass1!')]);
  await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status, must_change_password)
                    VALUES ($1, 'dist.ana', NULL, $2, 'MEMBER', 'ACTIVE', FALSE)`, [members.a, await hashPassword('AnaDist1!')]);
  server = createApp().listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await admin.post('/api/auth/login', { usernameOrEmail: 'distadmin', password: 'DistPass1!' })).status, 200);
  const login = await memberA.post('/api/auth/login', { usernameOrEmail: 'dist.ana', password: 'AnaDist1!' });
  assert.equal(login.status, 200, JSON.stringify(login.data));
});

// The suite shares one database, and integration.test.js counts the members it
// adds: leave nothing behind (the entries go with the members).
after(async () => {
  if (skip) return;
  server?.close();
  if (pool) {
    await pool.query(`DELETE FROM users WHERE username IN ('distadmin', 'dist.ana')`);
    await pool.query(`DELETE FROM members WHERE member_number LIKE 'DIST-%'`);
    await pool.query('DELETE FROM member_distribution_years');
    await pool.query(`DELETE FROM other_income WHERE received_on BETWEEN '${YEAR}-01-01' AND '${YEAR}-12-31'`);
    await dropLedgerYear();
    await pool.end();
  }
});

const memberUrl = (kind, memberId, year = YEAR) => `${API}/${kind}/${year}/members/${memberId}`;

test('distributions: the pools come from the Cash Ledger (35% of receipts minus disbursements each); nothing entered yet', { skip }, async () => {
  const response = await admin.get(`${API}?year=${YEAR}`);
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const { data } = response.data;
  assert.equal(data.netIncome, 100000);
  assert.deepEqual(data.ledger, { exists: true, receipts: 130000, disbursements: 30000 });
  assert.equal(data.yearComplete, true);
  assert.deepEqual([data.kinds.patronage.percent, data.kinds.patronage.systemPool, data.kinds.patronage.saved], [35, 35000, null]);
  assert.deepEqual([data.kinds.dividends.percent, data.kinds.dividends.systemPool, data.kinds.dividends.saved], [35, 35000, null]);
  assert.deepEqual(data.members, []);
  assert.deepEqual((await memberA.get(`${API}/me`)).data.data, []);
});

test('distributions: administrators only, except the member reading their own', { skip }, async () => {
  assert.equal((await memberA.get(`${API}?year=${YEAR}`)).status, 403);
  assert.equal((await memberA.put(memberUrl('patronage', members.a), { allMembersTotal: '1', memberTotal: '1' })).status, 403);
  assert.equal((await admin.get(`${API}/me`)).status, 403);
  assert.equal((await new Client().get(`${API}?year=${YEAR}`)).status, 401);
});

test('distributions: pool / total of all members = rate; rate x member total = the amount', { skip }, async () => {
  const saved = await admin.put(memberUrl('patronage', members.a), { allMembersTotal: '1000000', memberTotal: '20000' });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.data.rate, 0.035);
  assert.equal(saved.data.data.amount, 700);
  const audit = await pool.query(`SELECT description FROM audit_logs WHERE action = 'DISTRIBUTION_SAVED' AND entity_id = $1`, [`patronage:${YEAR}:${members.a}`]);
  assert.match(audit.rows[0].description, /Patronage refund 2005 of Ana Abad \(DIST-001\): pool PHP 35,000\.00 \/ all members PHP 1,000,000\.00 x member PHP 20,000\.00 = PHP 700\.00/);

  assert.equal((await admin.put(memberUrl('patronage', members.b), { allMembersTotal: '1000000', memberTotal: '500000' })).data.data.amount, 17500);
  const { data } = (await admin.get(`${API}?year=${YEAR}`)).data;
  assert.deepEqual(data.kinds.patronage.saved && [data.kinds.patronage.saved.pool, data.kinds.patronage.saved.allMembersTotal], [35000, 1000000]);
  assert.deepEqual([data.kinds.patronage.members, data.kinds.patronage.totalAmount], [2, 18200]);
  assert.deepEqual(data.members.map((row) => [row.name, row.patronage?.amount, row.dividends]), [['Ana Abad', 700, null], ['Ben Bautista', 17500, null]]);
});

test('distributions: wrong figures, kinds, years and members are refused', { skip }, async () => {
  const cases = [
    [memberUrl('patronage', members.a), { allMembersTotal: '100', memberTotal: '200' }, 400, /cannot be more than the total of all members/],
    [memberUrl('patronage', members.a), { allMembersTotal: '0', memberTotal: '0' }, 400, /more than 0/],
    [memberUrl('patronage', members.a), { allMembersTotal: '10.555', memberTotal: '1' }, 400, /2 decimals/],
    [memberUrl('patronage', members.a), { allMembersTotal: '100', memberTotal: '-1' }, 400, /0 or more/],
    // Ben's 500,000 is already saved: the total of all members cannot go below it.
    [memberUrl('patronage', members.a), { allMembersTotal: '100000', memberTotal: '20000' }, 400, /Ben Bautista's total .* PHP 500,000\.00/],
    [memberUrl('bonus', members.a), { allMembersTotal: '100', memberTotal: '1' }, 400, /Unknown kind/],
    [memberUrl('patronage', members.a, 1999), { allMembersTotal: '100', memberTotal: '1' }, 400, /Choose a year/],
    [memberUrl('patronage', members.a, new Date().getFullYear() + 1), { allMembersTotal: '100', memberTotal: '1' }, 400, /Choose a year/],
    [memberUrl('patronage', members.archived), { allMembersTotal: '1000000', memberTotal: '1' }, 404, /Member not found/],
    [memberUrl('patronage', 999999), { allMembersTotal: '1000000', memberTotal: '1' }, 404, /Member not found/],
  ];
  for (const [url, body, status, message] of cases) {
    const response = await admin.put(url, body);
    assert.equal(response.status, status, `${url} ${JSON.stringify(body)}: ${JSON.stringify(response.data)}`);
    assert.match(response.data.message, message);
  }
  // Nothing changed.
  assert.equal((await admin.get(`${API}?year=${YEAR}`)).data.data.kinds.patronage.totalAmount, 18200);
});

test('distributions: changing the total of all members, and a new pool from the Cash Ledger, change every member', { skip }, async () => {
  assert.equal((await admin.put(`${API}/patronage/${YEAR}`, { allMembersTotal: '400000' })).status, 400, 'below Ben\'s 500,000');
  assert.equal((await admin.put(`${API}/dividends/${YEAR}`, { allMembersTotal: '1000' })).status, 404, 'no dividends entered yet');

  // More income in the ledger for the year: the pool doubles, but the saved one is kept until the next save.
  await ledgerEntry('receipt', `${YEAR}-09-01`, 100000);
  let { data } = (await admin.get(`${API}?year=${YEAR}`)).data;
  assert.deepEqual([data.kinds.patronage.systemPool, data.kinds.patronage.saved.pool, data.kinds.patronage.totalAmount], [70000, 35000, 18200]);

  const updated = await admin.put(`${API}/patronage/${YEAR}`, { allMembersTotal: '2000000' });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.deepEqual([updated.data.data.pool, updated.data.data.allMembersTotal, updated.data.data.rate], [70000, 2000000, 0.035]);
  ({ data } = (await admin.get(`${API}?year=${YEAR}`)).data);
  assert.deepEqual(data.members.map((row) => row.patronage.amount), [700, 17500]);
});

test('distributions: the member sees their own on the dashboard, newest year first', { skip }, async () => {
  assert.equal((await admin.put(memberUrl('dividends', members.a), { allMembersTotal: '300000', memberTotal: '10000.50' })).status, 200);
  const mine = (await memberA.get(`${API}/me`)).data.data;
  // 70,000 / 300,000 x 10,000.50 = 2,333.45
  assert.deepEqual(mine.map(({ kind, label, year, memberTotal, amount }) => ({ kind, label, year, memberTotal, amount })), [
    { kind: 'patronage', label: 'Patronage refund', year: YEAR, memberTotal: 20000, amount: 700 },
    { kind: 'dividends', label: 'Dividends', year: YEAR, memberTotal: 10000.5, amount: 2333.45 },
  ]);
  assert.ok(!JSON.stringify(mine).includes('Ben'), 'only their own');
});

test('distributions: deleting a member\'s entry; the year\'s figures go with the last one', { skip }, async () => {
  assert.equal((await admin.delete(memberUrl('patronage', members.b))).status, 200);
  assert.equal((await admin.delete(memberUrl('patronage', members.b))).status, 404);
  let { data } = (await admin.get(`${API}?year=${YEAR}`)).data;
  assert.deepEqual([data.kinds.patronage.members, data.kinds.patronage.saved.allMembersTotal], [1, 2000000]);
  assert.equal((await admin.delete(memberUrl('patronage', members.a))).status, 200);
  ({ data } = (await admin.get(`${API}?year=${YEAR}`)).data);
  assert.equal(data.kinds.patronage.saved, null);
  assert.equal(data.kinds.dividends.members, 1);
  assert.deepEqual((await memberA.get(`${API}/me`)).data.data.map((row) => row.kind), ['dividends']);
  const audit = await pool.query(`SELECT COUNT(*)::int AS n FROM audit_logs WHERE action = 'DISTRIBUTION_DELETED'`);
  assert.equal(audit.rows[0].n, 2);
});

test('distributions: a year the Cash Ledger does not have gives no pools', { skip }, async () => {
  const { data } = (await admin.get(`${API}?year=${YEAR - 1}`)).data;
  assert.equal(data.netIncome, 0);
  assert.deepEqual(data.ledger, { exists: false, receipts: 0, disbursements: 0 });
  assert.deepEqual([data.kinds.patronage.systemPool, data.kinds.dividends.systemPool], [0, 0]);
});

test('cash ledger income: receipts, disbursements and net by category, and the pools taken from it', { skip }, async () => {
  const response = await admin.get(`/api/cash-ledger/income?year=${YEAR}`);
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const { data } = response.data;
  assert.deepEqual([data.exists, data.receipts, data.disbursements, data.net], [true, 230000, 30000, 200000]);
  assert.equal(data.income.length, 1);
  assert.equal(data.income[0].amount, 230000);
  assert.equal(data.expenses[0].amount, 30000);
  assert.ok(data.years.includes(YEAR));
  assert.equal(data.statutoryFunds.reduce((sum, fund) => sum + fund.amount, 0), 60000);
  assert.deepEqual(data.shares.map((share) => [share.key, share.percent, share.amount]), [['dividends', 35, 70000], ['patronage', 35, 70000]]);
  assert.equal((await admin.get('/api/cash-ledger/income?year=abc')).status, 400);
  assert.equal((await memberA.get(`/api/cash-ledger/income?year=${YEAR}`)).status, 403);
});
