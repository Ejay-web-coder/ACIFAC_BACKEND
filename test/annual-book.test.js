// Annual Book and the operation year against a real PostgreSQL database (see
// integration.test.js for how to run it): TEST_DATABASE_URL must point at a
// disposable, migrated database. The year used (2007) is far from every other
// test's: one member joins in it, pays PHP 500 of share capital, deposits PHP
// 2,000 and withdraws PHP 300 of savings, and the office records PHP 1,500 of
// other income (the net income of operation) and a Cash Ledger year with PHP
// 9,000 of receipts and PHP 4,000 of disbursements (overall income PHP 5,000).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DB = process.env.TEST_DATABASE_URL;
const skip = !TEST_DB && 'TEST_DATABASE_URL not set';
const ORIGIN = 'http://localhost:5173';
const YEAR = 2007;
const API = '/api/annual-book';

let baseUrl;
let server;
let pool;
let memberId;
let lastYear;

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
  post(url, body) { return this.request('POST', url, body ?? {}); }
}

const admin = new Client();
const member = new Client();

async function ledgerEntry(entryType, date, amount) {
  const type = entryType === 'receipt' ? 'income' : 'expense';
  const category = (await pool.query('SELECT id FROM ledger_categories WHERE type = $1 ORDER BY sort_order, id LIMIT 1', [type])).rows[0].id;
  const entry = (await pool.query(
    `INSERT INTO ledger_entries (year_id, entry_date, entry_type, particulars) SELECT id, $1, $2, 'Annual Book test' FROM ledger_years WHERE year = ${YEAR} RETURNING id`,
    [date, entryType]
  )).rows[0].id;
  await pool.query('INSERT INTO ledger_entry_lines (entry_id, category_id, amount) VALUES ($1, $2, $3)', [entry, category, amount]);
}

const dropLedgerYear = async () => {
  await pool.query(`DELETE FROM ledger_entries WHERE year_id IN (SELECT id FROM ledger_years WHERE year = ${YEAR})`);
  await pool.query(`DELETE FROM ledger_years WHERE year = ${YEAR}`);
};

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
  const { todayDateOnly } = await import('../src/utils/dates.js');
  pool = getPool();
  lastYear = Number(todayDateOnly().slice(0, 4)) - 1;
  await pool.query('DELETE FROM annual_books');
  await dropLedgerYear();
  memberId = (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, phone, address, membership_date, share_capital, status, farm_area_ha, date_of_birth)
     VALUES ('BOOK-001', 'Bea', 'Bello', NULL, 'Purok 1', '${YEAR}-03-01', 0, 'active', 1, '1980-01-01') RETURNING id`
  )).rows[0].id;
  await pool.query(`INSERT INTO share_contributions (member_id, amount, contribution_date, payment_method) VALUES ($1, 500, '${YEAR}-03-01', 'Cash')`, [memberId]);
  await pool.query(`INSERT INTO savings_transactions (member_id, transaction_type, amount, transaction_date) VALUES ($1, 'deposit', 2000, '${YEAR}-04-01'), ($1, 'withdrawal', 300, '${YEAR}-05-01')`, [memberId]);
  await pool.query(`INSERT INTO other_income (received_on, source, amount) VALUES ('${YEAR}-06-01', 'Annual Book test', 1500)`);
  // Something in the year that ended, so the system saves it by itself.
  await pool.query(`INSERT INTO other_income (received_on, source, amount) VALUES ('${lastYear}-12-30', 'Annual Book test', 250)`);
  await pool.query(`INSERT INTO ledger_years (year, beginning_balance) VALUES (${YEAR}, 1000)`);
  await ledgerEntry('receipt', `${YEAR}-06-01`, 9000);
  await ledgerEntry('disbursement', `${YEAR}-06-15`, 4000);
  await pool.query(`INSERT INTO users (username, email, password_hash, role, account_status, must_change_password, full_name)
                    VALUES ('bookadmin', 'bookadmin@acifac.local', $1, 'ADMIN', 'ACTIVE', FALSE, 'Book Admin') ON CONFLICT DO NOTHING`, [await hashPassword('BookPass1!')]);
  await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status, must_change_password)
                    VALUES ($1, 'book.bea', NULL, $2, 'MEMBER', 'ACTIVE', FALSE)`, [memberId, await hashPassword('BeaBook1!')]);
  server = createApp().listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await admin.post('/api/auth/login', { usernameOrEmail: 'bookadmin', password: 'BookPass1!' })).status, 200);
  assert.equal((await member.post('/api/auth/login', { usernameOrEmail: 'book.bea', password: 'BeaBook1!' })).status, 200);
});

// The suite shares one database: leave nothing behind.
after(async () => {
  if (skip) return;
  server?.close();
  if (pool) {
    await pool.query(`DELETE FROM users WHERE username IN ('bookadmin', 'book.bea')`);
    await pool.query('DELETE FROM share_contributions WHERE member_id = $1', [memberId]);
    await pool.query('DELETE FROM savings_transactions WHERE member_id = $1', [memberId]);
    await pool.query(`DELETE FROM members WHERE member_number LIKE 'BOOK-%'`);
    await pool.query(`DELETE FROM other_income WHERE source = 'Annual Book test'`);
    await pool.query('DELETE FROM annual_books');
    await dropLedgerYear();
    await pool.end();
  }
});

test('annual book: administrators only', { skip }, async () => {
  assert.equal((await member.get(API)).status, 403);
  assert.equal((await member.get(`${API}/${YEAR}`)).status, 403);
  assert.equal((await member.post(`${API}/${YEAR}`)).status, 403);
});

test('annual book: the year that ended is saved by itself, the current year is shown live', { skip }, async () => {
  const response = await admin.get(API);
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const { currentYear, current, years } = response.data.data;
  assert.equal(currentYear, lastYear + 1);
  assert.equal(current.year, currentYear);
  const ended = years.find((row) => row.year === lastYear);
  assert.ok(ended, 'the year that ended is in the book');
  assert.equal(ended.autoSaved, true);
  assert.equal(ended.savedBy, null);
  assert.ok(ended.netIncome >= 250);
  // 2007 was never saved: only the year that ended is saved by itself.
  assert.equal(years.some((row) => row.year === YEAR), false);
});

test('annual book: a year\'s figures, saved and saved again with late entries', { skip }, async () => {
  let response = await admin.get(`${API}/${YEAR}`);
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(response.data.data.saved, null);
  assert.equal(response.data.data.isCurrent, false);
  const live = response.data.data.live;
  assert.equal(live.netIncome.total, 1500);
  assert.equal(live.netIncome.others.recorded, 1500);
  assert.deepEqual(live.overallIncome, { exists: true, receipts: 9000, disbursements: 4000, net: 5000 });
  assert.deepEqual(live.savings, { deposits: 2000, withdrawals: 300, net: 1700 });
  assert.deepEqual(live.shareCapital, { contributions: 1, paid: 500 });
  assert.equal(live.members.joined, 1);
  assert.equal(live.kadiwa.sales, 0);
  assert.equal(live.carriedOver.savings >= 1700, true);

  response = await admin.post(`${API}/${YEAR}`);
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(response.data.data.autoSaved, false);
  assert.equal(response.data.data.savedBy, 'Book Admin');
  assert.equal(response.data.data.figures.netIncome.total, 1500);

  // An entry typed late: the live figures take it in, the saved ones only once saved again.
  await pool.query(`INSERT INTO other_income (received_on, source, amount) VALUES ('${YEAR}-12-31', 'Annual Book test', 500)`);
  response = await admin.get(`${API}/${YEAR}`);
  assert.equal(response.data.data.saved.figures.netIncome.total, 1500);
  assert.equal(response.data.data.live.netIncome.total, 2000);
  assert.equal((await admin.post(`${API}/${YEAR}`)).data.data.figures.netIncome.total, 2000);
  const list = (await admin.get(API)).data.data.years;
  assert.equal(list.find((row) => row.year === YEAR).netIncome, 2000);
  assert.equal(list.find((row) => row.year === YEAR).overallIncome, 5000);

  const audit = await pool.query(`SELECT description FROM audit_logs WHERE action = 'ANNUAL_BOOK_SAVED' AND entity_id = $1 ORDER BY id`, [String(YEAR)]);
  assert.equal(audit.rows.length, 2);
  assert.match(audit.rows[1].description, /Saved again/);
});

test('annual book: the current year and wrong years are refused', { skip }, async () => {
  assert.equal((await admin.post(`${API}/${lastYear + 1}`)).status, 400);
  assert.equal((await admin.post(`${API}/${lastYear + 2}`)).status, 400);
  assert.equal((await admin.get(`${API}/1999`)).status, 400);
  assert.equal((await admin.get(`${API}/abc`)).status, 400);
});

test('operation year: the dashboard counts the year picked; balances carry over', { skip }, async () => {
  const all = (await admin.get('/api/admin/dashboard')).data.stats;
  const response = await admin.get(`/api/admin/dashboard?year=${YEAR}`);
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const stats = response.data.stats;
  assert.equal(stats.year, YEAR);
  assert.equal(stats.netIncome, 2000);
  assert.equal(stats.overallIncome.year, YEAR);
  assert.equal(stats.overallIncome.net, 5000);
  // The capital and the balances are the same whatever the year, but for the share capital in the
  // Capital card, which is the operation year's contributions only.
  const sharePart = (capital) => capital.parts.find((part) => part.key === 'shareCapital').amount;
  assert.equal(sharePart(stats.capital), stats.shareCapitalByYear.added);
  assert.equal(sharePart(all.capital), all.shareCapitalByYear.added);
  assert.equal(Math.round((stats.capital.total - sharePart(stats.capital)) * 100), Math.round((all.capital.total - sharePart(all.capital)) * 100));
  assert.equal(stats.savings, all.savings);
  assert.equal(stats.shareCapital, all.shareCapital);
  // The Share Capital card: up to December 31 of the year before, plus the PHP 500 paid in the year.
  assert.equal(stats.shareCapitalByYear.year, YEAR);
  assert.equal(stats.shareCapitalByYear.added, 500);
  assert.ok(stats.shareCapitalByYear.carried + stats.shareCapitalByYear.added <= all.shareCapital);
  const now = all.shareCapitalByYear;
  assert.equal(Math.round((now.carried + now.added) * 100), Math.round(all.shareCapital * 100));
  assert.equal((await admin.get('/api/admin/dashboard?year=19')).status, 400);
});

test('operation year: the operation lists take ?year= and refuse a wrong one', { skip }, async () => {
  for (const url of ['/api/kadiwa', '/api/machinery', '/api/admin/loans', '/api/admin/loan-payments', '/api/members/savings', '/api/payment-submissions?status=all']) {
    const join = url.includes('?') ? '&' : '?';
    const response = await admin.get(`${url}${join}year=${YEAR}`);
    assert.equal(response.status, 200, `${url}: ${JSON.stringify(response.data)}`);
    assert.equal((await admin.get(`${url}${join}year=1`)).status, 400, url);
  }
  const savings = (await admin.get(`/api/members/savings?year=${YEAR}&memberId=${memberId}`)).data;
  assert.equal(savings.data.length, 2);
  // The balance is all years.
  assert.equal(savings.summary.totalAmount, 1700);
  assert.equal((await admin.get(`/api/members/savings?year=${YEAR + 1}&memberId=${memberId}`)).data.data.length, 0);
  const kadiwa = (await admin.get(`/api/kadiwa/sales?overall=true&year=${YEAR}`));
  assert.equal(kadiwa.status, 200, JSON.stringify(kadiwa.data));
  assert.equal(kadiwa.data.from, `${YEAR}-01-01`);
  assert.equal(kadiwa.data.to, `${YEAR}-12-31`);
});
