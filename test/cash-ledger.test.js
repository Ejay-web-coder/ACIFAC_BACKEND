// Cash Ledger API against a real PostgreSQL database (see integration.test.js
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
  post(url, body) { return this.request('POST', url, body ?? {}); }
  put(url, body) { return this.request('PUT', url, body ?? {}); }
  patch(url, body) { return this.request('PATCH', url, body ?? {}); }
  delete(url) { return this.request('DELETE', url); }
}

const office = new Client();
const API = '/api/cash-ledger';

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
                    VALUES ('ledgeroffice', 'ledger@acifac.local', $1, 'ADMIN', 'ACTIVE', FALSE, 'Ms. A Treasurer')
                    ON CONFLICT DO NOTHING`, [await hashPassword('LedgerPass1!')]);
  server = createApp().listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await office.post('/api/auth/login', { usernameOrEmail: 'ledgeroffice', password: 'LedgerPass1!' });
  assert.equal(login.status, 200, JSON.stringify(login.data));
});

after(async () => {
  if (skip) return;
  server?.close();
  await pool?.end();
});

const cents = (text) => Math.round(Number(text) * 100);
const yearOf = async (year) => (await office.get(`${API}/years`)).data.data.find((row) => row.year === year);
const categoriesByName = async () => new Map((await office.get(`${API}/categories`)).data.data.map((row) => [row.name, row]));

test('cash ledger: seeded year and categories; only signed-in office accounts', { skip }, async () => {
  assert.equal((await new Client().get(`${API}/years`)).status, 401);
  const y2026 = await yearOf(2026);
  assert.equal(y2026.beginningBalance, '142296.00');
  assert.equal(y2026.isClosed, false);
  const categories = (await office.get(`${API}/categories`)).data.data;
  const income = categories.filter((row) => row.type === 'income').map((row) => row.name);
  const expense = categories.filter((row) => row.type === 'expense').map((row) => row.name);
  assert.equal(income.length, 11);
  assert.equal(expense.length, 40);
  assert.deepEqual(income.slice(0, 3), ['Share Capital', 'Members Fee', 'Rotor Collection']);
  assert.equal(income.at(-1), 'Poultry Sales');
  assert.equal(expense[0], 'Representation');
  assert.equal(expense.at(-1), 'Social Community Service');
});

test('cash ledger: entries, validation, running totals from the lines, edit, delete and history', { skip }, async () => {
  const auditBefore = Number((await pool.query('SELECT COUNT(*) FROM audit_logs')).rows[0].count);
  const year = await yearOf(2026);
  const cat = await categoriesByName();
  const receipt = {
    yearId: year.id, entryDate: '2026-01-05', entryType: 'receipt', particulars: 'Poultry  sales', orNo: '768',
    lines: [{ categoryId: cat.get('Poultry Sales').id, amount: '688,211' }, { categoryId: cat.get('Members Fee').id, amount: 100.5 }],
  };
  const created = await office.post(`${API}/entries`, receipt);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.data.particulars, 'Poultry sales');
  assert.deepEqual(created.data.data.lines.map((line) => line.amount), ['688211.00', '100.50']);
  assert.equal(created.data.data.createdBy, 'Ms. A Treasurer');

  const fail = async (body, status, pattern) => {
    const result = await office.post(`${API}/entries`, { ...receipt, orNo: '9999', ...body });
    assert.equal(result.status, status, JSON.stringify(result.data));
    assert.match(result.data.message, pattern);
  };
  await fail({ entryDate: '2025-12-31' }, 400, /must be in 2026/);
  await fail({ particulars: '  ' }, 400, /particulars/);
  await fail({ orNo: '' }, 400, /OR#/);
  await fail({ orNo: '768' }, 409, /OR# 768 is already used/);
  await fail({ lines: [] }, 400, /at least one amount/);
  await fail({ lines: [{ categoryId: cat.get('Transpo').id, amount: '5' }] }, 400, /expense category/);
  await fail({ lines: [{ categoryId: cat.get('Grants').id, amount: '1.005' }] }, 400, /two decimals/);
  await fail({ lines: [{ categoryId: cat.get('Grants').id, amount: '0' }] }, 400, /greater than zero/);
  await fail({ lines: [{ categoryId: cat.get('Grants').id, amount: '1' }, { categoryId: cat.get('Grants').id, amount: '2' }] }, 400, /two lines/);

  const disbursement = {
    yearId: year.id, entryDate: '2026-01-03', entryType: 'disbursement', particulars: 'E.Salgado', cvNo: '101', orNo: '555',
    lines: [{ categoryId: cat.get('Members Withdrawal').id, amount: '838587' }, { categoryId: cat.get('Transpo').id, amount: '0.01' }],
  };
  const paid = await office.post(`${API}/entries`, disbursement);
  assert.equal(paid.status, 201, JSON.stringify(paid.data));
  assert.equal(paid.data.data.orNo, null, 'a disbursement has no OR#');
  assert.equal((await office.post(`${API}/entries`, { ...disbursement, cvNo: '101' })).status, 409, 'CV# unique in the year');
  const second = await office.post(`${API}/entries`, { ...disbursement, cvNo: null, entryDate: '2026-01-05', lines: [{ categoryId: cat.get('Misc').id, amount: '50' }] });
  assert.equal(second.status, 201);

  // Ledger order: by date, then by the order entered.
  let book = (await office.get(`${API}/years/${year.id}/entries`)).data.data;
  assert.deepEqual(book.entries.map((entry) => entry.id), [paid.data.data.id, created.data.data.id, second.data.data.id]);
  assert.equal(book.year.receipts, '688311.50');
  assert.equal(book.year.disbursements, '838637.01');
  assert.equal(cents(book.year.endingBalance), 14229600 + 68831150 - 83863701);

  // Editing changes the totals; the history keeps both versions.
  const edited = await office.put(`${API}/entries/${created.data.data.id}`, { ...receipt, lines: [{ categoryId: cat.get('Poultry Sales').id, amount: '700000' }] });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  book = (await office.get(`${API}/years/${year.id}/entries`)).data.data;
  assert.equal(book.year.receipts, '700000.00');
  const history = (await office.get(`${API}/entries/${created.data.data.id}/history`)).data.data;
  assert.deepEqual(history.events.map((event) => event.action), ['UPDATED', 'CREATED']);
  assert.equal(history.events[0].oldValues.total, '688311.50');
  assert.equal(history.events[0].newValues.total, '700000.00');
  assert.equal(history.events[0].userName, 'Ms. A Treasurer');

  // Changing a receipt into a disbursement drops its OR# and needs expense categories.
  assert.equal((await office.put(`${API}/entries/${second.data.data.id}`, { ...disbursement, cvNo: null, entryType: 'receipt', orNo: '769', lines: [{ categoryId: cat.get('Misc').id, amount: '50' }] })).status, 400);

  assert.equal((await office.delete(`${API}/entries/${second.data.data.id}`)).status, 200);
  assert.equal((await office.get(`${API}/entries/${second.data.data.id}`)).status, 404);
  const gone = (await office.get(`${API}/entries/${second.data.data.id}/history`)).data.data.events;
  assert.equal(gone[0].action, 'DELETED');
  assert.equal(gone[0].oldValues.particulars, 'E.Salgado');

  // Autocomplete and "Load categories from last entry of this payee".
  const names = (await office.get(`${API}/particulars`)).data.data.map((row) => row.name);
  assert.ok(names.includes('E.Salgado') && names.includes('Poultry sales'));
  const last = (await office.get(`${API}/last-entry?particulars=e.salgado&type=disbursement`)).data.data;
  assert.deepEqual(last.lines.map((line) => line.categoryId), [cat.get('Members Withdrawal').id, cat.get('Transpo').id]);
  assert.equal((await office.get(`${API}/last-entry?particulars=nobody&type=disbursement`)).data.data, null);

  // Nothing went to the system's audit log: the module keeps its own history.
  assert.equal(Number((await pool.query('SELECT COUNT(*) FROM audit_logs')).rows[0].count), auditBefore);
});

test('cash ledger: categories are added, renamed, reordered and deactivated; a used one is never deleted', { skip }, async () => {
  const year = await yearOf(2026);
  const added = await office.post(`${API}/categories`, { type: 'expense', name: '  Water   Bill ' });
  assert.equal(added.status, 201);
  assert.equal(added.data.data.name, 'Water Bill');
  assert.equal((await office.post(`${API}/categories`, { type: 'expense', name: 'water bill' })).status, 409);
  const renamed = await office.patch(`${API}/categories/${added.data.data.id}`, { name: 'Water' });
  assert.equal(renamed.data.data.name, 'Water');

  const expense = (await office.get(`${API}/categories`)).data.data.filter((row) => row.type === 'expense');
  const order = [added.data.data.id, ...expense.map((row) => row.id).filter((id) => id !== added.data.data.id)];
  assert.equal((await office.put(`${API}/categories/order`, { type: 'expense', ids: order.slice(1) })).status, 409, 'every category of the type is needed');
  assert.equal((await office.put(`${API}/categories/order`, { type: 'expense', ids: order })).status, 200);
  assert.equal((await office.get(`${API}/categories`)).data.data.find((row) => row.type === 'expense').name, 'Water');

  const entry = await office.post(`${API}/entries`, {
    yearId: year.id, entryDate: '2026-02-01', entryType: 'disbursement', particulars: 'Water district', lines: [{ categoryId: added.data.data.id, amount: '320' }],
  });
  assert.equal(entry.status, 201);
  const refused = await office.delete(`${API}/categories/${added.data.data.id}`);
  assert.equal(refused.status, 409);
  assert.match(refused.data.message, /Deactivate it instead/);
  assert.equal((await office.patch(`${API}/categories/${added.data.data.id}`, { isActive: false })).data.data.isActive, false);

  // A deactivated category is not offered for new amounts, but an entry that has it can still be edited.
  const body = { yearId: year.id, entryDate: '2026-02-02', entryType: 'disbursement', particulars: 'Water district', lines: [{ categoryId: added.data.data.id, amount: '10' }] };
  assert.equal((await office.post(`${API}/entries`, body)).status, 400);
  assert.equal((await office.put(`${API}/entries/${entry.data.data.id}`, { ...body, lines: [{ categoryId: added.data.data.id, amount: '330' }] })).status, 200);

  const unused = await office.post(`${API}/categories`, { type: 'income', name: 'Rice Sales' });
  assert.equal((await office.delete(`${API}/categories/${unused.data.data.id}`)).status, 200);
});

test('cash ledger: a closed year is locked; a new year starts from the ending balance of the one before', { skip }, async () => {
  const year = await yearOf(2026);
  const cat = await categoriesByName();
  const entry = (await office.get(`${API}/years/${year.id}/entries`)).data.data.entries[0];
  assert.equal((await office.patch(`${API}/years/${year.id}`, { isClosed: true })).data.data.isClosed, true);
  const body = { yearId: year.id, entryDate: '2026-03-01', entryType: 'receipt', particulars: 'X', orNo: '900', lines: [{ categoryId: cat.get('Grants').id, amount: '1' }] };
  for (const result of [
    await office.post(`${API}/entries`, body),
    await office.put(`${API}/entries/${entry.id}`, { ...body, orNo: entry.orNo ?? '901' }),
    await office.delete(`${API}/entries/${entry.id}`),
    await office.patch(`${API}/years/${year.id}`, { beginningBalance: '1' }),
  ]) {
    assert.equal(result.status, 409);
    assert.match(result.data.message, /2026 is closed/);
  }
  assert.equal((await office.patch(`${API}/years/${year.id}`, { isClosed: false })).data.data.isClosed, false);

  const ending = (await yearOf(2026)).endingBalance;
  const y2027 = await office.post(`${API}/years`, { year: 2027 });
  assert.equal(y2027.status, 201);
  assert.equal(y2027.data.data.beginningBalance, ending);
  assert.equal((await office.post(`${API}/years`, { year: 2027 })).status, 409);
  const typed = await office.post(`${API}/years`, { year: 2030, beginningBalance: '1,000.25' });
  assert.equal(typed.data.data.beginningBalance, '1000.25');
  assert.equal((await office.delete(`${API}/years/${typed.data.data.id}`)).status, 200);
});

test('cash ledger: an import is saved whole or not at all, and can be undone', { skip }, async () => {
  const year = await yearOf(2026);
  const cat = await categoriesByName();
  const before = await yearOf(2026);
  const entries = [
    { source: 'Row 4', entryDate: '2026-04-01', entryType: 'receipt', particulars: 'Cleofe Galupe', orNo: '769', lines: [{ categoryId: cat.get('Harvester Collection').id, amount: '200382' }] },
    { source: 'Row 5', entryDate: '2026-04-01', entryType: 'disbursement', particulars: 'C. Galupe', lines: [{ categoryId: cat.get('Direct Labor').id, amount: '9104' }, { categoryId: cat.get('Misc').id, amount: '790' }] },
    { source: 'Row 6', entryDate: '2026-04-01', entryType: 'receipt', particulars: 'No OR', lines: [{ categoryId: cat.get('Grants').id, amount: '5' }] },
  ];
  // OR# 768 is already in the ledger: nothing is saved.
  const clash = await office.post(`${API}/years/${year.id}/imports`, { fileName: 'LEDGER.xlsx', entries: [...entries, { ...entries[0], source: 'Row 7', orNo: '768' }] });
  assert.equal(clash.status, 409);
  assert.match(clash.data.message, /Row 7: OR# 768 is already in the ledger/);
  const twice = await office.post(`${API}/years/${year.id}/imports`, { fileName: 'LEDGER.xlsx', entries: [...entries, { ...entries[0], source: 'Row 8' }] });
  assert.match(twice.data.message, /Row 8: OR# 769 is also on Row 4/);
  assert.equal((await yearOf(2026)).entryCount, before.entryCount);
  const badDate = await office.post(`${API}/years/${year.id}/imports`, { entries: [{ ...entries[0], entryDate: '2025-04-16' }] });
  assert.match(badDate.data.message, /Row 4: The date must be in 2026/);

  const imported = await office.post(`${API}/years/${year.id}/imports`, { fileName: 'LEDGER.xlsx', beginningBalance: '150000', entries, summary: { rows: 3 } });
  assert.equal(imported.status, 201, JSON.stringify(imported.data));
  assert.equal(imported.data.data.entryCount, 3);
  let after = await yearOf(2026);
  assert.equal(after.entryCount, before.entryCount + 3);
  assert.equal(after.beginningBalance, '150000.00');
  const book = (await office.get(`${API}/years/${year.id}/entries`)).data.data.entries.filter((entry) => entry.importId === imported.data.data.id);
  assert.deepEqual(book.map((entry) => entry.particulars), ['Cleofe Galupe', 'C. Galupe', 'No OR'], 'same-day entries keep the file order');
  const history = (await office.get(`${API}/entries/${book[0].id}/history`)).data.data;
  assert.equal(history.imported.fileName, 'LEDGER.xlsx');

  // Edited after the import: still undone with it, and counted beforehand.
  await office.put(`${API}/entries/${book[1].id}`, { ...entries[1], yearId: year.id, particulars: 'C. Galupe (fixed)' });
  const listed = (await office.get(`${API}/years/${year.id}/imports`)).data.data[0];
  assert.equal(listed.editedCount, 1);
  assert.equal(listed.remainingCount, 3);

  const undone = await office.delete(`${API}/imports/${imported.data.data.id}`);
  assert.equal(undone.status, 200);
  assert.equal(undone.data.data.removed, 3);
  after = await yearOf(2026);
  assert.equal(after.entryCount, before.entryCount);
  assert.equal(after.beginningBalance, before.beginningBalance, 'the beginning balance the import set is put back');
  assert.equal(after.endingBalance, before.endingBalance);
  assert.equal((await office.delete(`${API}/imports/${imported.data.data.id}`)).status, 409);
});

test('cash ledger: deleting an import record takes only its own entries, never in a closed year', { skip }, async () => {
  const year = await yearOf(2026);
  const grants = (await categoriesByName()).get('Grants').id;
  const receipt = (fields) => ({ entryDate: '2026-11-05', entryType: 'receipt', particulars: 'Delete test', lines: [{ categoryId: grants, amount: '100.25' }], ...fields });
  const typed = await office.post(`${API}/entries`, receipt({ yearId: year.id, orNo: 'DEL-1' }));
  assert.equal(typed.status, 201);
  const before = await yearOf(2026);
  const one = (orNo) => receipt({ orNo, source: 'Row 4' });
  const add = async (orNo, extra = {}) => {
    const saved = await office.post(`${API}/years/${year.id}/imports`, { fileName: 'Any name.xls', entries: [one(orNo)], summary: {}, ...extra });
    assert.equal(saved.status, 201, saved.data?.message);
    return saved.data.data.id;
  };
  const listed = async () => (await office.get(`${API}/years/${year.id}/imports`)).data.data.map((item) => item.id);
  const kept = await add('DEL-2');
  const withKept = await yearOf(2026);

  // Undone: only the record goes.
  const undone = await add('DEL-3');
  assert.equal((await office.delete(`${API}/imports/${undone}`)).status, 200);
  const first = await office.delete(`${API}/imports/${undone}/record`);
  assert.equal(first.status, 200);
  assert.equal(first.data.data.removed, 0);
  assert.deepEqual(await yearOf(2026), withKept);
  assert.equal((await office.delete(`${API}/imports/${undone}/record`)).status, 404);

  // Still in the ledger: its entry and the beginning balance it set go too.
  const active = await add('DEL-4', { beginningBalance: '555.55' });
  assert.equal((await yearOf(2026)).beginningBalance, '555.55');
  assert.equal((await office.patch(`${API}/years/${year.id}`, { isClosed: true })).status, 200);
  assert.equal((await office.delete(`${API}/imports/${active}/record`)).status, 409);
  assert.equal((await listed()).includes(active), true, 'a closed year keeps its imports');
  assert.equal((await office.patch(`${API}/years/${year.id}`, { isClosed: false })).status, 200);
  const second = await office.delete(`${API}/imports/${active}/record`);
  assert.equal(second.status, 200);
  assert.equal(second.data.data.removed, 1);
  const after = await yearOf(2026);
  assert.equal(after.beginningBalance, withKept.beginningBalance);
  assert.equal(after.endingBalance, withKept.endingBalance);
  assert.equal(after.entryCount, withKept.entryCount);
  assert.equal((await listed()).includes(kept), true, 'other imports stay');

  assert.equal((await office.delete(`${API}/imports/${kept}/record`)).status, 200);
  assert.equal((await yearOf(2026)).entryCount, before.entryCount, 'the entry typed in by hand stays');
  assert.equal((await office.delete(`${API}/entries/${typed.data.data.id}`)).status, 200);
});

test('cash ledger: no foreign key between the ledger tables and any other table', { skip }, async () => {
  const links = (await pool.query(
    `SELECT c.conrelid::regclass::text AS from_table, c.confrelid::regclass::text AS to_table
     FROM pg_constraint c WHERE c.contype = 'f'
       AND ((c.conrelid::regclass::text LIKE 'ledger\\_%') <> (c.confrelid::regclass::text LIKE 'ledger\\_%'))`
  )).rows;
  assert.deepEqual(links, []);
  const triggers = (await pool.query(
    `SELECT tgname, tgrelid::regclass::text AS table_name FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text LIKE 'ledger\\_%'`
  )).rows;
  assert.deepEqual(triggers, []);
});

test('cash ledger: the ending balance of a year is the beginning balance of the next, kept in step', { skip }, async () => {
  const { startLedgerYear } = await import('../src/cashLedger/carry.js');
  const cat = await categoriesByName();
  const y2026 = await yearOf(2026);
  // 2027 was added without a beginning balance (above): carried from 2026.
  let y2027 = await yearOf(2027);
  assert.equal(y2027.beginningCarried, true);
  assert.equal(y2026.beginningCarried, false, 'the first year is typed');
  assert.equal(y2027.beginningBalance, y2026.endingBalance);
  const receipt = async (year, orNo, amount) => {
    const response = await office.post(`${API}/entries`, { yearId: year.id, entryDate: `${year.year}-12-30`, entryType: 'receipt', particulars: 'Carry test', orNo, lines: [{ categoryId: cat.get('Grants').id, amount }] });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data.data.id;
  };

  // A late 2026 receipt: 2027 begins with the new ending balance of 2026.
  const late = await receipt(y2026, '7001', '100');
  y2027 = await yearOf(2027);
  assert.equal(cents(y2027.beginningBalance), cents(y2026.endingBalance) + 10000);
  assert.equal(y2027.beginningBalance, (await yearOf(2026)).endingBalance);
  const carriedAudit = (await pool.query(`SELECT new_values FROM ledger_audit WHERE action = 'BEGINNING_CARRIED' ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.equal(carriedAudit.new_values.year, 2027);
  assert.equal(carriedAudit.new_values.from, 'ending balance of 2026');

  // Typed: it stays as typed.
  let patched = await office.patch(`${API}/years/${y2027.id}`, { beginningBalance: '5000' });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.data.beginningCarried, false);
  const typedAgain = await receipt(y2026, '7002', '50');
  assert.equal((await yearOf(2027)).beginningBalance, '5000.00');
  // Carried again: back to the ending balance of 2026, which includes both receipts.
  patched = await office.patch(`${API}/years/${y2027.id}`, { beginningCarried: true });
  assert.equal(patched.data.data.beginningCarried, true);
  assert.equal(patched.data.data.beginningBalance, (await yearOf(2026)).endingBalance);
  // The first year has nothing to carry.
  assert.equal((await office.patch(`${API}/years/${y2026.id}`, { beginningCarried: true })).status, 400);

  // A closed year is left as it is, and catches up when reopened.
  assert.equal((await office.patch(`${API}/years/${y2027.id}`, { isClosed: true })).status, 200);
  const beforeDelete = (await yearOf(2027)).beginningBalance;
  assert.equal((await office.delete(`${API}/entries/${typedAgain}`)).status, 200);
  assert.equal((await yearOf(2027)).beginningBalance, beforeDelete);
  assert.equal((await office.patch(`${API}/years/${y2027.id}`, { isClosed: false })).status, 200);
  assert.equal((await yearOf(2027)).beginningBalance, (await yearOf(2026)).endingBalance);

  // January 1: the new year is added by itself from the ending balance of the year before, once.
  const added = await startLedgerYear({ year: 2028 });
  assert.equal(added.year, 2028);
  assert.equal(added.beginningBalance, (await yearOf(2027)).endingBalance);
  assert.equal((await yearOf(2028)).beginningCarried, true);
  assert.equal(await startLedgerYear({ year: 2028 }), null);
  assert.equal(await startLedgerYear({ year: 2031 }), null, 'not when the year before is not in the ledger');
  assert.equal(await yearOf(2031), undefined);
  // A change in 2026 runs on through 2027 into 2028.
  const chained = await receipt(y2026, '7003', '25');
  assert.equal((await yearOf(2028)).beginningBalance, (await yearOf(2027)).endingBalance);
  assert.equal((await yearOf(2027)).beginningBalance, (await yearOf(2026)).endingBalance);
  const system = (await pool.query(`SELECT user_name, new_values FROM ledger_audit WHERE action = 'YEAR_ADDED' ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.equal(system.user_name, 'System');
  assert.equal(system.new_values.year, 2028);

  // Leave the ledger as it was.
  for (const id of [late, chained]) assert.equal((await office.delete(`${API}/entries/${id}`)).status, 200);
  assert.equal((await office.delete(`${API}/years/${(await yearOf(2028)).id}`)).status, 200);
  assert.equal((await yearOf(2027)).beginningBalance, y2026.endingBalance);
});

test('cash ledger: the cash in bank of a year is typed in, cleared, and changes no balance', { skip }, async () => {
  const year = await yearOf(2026);
  assert.equal(year.cashInBank, null);
  const saved = await office.put(`${API}/years/${year.id}/cash-in-bank`, { cashInBank: '25,400.50' });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.data.cashInBank, '25400.50');
  assert.equal(saved.data.data.cashInBankBy, 'Ms. A Treasurer');
  assert.ok(saved.data.data.cashInBankAt);
  assert.equal(saved.data.data.endingBalance, year.endingBalance);
  assert.equal(saved.data.data.beginningBalance, year.beginningBalance);
  assert.equal((await office.put(`${API}/years/${year.id}/cash-in-bank`, { cashInBank: '0' })).data.data.cashInBank, '0.00');
  for (const bad of ['abc', '-5', '1.234']) assert.equal((await office.put(`${API}/years/${year.id}/cash-in-bank`, { cashInBank: bad })).status, 400);
  assert.equal((await office.put(`${API}/years/999999/cash-in-bank`, { cashInBank: '1' })).status, 404);
  assert.equal((await new Client().put(`${API}/years/${year.id}/cash-in-bank`, { cashInBank: '1' })).status, 401);

  assert.equal((await office.patch(`${API}/years/${year.id}`, { isClosed: true })).status, 200);
  const closed = await office.put(`${API}/years/${year.id}/cash-in-bank`, { cashInBank: '1' });
  assert.equal(closed.status, 409);
  assert.match(closed.data.message, /2026 is closed/);
  assert.equal((await office.patch(`${API}/years/${year.id}`, { isClosed: false })).status, 200);

  const audit = (await pool.query(`SELECT old_values, new_values FROM ledger_audit WHERE action = 'CASH_IN_BANK' ORDER BY id`)).rows;
  assert.deepEqual(audit.map((row) => [row.old_values.cashInBank, row.new_values.cashInBank]), [[null, '25400.50'], ['25400.50', '0.00']]);
  assert.equal((await office.put(`${API}/years/${year.id}/cash-in-bank`, { cashInBank: '' })).data.data.cashInBank, null);
});
