// The every-3-seconds check (GET /api/events/changes) for the tables migration 096
// added and the Cash Ledger, against a real PostgreSQL database (see integration.test.js for how to run it): TEST_DATABASE_URL must point at a disposable, migrated database.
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
  post(url, body) { return this.request('POST', url, body ?? {}); }
  put(url, body) { return this.request('PUT', url, body ?? {}); }
  patch(url, body) { return this.request('PATCH', url, body ?? {}); }
  delete(url) { return this.request('DELETE', url); }
}

const office = new Client();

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
  await pool.query(`INSERT INTO users (username, email, password_hash, role, account_status, must_change_password, full_name)
                    VALUES ('liveoffice', 'live@acifac.local', $1, 'ADMIN', 'ACTIVE', FALSE, 'Ms. A Treasurer')
                    ON CONFLICT DO NOTHING`, [await hashPassword('LivePass1!')]);
  server = createApp().listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await office.post('/api/auth/login', { usernameOrEmail: 'liveoffice', password: 'LivePass1!' });
  assert.equal(login.status, 200, JSON.stringify(login.data));
});

after(async () => {
  if (skip) return;
  server?.close();
  await pool?.end();
});

// The tables that changed while `work` ran, as this admin's browser would hear of them.
async function changedBy(work) {
  const { cursor } = (await office.get('/api/events/changes')).data;
  const seen = new Set((await office.get(`/api/events/changes?after=${cursor}`)).data.changes.map((change) => change.id));
  await work();
  const { changes } = (await office.get(`/api/events/changes?after=${cursor}`)).data;
  return changes.filter((change) => !seen.has(change.id)).map((change) => change.table);
}

test('live updates: the ledger, saved records and Kadiwa branches are announced once per change', { skip }, async () => {
  let year;
  // The Cash Ledger has no triggers: the app announces each save, right after its answer.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await changedBy(async () => {
    const added = await office.post('/api/cash-ledger/years', { year: 2051, beginningBalance: '100' });
    assert.equal(added.status, 201, JSON.stringify(added.data));
    year = added.data.data;
    await settle();
  }), ['cash_ledger']);
  // A refused save announces nothing.
  assert.deepEqual(await changedBy(async () => {
    assert.ok((await office.post('/api/cash-ledger/years', { year: 2051, beginningBalance: '100' })).status >= 400);
    await settle();
  }), []);

  // Many rows in one statement are one signal.
  assert.deepEqual(await changedBy(() => pool.query("INSERT INTO policies (title, items) SELECT 'Live ' || n, '[]'::jsonb FROM generate_series(1, 1500) n")), ['policies']);
  await pool.query("DELETE FROM policies WHERE title LIKE 'Live %'");
  assert.equal((await office.delete(`/api/cash-ledger/years/${year.id}`)).status, 200);
  await settle();

  assert.deepEqual(await changedBy(() => pool.query("UPDATE kadiwa_branches SET name = name WHERE id = 1")), ['kadiwa_branches']);
  assert.deepEqual(await changedBy(() => pool.query("UPDATE financial_record_books SET kind = kind")), ['financial_record_books']);

  // Only looking changes nothing, so an open page never refreshes itself in a loop.
  assert.deepEqual(await changedBy(async () => {
    for (const path of ['/api/cash-ledger/years', '/api/cash-ledger/categories', '/api/cash-ledger/income', '/api/kadiwa/branches', '/api/org-chart', '/api/about', '/api/policies', '/api/legal-documents']) {
      assert.equal((await office.get(path)).status, 200, path);
    }
  }), []);
});

test('live updates: money tables stay with the office, the About pages reach everyone', { skip }, async () => {
  const { canReceiveEvent } = await import('../src/services/events.js');
  const member = { role: 'MEMBER', member_id: 1, user_id: 1 };
  const vendor = { role: 'VENDOR', user_id: 2 };
  for (const table of ['cash_ledger', 'financial_record_books', 'kadiwa_branches', 'kadiwa_sale_members']) {
    assert.deepEqual([canReceiveEvent({ role: 'ADMIN' }, { table }), canReceiveEvent(member, { table }), canReceiveEvent(vendor, { table })], [true, false, false], table);
  }
  for (const table of ['org_chart_entries', 'org_chart_committees', 'about_content', 'policies', 'legal_documents']) {
    assert.deepEqual([canReceiveEvent({ role: 'ADMIN' }, { table }), canReceiveEvent(member, { table }), canReceiveEvent(vendor, { table })], [true, true, true], table);
  }
});
