// Financial Record API against a real PostgreSQL database (see integration.test.js
// for how to run it): TEST_DATABASE_URL must point at a disposable, migrated database.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DB = process.env.TEST_DATABASE_URL;
const skip = !TEST_DB && 'TEST_DATABASE_URL not set';
const ORIGIN = 'http://localhost:5173';

let baseUrl;
let server;
let pool;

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
}

const first = new Client();
const second = new Client();
const API = '/api/financial-records';

async function adminAccount(username, fullName) {
  const { hashPassword } = await import('../src/utils/password.js');
  await pool.query(`INSERT INTO users (username, email, password_hash, role, account_status, must_change_password, full_name)
                    VALUES ($1, $2, $3, 'ADMIN', 'ACTIVE', FALSE, $4) ON CONFLICT DO NOTHING`,
  [username, `${username}@acifac.local`, await hashPassword('RecordPass1!'), fullName]);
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
  pool = getPool();
  await pool.query('DELETE FROM financial_record_books');
  await adminAccount('recordone', 'Record Keeper One');
  await adminAccount('recordtwo', 'Record Keeper Two');
  server = createApp().listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  for (const [client, username] of [[first, 'recordone'], [second, 'recordtwo']]) {
    const login = await client.post('/api/auth/login', { usernameOrEmail: username, password: 'RecordPass1!' });
    assert.equal(login.status, 200, JSON.stringify(login.data));
  }
});

after(async () => {
  if (skip) return;
  server?.close();
  await pool?.end();
});

const book = (machine, rows = 1) => ({
  version: 1,
  activeSheetId: 's1',
  sheets: [{ id: 's1', machine, period: '', rates: {}, rows: Array.from({ length: rows }, (_, index) => ({ id: `r${index}`, date: '2026-12-01', client: 'Juan', values: { ani: '100' }, manual: {} })) }],
});

test('financial record: nothing saved yet; signed-in administrators only; harvesters or trucking', { skip }, async () => {
  assert.equal((await new Client().get(`${API}/harvesters`)).status, 401);
  const empty = await first.get(`${API}/harvesters`);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.data, { book: null, version: 0, savedBy: null, savedAt: null });
  assert.equal((await first.get(`${API}/payroll`)).status, 400);
  assert.equal((await first.put(`${API}/harvesters`, { book: { sheets: [] }, baseVersion: 0 })).status, 400);
  assert.equal((await first.put(`${API}/harvesters`, { book: book('YANMAR') })).status, 400);
});

test('financial record: one admin saves, another opens it; a save from an older copy is refused until replaced', { skip }, async () => {
  const saved = await first.put(`${API}/harvesters`, { book: book('YANMAR', 3), baseVersion: 0 });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.data.version, 1);
  assert.equal(saved.data.data.savedBy, 'Record Keeper One');

  const opened = (await second.get(`${API}/harvesters`)).data.data;
  assert.equal(opened.version, 1);
  assert.equal(opened.book.sheets[0].machine, 'YANMAR');
  assert.equal(opened.book.sheets[0].rows.length, 3);

  // The second admin saves from version 1; the first, still on version 1, is refused.
  assert.equal((await second.put(`${API}/harvesters`, { book: book('KUBOTA'), baseVersion: 1 })).data.data.version, 2);
  const stale = await first.put(`${API}/harvesters`, { book: book('YANMAR', 4), baseVersion: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'STALE_COPY');
  assert.equal(stale.data.version, 2);
  assert.equal(stale.data.savedBy, 'Record Keeper Two');
  assert.equal((await first.get(`${API}/harvesters`)).data.data.book.sheets[0].machine, 'KUBOTA');

  const replaced = await first.put(`${API}/harvesters`, { book: book('YANMAR', 4), baseVersion: 1, replace: true });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.data.data.version, 3);
  assert.equal((await second.get(`${API}/harvesters`)).data.data.book.sheets[0].rows.length, 4);

  // The trucking record is kept apart.
  assert.equal((await second.get(`${API}/trucking`)).data.data.version, 0);

  const audit = (await pool.query(`SELECT description FROM audit_logs WHERE action = 'FINANCIAL_RECORD_SAVED' AND entity_id = 'harvesters' ORDER BY id`)).rows;
  assert.equal(audit.length, 3);
  assert.match(audit[2].description, /4 rows \(replaced the copy Record Keeper Two saved\)/);
});

test('financial record: a record over 1 MB is accepted (other requests stay at 1 MB)', { skip }, async () => {
  const big = book('BIG', 15000);
  assert.ok(JSON.stringify(big).length > 1024 * 1024);
  const saved = await first.put(`${API}/trucking`, { book: big, baseVersion: 0 });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal((await second.get(`${API}/trucking`)).data.data.book.sheets[0].rows.length, 15000);
});
