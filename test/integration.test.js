// End-to-end API tests against a real PostgreSQL database.
// Run with TEST_DATABASE_URL pointing at a disposable database that has had
// `npm run migrate` applied, e.g.
//   TEST_DATABASE_URL=postgres://postgres@localhost:5433/acifac_test npm test
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const TEST_DB = process.env.TEST_DATABASE_URL;
const skip = !TEST_DB && 'TEST_DATABASE_URL not set';

let baseUrl;
let server;
let stubServer;
let stubMode = 'ok';
const DEFAULT_STUB_ANALYSIS = { documentType: 'Payment Receipt', confidence: 92, ocrText: 'Receipt 123', extractedData: { 'Member Name': 'Juan Dela Cruz', 'Payment Amount': '500.00' } };
let stubAnalysis = DEFAULT_STUB_ANALYSIS;
// What the stub AI answers when it is asked to read an applicant's ID or check their 2x2 picture.
let stubIdReading = {};
let stubPhotoReading = {};
// What the stub AI reads on the screenshot of a GCash or Maya payment (Pay online).
let stubProofReading = {};
// The second, cross-check reading of a form: null = the same answer as the first; secondMode 'fail' = AI busy for it.
let stubSecondReading = null;
let secondMode = 'ok';
// What the stub AI answers for the machinery recommendations, and the figures it was sent.
let stubRecommendations = {};
const recommendationRequests = [];
const geminiCalls = [];
let pool;
const sentEmails = [];
const sentTexts = [];
let smsMode = 'ok';
const ORIGIN = 'http://localhost:5173';
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

// A browser: keeps its cookies and, when given one, its own client address
// (sent as X-Forwarded-For, which the app trusts from one proxy hop).
class Client {
  constructor(ip = null) { this.cookies = new Map(); this.ip = ip; }
  get cookie() { return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '); }
  async request(method, url, { body, form, headers = {}, raw = false } = {}) {
    const init = { method, headers: { Origin: ORIGIN, 'X-Requested-With': 'XMLHttpRequest', ...(this.ip ? { 'X-Forwarded-For': this.ip } : {}), ...headers } };
    if (this.cookies.size) init.headers.Cookie = this.cookie;
    if (form) init.body = form;
    else if (body !== undefined) { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
    const response = await fetch(`${baseUrl}${url}`, init);
    for (const header of response.headers.getSetCookie()) {
      const [pair, ...attributes] = header.split(';');
      const name = pair.slice(0, pair.indexOf('=')).trim();
      const value = pair.slice(pair.indexOf('=') + 1).trim();
      const expires = attributes.map((part) => /^\s*expires=(.*)$/i.exec(part)?.[1]).find(Boolean);
      if (!value || (expires && new Date(expires) <= new Date())) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    if (raw) return response;
    const data = await response.json().catch(() => ({}));
    return { status: response.status, data, headers: response.headers };
  }
  get(url, options) { return this.request('GET', url, options); }
  post(url, body, options = {}) { return this.request('POST', url, { ...options, body }); }
  patch(url, body, options = {}) { return this.request('PATCH', url, { ...options, body }); }
  put(url, body) { return this.request('PUT', url, { body }); }
  delete(url) { return this.request('DELETE', url); }
}

// AI reads the applicant's valid ID (a back-to-back copy with 3 specimen
// signatures) when it is picked in Add Member or Edit Member.
async function readMemberId(client, reading, file, source = 'upload') {
  stubIdReading = reading;
  const form = new FormData();
  form.append('source', source);
  form.append('idDocument', new Blob([file], { type: 'image/png' }), 'id.png');
  return client.request('POST', '/api/members/id-reading', { form });
}

// The applicant's ID as AI reads it: in the name and birthday on the form.
const applicantId = (fields) => ({ ...BORROWER_ID, name: `${fields.first_name} ${fields.last_name}`.toUpperCase(), dateOfBirth: fields.date_of_birth, idNumber: '', address: '' });

// A member as Add Member sends it: the ID file and the RSBSA enrollment copy.
// AI does not read the applicant's ID. A file that is not a picture or PDF is refused.
async function memberForm(overrides = {}, file = PNG, signatures = 0, rsbsa = PNG) {
  const form = new FormData();
  const fields = {
    first_name: 'Juan', last_name: 'Dela Cruz', email: 'juan@example.com', phone: '09171234567', address: 'Purok 1, Amnay',
    membership_date: '2026-01-15', share_capital: '1000', farm_area_ha: '2', date_of_birth: '1980-05-20', status: 'active', ...overrides,
  };
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  if (file) form.append('idDocument', new Blob([file], { type: 'image/png' }), 'id.png');
  if (rsbsa) form.append('rsbsaDocument', new Blob([rsbsa], { type: 'image/png' }), 'rsbsa.png');
  for (let index = 1; index <= signatures; index += 1) form.append('signatures', new Blob([PNG], { type: 'image/png' }), `signature-${index}.png`);
  return form;
}

const admin = new Client();
const member = new Client();
const state = {};
// A member has one open loan at a time: tests that lend to the same member again settle the open ones first.
const settleOpenLoans = (memberId) => pool.query(`UPDATE loans SET status = 'paid', balance = 0, next_payment_date = NULL WHERE member_id = $1 AND status <> 'paid'`, [memberId]);

// A loan application as the form sends it: AI reads the borrower's and the
// co-maker's IDs as they are picked, then the application is posted with both
// files and the borrower's signature.
const BORROWER_ID = {
  isId: true, idType: 'PhilSys National ID', idNumber: '1111-2222-3333', name: 'JUAN DELA CRUZ', dateOfBirth: '1980-05-20', address: 'Purok 1, Amnay, Sta. Cruz',
  frontVisible: true, backVisible: true, photocopy: true, physicalCard: false, screen: false, signatureCount: 3, expired: false, issues: [],
};
const CO_MAKER_ID = { ...BORROWER_ID, idType: 'Driver\'s License', idNumber: 'D01-23-456789', name: 'PEDRO CRUZ', dateOfBirth: '1984-02-11', address: 'Purok 2, Amnay, Sta. Cruz' };
const CO_MAKER = { coMakerName: 'Pedro Cruz', coMakerAddress: 'Purok 2, Amnay', coMakerContact: '09181112222', coMakerRelationship: 'Brother' };
let idFiles = 0;
const idFile = () => { idFiles += 1; return Buffer.concat([PNG, Buffer.from([0xee, idFiles % 256, Math.floor(idFiles / 256)])]); };

async function readLoanId(client, holder, reading, file, source = 'upload') {
  stubIdReading = reading;
  const form = new FormData();
  form.append('holder', holder);
  form.append('source', source);
  form.append('idDocument', new Blob([file], { type: 'image/png' }), `${holder}-id.png`);
  return client.request('POST', '/api/loans/id-reading', { form });
}

async function applyWithIds(client, url, application, { borrower = BORROWER_ID, coMaker = CO_MAKER_ID, acknowledgeIdWarnings = false, swapFile = false, signed = true } = {}) {
  const form = new FormData();
  form.append('application', JSON.stringify({ ...CO_MAKER, ...application }));
  for (const [holder, reading] of [['borrower', borrower], ['coMaker', coMaker]]) {
    if (!reading) continue;
    const file = idFile();
    const read = await readLoanId(client, holder, reading, file);
    assert.equal(read.status, 201, JSON.stringify(read.data));
    form.append(`${holder}IdReading`, String(read.data.readingId));
    form.append(`${holder}Id`, new Blob([swapFile ? idFile() : file], { type: 'image/png' }), `${holder}-id.png`);
  }
  if (signed) form.append('borrowerSignature', new Blob([PNG], { type: 'image/png' }), 'borrower-signature.png');
  if (acknowledgeIdWarnings) form.append('acknowledgeIdWarnings', 'true');
  return client.request('POST', url, { form });
}

// Emails are sent after the response; waits for one to arrive.
async function waitForMail(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = sentEmails.findLast(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Expected email was not sent.');
}

async function waitForText(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = sentTexts.findLast(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Expected text message was not sent.');
}

// The code in the newest reset email to `to` that is not in `seen`.
async function nextResetCode(to, seen = new Set()) {
  const mail = await waitForMail((entry) => entry.to === to && entry.subject === 'ACIFAC Password Reset' && !seen.has(/\b(\d{6})\b/.exec(entry.text)?.[1]));
  const code = /\b(\d{6})\b/.exec(mail.text)[1];
  seen.add(code);
  return { code, mail };
}

async function createLoginUser(username, email, password) {
  const { hashPassword } = await import('../src/utils/password.js');
  const result = await pool.query(
    `INSERT INTO users (username, email, password_hash, role, account_status, must_change_password) VALUES ($1, $2, $3, 'ADMIN', 'ACTIVE', FALSE) RETURNING id`,
    [username, email, await hashPassword(password)]
  );
  return result.rows[0].id;
}

before(async () => {
  if (skip) return;
  const docs = fs.mkdtempSync(path.join(os.tmpdir(), 'acifac-docs-'));
  Object.assign(process.env, {
    DATABASE_URL: TEST_DB, DATABASE_SSL: 'disable', NODE_ENV: 'test', CORS_ORIGIN: ORIGIN, FRONTEND_URL: ORIGIN,
    MEMBER_DOCUMENT_DIR: docs, OCR_AI_API_KEY: 'test-key', API_RATE_LIMIT_PER_MINUTE: '100000', EMAIL_FROM: 'test@acifac.local',
    // Small enough for the per-address lockout test to reach.
    LOGIN_IP_MAX_FAILURES: '6',
    // A failing AI stub answers at once instead of after the 2 s and 5 s waits; the retry queue is tested instead.
    OCR_AI_RETRY_DELAYS_MS: '', OCR_SERVICE_AREA: '',
  });
  // Blank (not delete): src/config/env.js loads .env with dotenv, which only
  // fills variables that are unset, and .env points at the real services.
  Object.assign(process.env, { GEMINI_API_KEY: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', SUPABASE_DB_URL: TEST_DB, SUPABASE_DB_LISTEN_URL: TEST_DB });

  stubServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const textbee = /^\/textbee\/gateway\/devices\/([^/]+)\/send-sms$/.exec(req.url);
      if (textbee) {
        if (smsMode === 'fail') { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"error":"device offline"}'); return; }
        sentTexts.push({ device: textbee[1], apiKey: req.headers['x-api-key'], ...JSON.parse(Buffer.concat(chunks).toString()) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { success: true, smsBatchId: `batch-${sentTexts.length}` } }));
        return;
      }
      const gemini = /\/gemini\/models\/([^:]+):generateContent/.exec(req.url);
      if (gemini) {
        geminiCalls.push(gemini[1]);
        const reply = { 'gemini-2.5-flash': [404, { error: { message: 'no longer available' } }], 'gemini-3.8-flash': [503, { error: { message: 'high demand' } }] }[gemini[1]];
        res.writeHead(reply ? reply[0] : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply ? reply[1] : { candidates: [{ content: { parts: [{ text: JSON.stringify(DEFAULT_STUB_ANALYSIS) }] } }] }));
        return;
      }
      if (stubMode === 'fail') { res.writeHead(500); res.end('{}'); return; }
      const prompt = String(JSON.parse(Buffer.concat(chunks).toString() || '{}').messages?.[0]?.content || '');
      if (prompt.startsWith('You advise the officers of ACIFAC')) recommendationRequests.push(JSON.parse(Buffer.concat(chunks).toString()).messages[1].content);
      const secondReading = prompt.startsWith('You are a careful data-entry clerk');
      if (secondReading && secondMode === 'fail') { res.writeHead(503); res.end('{}'); return; }
      const answer = secondReading && stubSecondReading ? stubSecondReading
        : prompt.startsWith('You check the valid ID that') ? stubIdReading : prompt.includes('2x2 ID picture that an applicant submits') ? stubPhotoReading
        : prompt.startsWith('You read the screenshot of a GCash or Maya payment') ? stubProofReading
        : prompt.startsWith('You advise the officers of ACIFAC') ? stubRecommendations : stubAnalysis;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
    });
  }).listen(0);
  process.env.OCR_AI_URL = `http://127.0.0.1:${stubServer.address().port}/v1/chat/completions`;
  // Texts go to the stub, at any hour and without the pause between them.
  Object.assign(process.env, {
    TEXTBEE_API_URL: `http://127.0.0.1:${stubServer.address().port}/textbee`, TEXTBEE_API_KEY: 'test-textbee-key', TEXTBEE_DEVICE_ID: 'test-device',
    SMS_SEND_HOURS: '0-24', SMS_SEND_GAP_MS: '0',
    // Loan payments can be recorded whenever the tests run; the office-hours test narrows it.
    LOAN_PAYMENT_HOURS: 'Mon-Sun 00:00-24:00',
  });

  const { createApp } = await import('../src/app.js');
  const { getPool } = await import('../src/config/db.js');
  const { setEmailTransportForTesting } = await import('../src/services/emailService.js');
  const { startEventListener } = await import('../src/services/events.js');
  const { hashPassword } = await import('../src/utils/password.js');
  setEmailTransportForTesting({ sendMail: async (mail) => { sentEmails.push(mail); } });
  pool = getPool();
  await pool.query(`INSERT INTO users (username, email, password_hash, role, account_status, must_change_password)
                    VALUES ('testadmin', 'admin@acifac.local', $1, 'ADMIN', 'ACTIVE', FALSE)`, [await hashPassword('AdminPass1!')]);
  // A member may hold at most 10% of the cooperative's share capital, so an empty
  // test cooperative would let nobody pay anything. This inactive member holds
  // PHP 1,000,000 so the test members can (up to about PHP 111,111 each). Inactive
  // keeps it out of the active member counts and the active share capital total.
  await pool.query(`INSERT INTO members (member_number, first_name, last_name, email, membership_date, share_capital, status)
                    VALUES ('TEST-CAPITAL-POOL', 'Capital', 'Pool', 'capital.pool@example.test', '2020-01-01', 1000000, 'inactive')`);
  startEventListener();
  server = createApp().listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  await new Promise((resolve) => setTimeout(resolve, 300));
});

after(async () => {
  if (skip) return;
  const { stopEventListener } = await import('../src/services/events.js');
  await stopEventListener();
  server?.close();
  stubServer?.close();
  await pool?.end();
});

test('auth: admin login, CSRF protection and /me', { skip }, async () => {
  const bad = await admin.post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'wrong' });
  assert.equal(bad.status, 401);
  const login = await admin.post('/api/auth/login', { usernameOrEmail: 'ADMIN@acifac.local', password: 'AdminPass1!' });
  assert.equal(login.status, 200);
  assert.equal(login.data.role, 'ADMIN');
  const me = await admin.get('/api/auth/me');
  assert.equal(me.data.user.username, 'testadmin');
  assert.equal(me.data.user.email, 'admin@acifac.local');

  const noHeader = await fetch(`${baseUrl}/api/members/savings`, { method: 'POST', headers: { Cookie: admin.cookie, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(noHeader.status, 403);
  const evilOrigin = await admin.post('/api/members/savings', {}, { headers: { Origin: 'https://evil.example' } });
  assert.equal(evilOrigin.status, 403);
});

test('members: create, validate, duplicate, view document, update, archive, restore', { skip }, async () => {
  const invalidFile = await admin.request('POST', '/api/members', { form: await memberForm({}, Buffer.from('not an image')) });
  assert.equal(invalidFile.status, 400);
  const created = await admin.request('POST', '/api/members', { form: await memberForm({}, PNG, 3) });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  state.memberId = created.data.data.id;
  assert.equal(created.data.data.signature_count, 3);
  assert.match(created.data.data.member_number, /^ACIFAC-\d{4}-001$/);
  assert.equal(created.data.data.share_capital, 1000);

  const duplicate = await admin.request('POST', '/api/members', { form: await memberForm({ email: 'JUAN@example.com' }) });
  assert.equal(duplicate.status, 409);

  const second = await admin.request('POST', '/api/members', { form: await memberForm({ first_name: 'Maria', last_name: 'Santos', email: 'maria@example.com', date_of_birth: '1985-01-01', share_capital: '0' }) });
  assert.equal(second.status, 201);
  state.secondMemberId = second.data.data.id;

  const list = await admin.get('/api/members?search=dela%20cruz');
  assert.equal(list.data.data.length, 1);
  const stats = await admin.get('/api/members/statistics');
  assert.equal(stats.data.data.totalMembers, 2);
  assert.equal(stats.data.data.totalShareCapital, 1000);

  const doc = await admin.request('GET', `/api/members/${state.memberId}/documents/id-document`, { raw: true });
  assert.equal(doc.status, 200);
  assert.deepEqual(Buffer.from(await doc.arrayBuffer()), PNG);
  const signature = await admin.request('GET', `/api/members/${state.memberId}/documents/signature-3`, { raw: true });
  assert.equal(signature.status, 200);
  assert.deepEqual(Buffer.from(await signature.arrayBuffer()), PNG);
  const noSignature = await admin.request('GET', `/api/members/${state.secondMemberId}/documents/signature-1`, { raw: true });
  assert.equal(noSignature.status, 404);

  // Edit Member replaces single files; the rest are kept.
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const replaceForm = new FormData();
  replaceForm.append('signature2', new Blob([JPEG], { type: 'image/jpeg' }), 'signature-2.jpg');
  const replacedDocs = await admin.request('POST', `/api/members/${state.memberId}/documents`, { form: replaceForm });
  assert.equal(replacedDocs.status, 200, JSON.stringify(replacedDocs.data));
  assert.equal(replacedDocs.data.data.signature_count, 3);
  const newSignature = await admin.request('GET', `/api/members/${state.memberId}/documents/signature-2`, { raw: true });
  assert.deepEqual(Buffer.from(await newSignature.arrayBuffer()), JPEG);
  const keptSignature = await admin.request('GET', `/api/members/${state.memberId}/documents/signature-3`, { raw: true });
  assert.deepEqual(Buffer.from(await keptSignature.arrayBuffer()), PNG);
  // A member without signatures gets them in order. A new valid ID is read by AI first, like in Add Member.
  const firstForm = new FormData();
  firstForm.append('signature3', new Blob([PNG], { type: 'image/png' }), 's.png');
  stubIdReading = { ...BORROWER_ID, name: 'MARIA SANTOS', dateOfBirth: '1985-01-01' };
  const jpegRead = new FormData();
  jpegRead.append('idDocument', new Blob([JPEG], { type: 'image/jpeg' }), 'new-id.jpg');
  firstForm.append('id_document_reading', String((await admin.request('POST', '/api/members/id-reading', { form: jpegRead })).data.readingId));
  firstForm.append('idDocument', new Blob([JPEG], { type: 'image/jpeg' }), 'new-id.jpg');
  const firstSignature = await admin.request('POST', `/api/members/${state.secondMemberId}/documents`, { form: firstForm });
  assert.equal(firstSignature.status, 200);
  assert.equal(firstSignature.data.data.signature_count, 1);
  assert.equal(firstSignature.data.data.id_document_name, 'new-id.jpg');
  const empty = await admin.request('POST', `/api/members/${state.memberId}/documents`, { form: new FormData() });
  assert.equal(empty.status, 400);

  const detail = await admin.get(`/api/members/${state.memberId}`);
  const updated = await admin.put(`/api/members/${state.memberId}`, { ...detail.data.data, phone: '09179999999', membership_date: detail.data.data.membership_date });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.data.phone, '09179999999');
  assert.equal(updated.data.data.share_capital, 1000);

  // Add Member details without their own column are kept in additional_info.
  const { additional_info: _unused, ...editable } = updated.data.data;
  const withInfo = await admin.put(`/api/members/${state.memberId}`, { ...editable, additional_info: {
    motherMaidenName: 'Santos', children: [{ name: 'Ana', age: '7' }, { name: '', age: '' }], incomeSources: [{ source: 'Rice', amount: '50000' }],
    membershipType: 'Regular', orNumber: 'OR-9', notAllowed: 'dropped',
  } });
  assert.equal(withInfo.status, 200, JSON.stringify(withInfo.data));
  assert.equal(withInfo.data.data.additional_info.motherMaidenName, 'Santos');
  assert.deepEqual(withInfo.data.data.additional_info.children, [{ name: 'Ana', age: '7' }]);
  assert.equal(withInfo.data.data.additional_info.notAllowed, undefined);
  const keepsInfo = await admin.put(`/api/members/${state.memberId}`, { ...editable, phone: '09178888888' });
  assert.equal(keepsInfo.data.data.additional_info.orNumber, 'OR-9', 'an update without additional_info keeps it');

  // Termination of membership: automatic, voluntary, or involuntary for one of the causes.
  const terminate = (body) => admin.patch(`/api/members/${state.secondMemberId}/archive`, body);
  assert.equal((await terminate({})).status, 400, 'the kind of termination is required');
  assert.equal((await terminate({ terminationType: 'expelled' })).status, 400);
  const noCause = await terminate({ terminationType: 'involuntary' });
  assert.equal(noCause.status, 400);
  assert.match(noCause.data.message, /cause of the involuntary termination/);
  const archived = await terminate({ terminationType: 'involuntary', cause: 'failedObligations' });
  assert.equal(archived.status, 200, JSON.stringify(archived.data));
  const archivedList = await admin.get('/api/members/archived');
  assert.equal(archivedList.data.data[0].archived_by_username, 'testadmin');
  assert.deepEqual({ ...archivedList.data.data[0].termination, date: 'today' }, { type: 'involuntary', cause: 'failedObligations', date: 'today' });
  const terminated = (await admin.get(`/api/members/${state.secondMemberId}`)).data.data.additional_info;
  assert.equal(terminated.separationDate, terminated.termination.date, 'the Separation date on the form is the termination date');
  const again = await terminate({ terminationType: 'voluntary' });
  assert.equal(again.status, 409);
  const restored = await admin.patch(`/api/members/${state.secondMemberId}/restore`);
  assert.equal(restored.status, 200);
  const reinstated = (await admin.get(`/api/members/${state.secondMemberId}`)).data.data.additional_info || {};
  assert.equal(reinstated.termination, undefined);
  assert.equal(reinstated.separationDate, undefined);

  const audit = await admin.get('/api/admin/audit-logs?module=Members');
  const actions = audit.data.data.map((row) => row.action);
  for (const action of ['MEMBER_CREATED', 'MEMBER_UPDATED', 'MEMBER_ARCHIVED', 'MEMBER_RESTORED']) assert.ok(actions.includes(action), action);
  // Each entry says who it was for: here the member whose membership was ended.
  const ended = (await pool.query(`SELECT first_name || ' ' || last_name AS name, member_number FROM members WHERE id = $1`, [state.secondMemberId])).rows[0];
  const archivedEntry = audit.data.data.find((row) => row.action === 'MEMBER_ARCHIVED');
  assert.deepEqual([archivedEntry.target_name, archivedEntry.target_member_number, archivedEntry.target_kind], [ended.name, ended.member_number, 'member']);
});

test('accounts: create member login, setup link, forced password change', { skip }, async () => {
  // No username to choose: the member signs in with the email and mobile number in their information.
  const info = (await pool.query('SELECT member_number, email, phone FROM members WHERE id = $1', [state.memberId])).rows[0];
  const created = await admin.post('/api/admin/accounts', { memberId: state.memberId, username: 'ignored', password: 'TempPass1!', confirmPassword: 'TempPass1!' });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.deepEqual([created.data.username, created.data.warnings], [info.member_number.toLowerCase(), []]);
  state.memberUserId = created.data.user.id;
  assert.equal((await admin.post('/api/admin/accounts', { memberId: state.memberId, password: 'TempPass1!', confirmPassword: 'TempPass1!' })).status, 409, 'one account per member');
  const listed = (await admin.get('/api/admin/accounts')).data.accounts.find((row) => row.user_id === state.memberUserId);
  assert.deepEqual([listed.email, listed.phone], ['juan@example.com', info.phone]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const setupMail = sentEmails.find((mail) => mail.to === 'juan@example.com' && /account is ready/i.test(mail.subject));
  assert.ok(setupMail, 'setup email sent');
  assert.match(setupMail.text, /http:\/\/localhost:5173\/reset-password\?token=[a-f0-9]{64}/);
  assert.match(setupMail.text, /Sign in to ACIFAC with your email \(juan@example\.com\) or your mobile number \(0\d{3} ••• \d{4}\)/);

  // A member with neither an email nor a mobile number has nothing to sign in with.
  const bare = await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status, farm_area_ha, date_of_birth)
     VALUES ('ACIFAC-2026-899', 'Nilo', 'Bautista', NULL, '044 123 4567', 'Purok 3', '2026-01-15', 0, 'active', 1, '1980-01-01') RETURNING id`
  );
  const refused = await admin.post('/api/admin/accounts', { memberId: bare.rows[0].id, password: 'TempPass1!', confirmPassword: 'TempPass1!' });
  assert.equal(refused.status, 400);
  assert.match(refused.data.message, /email or mobile number/);
  await pool.query('DELETE FROM members WHERE id = $1', [bare.rows[0].id]);

  const byNumber = await new Client('10.0.1.9').post('/api/auth/login', { usernameOrEmail: `+63 ${info.phone.replace(/\D/g, '').slice(-10)}`, password: 'TempPass1!' });
  assert.equal(byNumber.status, 200, 'the member information\'s mobile number, in any format');
  const login = await member.post('/api/auth/login', { usernameOrEmail: 'Juan@Example.com', password: 'TempPass1!' });
  assert.equal(login.data.mustChangePassword, true);
  const blocked = await member.get('/api/members/me');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, 'PASSWORD_CHANGE_REQUIRED');

  const token = /token=([a-f0-9]{64})/.exec(setupMail.text)[1];
  const reset = await new Client().post('/api/auth/reset-password', { token, newPassword: 'MemberPass1!', confirmPassword: 'MemberPass1!' });
  assert.equal(reset.status, 200, JSON.stringify(reset.data));
  const oldSession = await member.get('/api/auth/me');
  assert.equal(oldSession.data.user, null, 'reset revokes existing sessions');
  const reused = await new Client().post('/api/auth/reset-password', { token, newPassword: 'MemberPass2!', confirmPassword: 'MemberPass2!' });
  assert.equal(reused.status, 400, 'token is single-use');
  const relogin = await member.post('/api/auth/login', { usernameOrEmail: 'juan@example.com', password: 'MemberPass1!' });
  assert.equal(relogin.status, 200);
  assert.equal(relogin.data.mustChangePassword, false);
});

test('authorization: members cannot read other members or admin data', { skip }, async () => {
  const memberUpload = await member.request('POST', `/api/members/${state.secondMemberId}/documents`, { form: new FormData() });
  assert.equal(memberUpload.status, 403);
  for (const url of ['/api/members', '/api/members/statistics', '/api/members/archived', '/api/members/savings', `/api/members/${state.secondMemberId}`, `/api/members/${state.secondMemberId}/documents/id-document`, '/api/admin/loans', '/api/admin/accounts', '/api/kadiwa', '/api/ocr', '/api/machinery']) {
    const response = await member.get(url);
    assert.equal(response.status, 403, url);
  }
  const own = await member.get('/api/members/me');
  assert.equal(own.status, 200);
  assert.equal(own.data.data.member.id, state.memberId);
  const ownDoc = await member.request('GET', '/api/members/me/documents/id-document', { raw: true });
  assert.equal(ownDoc.status, 200);
  const anonymous = await new Client().get('/api/members/me');
  assert.equal(anonymous.status, 401);
});

test('members: Add Member takes the applicant ID and the RSBSA enrollment copy when given (both optional); AI does not read the ID', { skip }, async () => {
  const fields = { first_name: 'Lito', last_name: 'Ramos', email: 'lito@example.com', date_of_birth: '1979-08-09', id_number: '5555-6666-7777' };
  const post = ({ id = idFile(), rsbsa = idFile(), extra = {} } = {}) => {
    const form = new FormData();
    for (const [key, value] of Object.entries({ phone: '09170001111', address: 'Purok 4, Amnay', membership_date: '2026-02-01', status: 'active', ...fields, ...extra })) form.append(key, value);
    if (id) form.append('idDocument', new Blob([id], { type: 'image/png' }), 'id.png');
    if (rsbsa) form.append('rsbsaDocument', new Blob([rsbsa], { type: 'image/png' }), 'rsbsa.png');
    return admin.request('POST', '/api/members', { form });
  };

  // A file that is not a valid image or PDF is refused, nothing saved.
  assert.equal((await post({ rsbsa: Buffer.from('not an image') })).status, 400);
  assert.equal((await post({ id: Buffer.from('not an image') })).status, 400);
  assert.equal((await admin.get('/api/members?search=lito')).data.data.length, 0, 'nothing was saved');

  // Without the ID and the RSBSA copy the member is still added.
  const bare = await post({ id: null, rsbsa: null, extra: { first_name: 'Nena', last_name: 'Bautista', email: 'nena@example.com', phone: '09170002222', id_number: '1111-2222-3333' } });
  assert.equal(bare.status, 201, JSON.stringify(bare.data));

  // The RSBSA copy and the valid ID may be Word documents (.docx); a fake one is refused.
  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(26), Buffer.from('word/document.xml'), Buffer.alloc(64)]);
  const postDocx = (rsbsaBytes, extra) => {
    const form = new FormData();
    for (const [key, value] of Object.entries({ phone: '09170003333', address: 'Purok 4, Amnay', membership_date: '2026-02-01', status: 'active', ...fields, ...extra })) form.append(key, value);
    form.append('idDocument', new Blob([docx], { type: DOCX }), 'id.docx');
    form.append('rsbsaDocument', new Blob([rsbsaBytes], { type: DOCX }), 'rsbsa.docx');
    return admin.request('POST', '/api/members', { form });
  };
  const docxExtra = { first_name: 'Rosa', last_name: 'Villanueva', email: 'rosa@example.com', id_number: '4444-5555-6666' };
  assert.equal((await postDocx(Buffer.from('not a word document'), docxExtra)).status, 400);
  const withDocx = await postDocx(docx, docxExtra);
  assert.equal(withDocx.status, 201, JSON.stringify(withDocx.data));
  assert.equal(withDocx.data.data.rsbsa_document_name, 'rsbsa.docx');
  const docxBack = await admin.request('GET', `/api/members/${withDocx.data.data.id}/documents/rsbsa-document`, { raw: true });
  assert.equal(docxBack.headers.get('content-type'), DOCX);
  assert.deepEqual(Buffer.from(await docxBack.arrayBuffer()), docx);

  // An ID that AI never read (or that would not match) is saved as submitted.
  stubIdReading = { ...applicantId(fields), name: 'MARIA SANTOS', signatureCount: 0 };
  const rsbsa = idFile();
  const saved = await post({ rsbsa });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(saved.data.data.has_rsbsa_document, true);
  assert.equal(saved.data.data.rsbsa_document_name, 'rsbsa.png');
  const download = await admin.request('GET', `/api/members/${saved.data.data.id}/documents/rsbsa-document`, { raw: true });
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), rsbsa);
  assert.equal((await member.request('GET', `/api/members/${saved.data.data.id}/documents/rsbsa-document`, { raw: true })).status, 403, 'other members cannot open it');

  // Edit Member replaces the ID and the RSBSA copy without AI.
  const url = `/api/members/${saved.data.data.id}/documents`;
  const newRsbsa = idFile();
  const form = new FormData();
  form.append('idDocument', new Blob([idFile()], { type: 'image/png' }), 'new-id.png');
  form.append('rsbsaDocument', new Blob([newRsbsa], { type: 'image/png' }), 'new-rsbsa.png');
  const replaced = await admin.request('POST', url, { form });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.data));
  assert.equal(replaced.data.data.id_document_name, 'new-id.png');
  assert.equal(replaced.data.data.rsbsa_document_name, 'new-rsbsa.png');
  const again = await admin.request('GET', `/api/members/${saved.data.data.id}/documents/rsbsa-document`, { raw: true });
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), newRsbsa);

  // These members are not part of the counts in the tests that follow.
  await pool.query('DELETE FROM members WHERE id = ANY($1::int[])', [[saved.data.data.id, bare.data.data.id, withDocx.data.data.id]]);
});

test('savings deposits and share capital are separate ledgers', { skip }, async () => {
  const saved = await admin.post('/api/members/savings', { memberId: state.memberId, amount: '2500.50', date: '2026-02-01', paymentMethod: 'Deposit', reference: 'OR-1001' });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(saved.data.memberTotal, 2500.5);
  const duplicate = await admin.post('/api/members/savings', { memberId: state.memberId, amount: '10', date: '2026-02-01', reference: 'or-1001' });
  assert.equal(duplicate.status, 409);
  const large = await admin.post('/api/members/savings', { memberId: state.memberId, amount: '30000', date: '2026-02-02' });
  assert.equal(large.status, 201, 'savings are not limited by the share capital cap');
  const badAmount = await admin.post('/api/members/savings', { memberId: state.memberId, amount: '-5', date: '2026-02-02' });
  assert.equal(badAmount.status, 400);
  const future = await admin.post('/api/members/savings', { memberId: state.memberId, amount: '5', date: '2999-01-01' });
  assert.equal(future.status, 400);
  const list = await admin.get('/api/members/savings');
  assert.equal(list.data.summary.totalAmount, 32500.5);
  assert.equal(list.data.data.length, 2);

  const share = await admin.post(`/api/members/${state.memberId}/share-contributions`, { amount: '500', contributionDate: '2026-02-03', referenceNumber: 'SC-1' });
  assert.equal(share.status, 201, JSON.stringify(share.data));
  assert.equal(share.data.data.total, 1500);
  // No member may hold more than 10% of the cooperative's total share capital, the same
  // maximum for every member. Here the total is mostly the PHP 1,000,000 pool.
  const { rows: [all] } = await pool.query(`SELECT SUM(share_capital) AS total FROM members WHERE status <> 'archived'`);
  const totalCents = Math.round(Number(all.total) * 100);
  const capCents = Math.floor(totalCents / 10);
  const shareView = (await admin.get(`/api/members/${state.memberId}`)).data.data.shareDetails;
  assert.equal(Math.round(shareView.maximum * 100), capCents, 'the maximum is 10% of the total');
  assert.equal(Math.round(shareView.cooperativeTotal * 100), totalCents);
  assert.equal(Math.round(shareView.remaining * 100), capCents - 150000);
  const secondView = (await admin.get(`/api/members/${state.secondMemberId}`)).data.data.shareDetails;
  assert.equal(secondView.maximum, shareView.maximum, 'every member has the same maximum');
  const overCap = await admin.post(`/api/members/${state.memberId}/share-contributions`, { amount: ((capCents - 150000 + 1) / 100).toFixed(2), contributionDate: '2026-02-03' });
  assert.equal(overCap.status, 400);
  assert.match(overCap.data.message, /10% of the cooperative's total share capital/);
  // A new member starts with at most the same 10% of the total.
  const tooRich = await admin.request('POST', '/api/members', { form: await memberForm({ first_name: 'Rico', last_name: 'Yaman', email: 'rico@example.com', date_of_birth: '1970-07-07', share_capital: '5000000' }) });
  assert.equal(tooRich.status, 400);
  assert.match(tooRich.data.message, /A new member can start with at most/);

  const mine = await member.get('/api/members/me');
  assert.equal(mine.data.data.savings.total, 32500.5);
  assert.equal(mine.data.data.shareDetails.total, 1500);
  assert.equal(mine.data.data.member.share_capital, 1500);

  // Save clicked twice on a slow connection: the second one is deleted, and a contribution typed wrong is corrected.
  const sharePath = (id) => `/api/members/${state.memberId}/share-contributions/${id}`;
  const first = await admin.post(`/api/members/${state.memberId}/share-contributions`, { amount: '200', contributionDate: '2026-02-04' });
  const twice = await admin.post(`/api/members/${state.memberId}/share-contributions`, { amount: '200', contributionDate: '2026-02-04' });
  assert.equal(twice.data.data.total, 1900);
  const [firstId, twiceId] = [first.data.contribution.id, twice.data.contribution.id];
  assert.equal((await member.put(sharePath(firstId), { amount: '1', contributionDate: '2026-02-04' })).status, 403, 'office only');
  assert.equal((await member.delete(sharePath(firstId))).status, 403);
  const corrected = await admin.put(sharePath(firstId), { amount: '250', contributionDate: '2026-02-05', notes: 'OR 1203' });
  assert.equal(corrected.status, 200, JSON.stringify(corrected.data));
  assert.equal(corrected.data.data.total, 1950);
  const fixed = corrected.data.data.contributions.find((row) => row.id === firstId);
  assert.deepEqual([fixed.amount, fixed.contributionDate, fixed.notes, fixed.fromDues, fixed.loanNumber], [250, '2026-02-05', 'OR 1203', false, null]);
  const noteOf = async (id) => (await pool.query(`SELECT message FROM notifications WHERE entity_type = 'share_contribution' AND entity_id = $1`, [String(id)])).rows.map((row) => row.message);
  assert.deepEqual(await noteOf(firstId), ['A contribution of PHP 250.00 was recorded. Your total share capital is PHP 1,950.00.']);
  assert.equal((await admin.put(sharePath(firstId), { amount: '2000000', contributionDate: '2026-02-05' })).status, 400, 'still under the 10% limit');
  assert.equal((await noteOf(twiceId)).length, 1);
  const removed = await admin.delete(sharePath(twiceId));
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(removed.data.data.total, 1750);
  assert.ok(!removed.data.data.contributions.some((row) => row.id === twiceId));
  assert.deepEqual(await noteOf(twiceId), [], 'its notification goes too');
  assert.equal((await admin.delete(sharePath(twiceId))).status, 404, 'deleted already');
  assert.equal((await admin.delete(`/api/members/${state.secondMemberId}/share-contributions/${firstId}`)).status, 404, 'another member\'s contribution');
  const audits = (await pool.query(
    `SELECT action, new_values->>'capital_change' AS change FROM audit_logs WHERE entity_type = 'share_contribution' AND entity_id = ANY($1::text[]) AND action <> 'SHARE_CONTRIBUTION_CREATED' ORDER BY id`,
    [[String(firstId), String(twiceId)]]
  )).rows;
  assert.deepEqual(audits.map((row) => [row.action, row.change]), [['SHARE_CONTRIBUTION_UPDATED', '+50.00'], ['SHARE_CONTRIBUTION_DELETED', '-200.00']]);
  const activity = (await member.get('/api/members/me/activity?category=savings&limit=50')).data.data;
  assert.ok(activity.some((row) => row.description === 'The office corrected a share capital contribution.' && row.amount === 250), JSON.stringify(activity));
  // Back to where the later tests expect the member.
  assert.equal((await admin.delete(sharePath(firstId))).data.data.total, 1500);
  assert.equal((await pool.query('SELECT share_capital::text FROM members WHERE id = $1', [state.memberId])).rows[0].share_capital, '1500.00');
});

test('savings: members with savings, history with the running balance, withdrawals', { skip }, async () => {
  // The member has 2,500.50 (Feb 1) and 30,000 (Feb 2) from the test above.
  const withdraw = (body) => admin.post('/api/members/savings/withdrawals', { memberId: state.memberId, paymentMethod: 'Cash', ...body });
  // PHP 500 always stays in savings.
  const tooMuch = await withdraw({ amount: '40000', date: '2026-02-03' });
  assert.equal(tooMuch.status, 400);
  assert.match(tooMuch.data.message, /^PHP 500\.00 must stay in the member's savings\. With a balance of PHP 32,500\.50, the most that can be withdrawn is PHP 32,000\.50\.$/);
  assert.equal((await withdraw({ amount: '32500.50', date: '2026-02-03' })).status, 400, 'not all of it');
  assert.equal((await withdraw({ amount: '32000.51', date: '2026-02-03' })).status, 400);
  // A back-dated withdrawal cannot take out money deposited later.
  const backDated = await withdraw({ amount: '3000', date: '2026-02-01' });
  assert.equal(backDated.status, 400);
  assert.match(backDated.data.message, /On 2026-02-01 the member's savings balance was only PHP 2,500\.50, and PHP 500\.00 must stay in savings/);
  assert.equal((await withdraw({ amount: '2000.51', date: '2026-02-01' })).status, 400, 'PHP 500 stays on Feb 1 too');
  assert.equal((await withdraw({ amount: '0', date: '2026-02-03' })).status, 400);
  assert.equal((await withdraw({ amount: '5', date: '2999-01-01' })).status, 400);
  assert.equal((await member.post('/api/members/savings/withdrawals', { memberId: state.memberId, amount: '5', date: '2026-02-03' })).status, 403);

  const first = await withdraw({ amount: '2000', date: '2026-02-01', reference: 'WD-1' });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.memberTotal, 30500.5);
  assert.equal(first.data.data.type, 'Withdrawal');
  assert.equal((await withdraw({ amount: '10', date: '2026-02-03', reference: 'wd-1' })).status, 409);
  // Only 500.50 was left on Feb 1, so 0.50 more at most.
  assert.equal((await withdraw({ amount: '0.51', date: '2026-02-01' })).status, 400);
  const second = await withdraw({ amount: '500.50', date: '2026-02-03', notes: 'For seeds' });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.equal(second.data.memberTotal, 30000);

  // The list of members with savings, searched by member ID or name.
  const memberNumber = (await admin.get(`/api/members/${state.memberId}`)).data.data.member_number;
  const byId = await admin.get(`/api/members/savings/members?search=${encodeURIComponent(memberNumber)}`);
  assert.equal(byId.status, 200, JSON.stringify(byId.data));
  const row = byId.data.data.find((item) => item.id === state.memberId);
  assert.deepEqual({ balance: row.balance, deposits: row.deposits, withdrawals: row.withdrawals, transactions: row.transactions }, { balance: 30000, deposits: 32500.5, withdrawals: 2500.5, transactions: 4 });
  assert.equal(row.lastTransactionDate, '2026-02-03');
  assert.ok((await admin.get('/api/members/savings/members?search=dela%20cruz')).data.data.some((item) => item.id === state.memberId));
  assert.ok((await admin.get('/api/members/savings/members?search=Cruz,%20Juan')).data.data.some((item) => item.id === state.memberId), 'last name, first name');
  assert.equal((await admin.get('/api/members/savings/members?search=nobody-here')).data.data.length, 0);
  assert.ok(!(await admin.get('/api/members/savings/members')).data.data.some((item) => item.id === state.secondMemberId), 'members without savings are not listed');
  assert.equal((await member.get('/api/members/savings/members')).status, 403);

  // One member's history: newest first, with the balance after each entry.
  const history = await admin.get(`/api/members/${state.memberId}/savings`);
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.deepEqual(history.data.summary, { balance: 30000, deposits: 32500.5, withdrawals: 2500.5, transactions: 4, maintainingBalance: 500, withdrawable: 29500 });
  assert.deepEqual(history.data.data.map((entry) => [entry.date, entry.type, entry.amount, entry.balance]), [
    ['2026-02-03', 'Withdrawal', 500.5, 30000],
    ['2026-02-02', 'Deposit', 30000, 30500.5],
    ['2026-02-01', 'Withdrawal', 2000, 500.5],
    ['2026-02-01', 'Deposit', 2500.5, 2500.5],
  ]);
  assert.equal(history.data.data[0].notes, 'For seeds');
  assert.equal(history.data.member.memberNumber, memberNumber);
  assert.equal((await admin.get('/api/members/999999/savings')).status, 404);
  assert.equal((await member.get(`/api/members/${state.memberId}/savings`)).status, 403);

  // Totals everywhere are deposits minus withdrawals.
  const all = await admin.get('/api/members/savings');
  assert.equal(all.data.summary.totalAmount, 30000);
  assert.equal(all.data.summary.withdrawals, 2500.5);
  assert.ok(all.data.data.some((entry) => entry.type === 'Withdrawal' && entry.reference === 'WD-1'));
  const mine = await member.get('/api/members/me');
  assert.equal(mine.data.data.savings.total, 30000);
  assert.deepEqual([mine.data.data.savings.transactions[0].type, mine.data.data.savings.transactions[0].balance], ['Withdrawal', 30000]);
  const audit = await pool.query(`SELECT new_values FROM audit_logs WHERE action = 'SAVINGS_WITHDRAWAL_CREATED' ORDER BY id`);
  assert.deepEqual(audit.rows.map((r) => r.new_values.total_savings), ['30500.50', '30000.00']);
  const analytics = await admin.get('/api/admin/analytics');
  assert.equal(analytics.status, 200, JSON.stringify(analytics.data));

  // A member with less than PHP 500 cannot withdraw; a terminated member gets all of it.
  const other = (body) => admin.post('/api/members/savings/withdrawals', { memberId: state.secondMemberId, paymentMethod: 'Cash', date: '2026-02-05', ...body });
  assert.equal((await admin.post('/api/members/savings', { memberId: state.secondMemberId, amount: '450', date: '2026-02-05' })).status, 201);
  assert.match((await other({ amount: '1' })).data.message, /the most that can be withdrawn is PHP 0\.00/);
  assert.deepEqual((await admin.get(`/api/members/${state.secondMemberId}/savings`)).data.summary, { balance: 450, deposits: 450, withdrawals: 0, transactions: 1, maintainingBalance: 500, withdrawable: 0 });
  assert.equal((await admin.patch(`/api/members/${state.secondMemberId}/archive`, { terminationType: 'involuntary', cause: 'failedObligations' })).status, 200);
  assert.deepEqual((await admin.get(`/api/members/${state.secondMemberId}/savings`)).data.summary, { balance: 450, deposits: 450, withdrawals: 0, transactions: 1, maintainingBalance: 0, withdrawable: 450 });
  assert.match((await other({ amount: '450.01' })).data.message, /more than the member's savings balance of PHP 450\.00/);
  const payout = await other({ amount: '450', notes: 'Membership terminated' });
  assert.equal(payout.status, 201, JSON.stringify(payout.data));
  assert.equal(payout.data.memberTotal, 0);
  assert.equal((await admin.patch(`/api/members/${state.secondMemberId}/restore`)).status, 200);
});

test('auto refresh: browsers poll which tables changed, and only see their own', { skip }, async () => {
  assert.equal((await new Client().get('/api/events/changes')).status, 401);
  const start = await admin.get('/api/events/changes');
  assert.equal(start.status, 200, JSON.stringify(start.data));
  assert.deepEqual(start.data.changes, [], 'without a cursor it only says where to start');
  const cursor = start.data.cursor;
  const memberStart = (await member.get('/api/events/changes')).data.cursor;
  assert.equal(memberStart, cursor);

  // A deposit for the other member: the admin sees it, the member does not.
  const saved = await admin.post('/api/members/savings', { memberId: state.secondMemberId, amount: '50', date: '2026-03-01' });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  const after = (response) => response.data.changes.filter((change) => BigInt(change.id) > BigInt(cursor));
  const adminPoll = await admin.get(`/api/events/changes?after=${cursor}`);
  assert.ok(after(adminPoll).some((change) => change.table === 'savings_transactions'), JSON.stringify(adminPoll.data));
  assert.ok(BigInt(adminPoll.data.cursor) > BigInt(cursor));
  const memberPoll = await member.get(`/api/events/changes?after=${memberStart}`);
  assert.ok(!after(memberPoll).some((change) => change.table === 'savings_transactions'), 'another member\'s savings stay private');

  // The member's own deposit reaches them.
  const own = await admin.post('/api/members/savings', { memberId: state.memberId, amount: '25', date: '2026-03-01' });
  assert.equal(own.status, 201);
  const mine = await member.get(`/api/events/changes?after=${memberPoll.data.cursor}`);
  assert.ok(mine.data.changes.some((change) => change.table === 'savings_transactions' && BigInt(change.id) > BigInt(memberPoll.data.cursor)), JSON.stringify(mine.data));
  // Recent changes come again with the same ids, so a change that committed late is not missed.
  const again = await member.get(`/api/events/changes?after=${mine.data.cursor}`);
  const ids = new Set(mine.data.changes.map((change) => change.id));
  assert.ok(again.data.changes.some((change) => ids.has(change.id)));
  assert.equal(again.data.cursor, mine.data.cursor);
  assert.equal((await admin.get('/api/events/changes?after=abc')).data.changes.length, 0);
});

test('loans: quote, apply, approve, installments, payments, overdue, paid', { skip }, async () => {
  // Every loan is for 6 months, repaid in one payment of the whole amount (a term sent is ignored).
  const quote = await member.post('/api/loans/quote', { farmArea: '2', amount: '50000', term: 12 });
  assert.deepEqual([quote.data.quote.maximumEligibleAmount, quote.data.quote.calculatedInterest, quote.data.quote.totalRepayment, quote.data.quote.monthlyPayment, quote.data.quote.term],
    ['100000.00', '7500.00', '57500.00', '57500.00', 6]);

  const tooMuch = await applyWithIds(member, '/api/members/me/loan-requests', { loanType: 'agricultural', amount: '150000', term: 12, purpose: 'Seeds', farmArea: '2' });
  assert.equal(tooMuch.status, 400);
  const applied = await applyWithIds(member, '/api/members/me/loan-requests', { loanType: 'agricultural', amount: '50000', term: 12, purpose: 'Rice seeds and fertilizer', farmArea: '2', totalRepayment: '1' });
  assert.equal(applied.status, 201, JSON.stringify(applied.data));
  assert.equal(applied.data.request.totalRepayment, '57500.00', 'client-sent totals are ignored');
  const twice = await applyWithIds(member, '/api/members/me/loan-requests', { loanType: 'agricultural', amount: '1000', term: 12, purpose: 'x', farmArea: '2' });
  assert.equal(twice.status, 409);

  const adminNotes = await admin.get('/api/notifications');
  assert.ok(adminNotes.data.data.some((n) => n.type === 'loan_submitted'));

  const approve = await admin.patch(`/api/admin/loan-requests/${applied.data.request.id}`, { status: 'approved' });
  assert.equal(approve.status, 200, JSON.stringify(approve.data));
  state.loanId = approve.data.loanId;
  // The approval is also texted to the mobile number on the member record.
  const approvedText = await waitForText((text) => text.message.startsWith('ACIFAC: Your loan of PHP 50,000.00 was approved.'));
  assert.deepEqual(approvedText.recipients, ['+639178888888']);
  assert.match(approvedText.message, /^ACIFAC: Your loan of PHP 50,000\.00 was approved\. Total to pay: PHP 57,500\.00 by [A-Z][a-z]+ \d{1,2}, \d{4}\.\n- ACIFAC Administrator$/);
  assert.ok(approvedText.message.length <= 160, approvedText.message);
  const detail = await admin.get(`/api/admin/loans/${state.loanId}`);
  assert.equal(detail.data.loan.totalAmount, '57500.00');
  assert.equal(detail.data.loan.balance, '57500.00');
  assert.equal(detail.data.loan.term, 6);
  assert.equal(detail.data.loan.repayment, 'single');
  // One installment of the whole amount, due 6 months after approval (moved to an office day).
  assert.equal(detail.data.installments.length, 1);
  assert.equal(detail.data.installments[0].amountDue, '57500.00');
  const dueDays = (Date.parse(detail.data.installments[0].dueDate) - Date.parse(detail.data.loan.dateApproved)) / 86400000;
  assert.ok(dueDays >= 181 && dueDays <= 186, String(dueDays));
  assert.match(detail.data.loan.id, /^L-\d{4}-\d{3}$/);

  const future = await admin.post(`/api/admin/loans/${state.loanId}/payments`, { amount: '100', paymentDate: '2999-01-01' });
  assert.equal(future.status, 400);
  const over = await admin.post(`/api/admin/loans/${state.loanId}/payments`, { amount: '60000', paymentDate: detail.data.loan.dateApproved });
  assert.equal(over.status, 400);
  // Two days before a 6-month loan is due, the member is reminded once: a notification, an email and a text.
  const { refreshLoanStatuses } = await import('../src/services/loanService.js');
  const { SQL_TODAY } = await import('../src/config/env.js');
  const dueDate = (await pool.query(`SELECT due_date FROM loan_installments WHERE loan_id = $1`, [state.loanId])).rows[0].due_date;
  const dueNotes = async () => (await pool.query(`SELECT message FROM notifications WHERE type = 'payment_due' AND user_id = $1`, [state.memberUserId])).rows;
  await pool.query(`UPDATE loan_installments SET due_date = ${SQL_TODAY} + 5 WHERE loan_id = $1`, [state.loanId]);
  await refreshLoanStatuses({ force: true });
  assert.deepEqual(await dueNotes(), [], 'no reminder 5 days before');
  await pool.query(`UPDATE loan_installments SET due_date = ${SQL_TODAY} + 2 WHERE loan_id = $1`, [state.loanId]);
  await refreshLoanStatuses({ force: true });
  await refreshLoanStatuses({ force: true });
  const due = await dueNotes();
  assert.equal(due.length, 1, 'one reminder, not repeated');
  assert.match(due[0].message, /^Your loan L-\d{4}-\d{3} \(PHP 57,500\.00\) is due on /);
  const { flushSmsOutbox: flushDue } = await import('../src/services/smsService.js');
  await flushDue();
  const dueTexts = sentTexts.filter((text) => text.message.startsWith('Your loan ') && text.message.includes('Please pay at the ACIFAC office.'));
  assert.equal(dueTexts.length, 1, 'texted once');
  assert.ok(dueTexts[0].message.length <= 160, dueTexts[0].message);
  await pool.query(`UPDATE loan_installments SET due_date = $2 WHERE loan_id = $1`, [state.loanId, dueDate]);
  await refreshLoanStatuses({ force: true });

  // Simulate time passing: move the loan 200 days into the past, past its due date.
  await pool.query(`UPDATE loans SET date_approved = date_approved - 200 WHERE id = $1`, [state.loanId]);
  await pool.query(`UPDATE loan_installments SET due_date = due_date - 200 WHERE loan_id = $1`, [state.loanId]);
  await refreshLoanStatuses({ force: true });
  await refreshLoanStatuses({ force: true });
  const overdue = await admin.get(`/api/admin/loans/${state.loanId}`);
  assert.equal(overdue.data.loan.status, 'overdue');
  assert.equal(overdue.data.loan.overdueAmount, '57500.00');
  assert.equal(overdue.data.loan.overdueInstallments, 1);
  const overdueNotes = await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE type = 'payment_overdue' AND user_id = $1`, [state.memberUserId]);
  assert.equal(overdueNotes.rows[0].n, overdue.data.loan.overdueInstallments, 'one notification per overdue installment, no duplicates');
  const overdueMail = sentEmails.filter((mail) => /Loan payment overdue/.test(mail.subject));
  assert.equal(overdueMail.length, overdue.data.loan.overdueInstallments, 'one overdue email per installment, none repeated by the second refresh');
  // The same reminders are texted, once each, to the mobile number on the member record.
  const { flushSmsOutbox } = await import('../src/services/smsService.js');
  await flushSmsOutbox();
  const overdueTexts = sentTexts.filter((text) => /is now overdue\. Please pay at the ACIFAC office\.\n- ACIFAC Administrator$/.test(text.message));
  assert.equal(overdueTexts.length, overdue.data.loan.overdueInstallments, 'one overdue text per installment');
  for (const text of overdueTexts) {
    assert.deepEqual([text.recipients, text.device, text.apiKey], [['+639178888888'], 'test-device', 'test-textbee-key']);
    assert.ok(text.message.startsWith('Installment ') && text.message.length <= 160, text.message);
  }
  const outbox = await pool.query(`SELECT status, COUNT(*)::int AS n FROM sms_outbox GROUP BY status`);
  assert.deepEqual(outbox.rows, [{ status: 'sent', n: sentTexts.length }]);

  const rest = await admin.post(`/api/admin/loans/${state.loanId}/payments`, { amount: overdue.data.loan.balance, paymentDate: overdue.data.loan.dateApproved });
  assert.equal(rest.status, 201, JSON.stringify(rest.data));
  assert.equal(rest.data.payment.interestPaid, '7500.00');
  assert.equal(rest.data.payment.principalPaid, '50000.00');
  assert.equal(rest.data.payment.remainingBalance, '0.00');
  const paid = await admin.get(`/api/admin/loans/${state.loanId}`);
  assert.equal(paid.data.loan.status, 'paid');
  assert.equal(paid.data.loan.balance, '0.00');
  assert.equal(paid.data.loan.totalPaid, '57500.00');
  assert.equal(paid.data.loan.nextPaymentDate, null);

  const mine = await member.get('/api/members/me');
  assert.equal(mine.data.data.loans[0].status, 'paid');
  assert.equal(mine.data.data.payments.length, 1);

  // Agricultural loans only.
  for (const loanType of ['emergency', 'personal']) {
    const other = await applyWithIds(member, '/api/members/me/loan-requests', { loanType, amount: '1000', term: 3, purpose: 'Repair', farmArea: '2' });
    assert.equal(other.status, 400, loanType);
    assert.match(other.data.message, /agricultural loans only/);
  }
  const declined = await applyWithIds(member, '/api/members/me/loan-requests', { amount: '1000', term: 3, purpose: 'Repair', farmArea: '2' });
  assert.equal(declined.data.request.loanType, 'agricultural', 'the loan type is agricultural when none is sent');
  // For Evaluation: it stays pending with the office's message (required, the latest replaces the one
  // before); only the office's list has it: the member's own data never does, and they are not notified.
  assert.equal((await admin.patch(`/api/admin/loan-requests/${declined.data.request.id}`, { status: 'evaluation', reason: '   ' })).status, 400);
  assert.equal((await admin.patch(`/api/admin/loan-requests/${declined.data.request.id}`, { status: 'evaluation', reason: 'Checking the IDs.' })).status, 200);
  const kept = await admin.patch(`/api/admin/loan-requests/${declined.data.request.id}`, { status: 'evaluation', reason: 'Checking the farm area with the barangay.' });
  assert.equal(kept.status, 200, JSON.stringify(kept.data));
  const evaluated = (await admin.get('/api/admin/loan-requests?status=pending&limit=100')).data.requests.find((row) => row.id === declined.data.request.id);
  assert.equal(evaluated.status, 'pending');
  assert.equal(evaluated.evaluationNotes, 'Checking the farm area with the barangay.');
  assert.ok(evaluated.evaluatedBy && evaluated.evaluatedAt, 'who saved it and when');
  const ownRequest = (await member.get('/api/members/me')).data.data.loanRequests.find((row) => row.id === declined.data.request.id);
  assert.equal(ownRequest.status, 'pending');
  assert.equal('evaluationNotes' in ownRequest, false, 'members never get the office note');
  assert.equal((await member.get('/api/notifications')).data.data.some((n) => /Checking the/.test(n.message)), false);
  const decline = await admin.patch(`/api/admin/loan-requests/${declined.data.request.id}`, { status: 'declined', reason: 'Incomplete documents' });

  // The paper-form layout sends the cash amount; the server adds the farm inputs to it.
  const paper = { loanType: 'agricultural', term: 12, farmArea: '2', borrowerPhone: '09171234567', borrowerAddress: 'Purok 1, Amnay', cropsPlanted: 'Palay', certified: true };
  const noCash = await applyWithIds(member, '/api/members/me/loan-requests', { ...paper, loanMode: 'cash', cashAmount: '' });
  assert.equal(noCash.status, 400);
  const combined = await applyWithIds(member, '/api/members/me/loan-requests', {
    ...paper, loanMode: 'combination', cashAmount: '10000', amount: '1',
    inKindItems: [{ item: 'Fertilizer', description: 'Urea', quantity: '10', unit: 'bags', unitPrice: '1500' }, { item: 'Seeds', quantity: '2.5', unit: 'bags', unitPrice: '1000.10' }],
  });
  assert.equal(combined.status, 201, JSON.stringify(combined.data));
  assert.equal(combined.data.request.amount, '27500.25', 'cash 10,000 + fertilizer 15,000 + seeds 2,500.25');
  assert.equal(combined.data.request.purpose, 'Agricultural loan for Palay (combination).');
  assert.equal(combined.data.request.inKindItems.length, 2);
  await admin.patch(`/api/admin/loan-requests/${combined.data.request.id}`, { status: 'declined', reason: 'test cleanup' });
  assert.equal(decline.status, 200);
  assert.equal((await admin.patch(`/api/admin/loan-requests/${declined.data.request.id}`, { status: 'evaluation', reason: 'Too late' })).status, 409, 'a reviewed application cannot be kept for evaluation');
  // Declines are texted too, with the reason (both are out before the SMS test below counts texts).
  const declinedText = await waitForText((text) => text.message.startsWith('ACIFAC: Your loan application for PHP 1,000.00 was declined. Reason: Incomplete documents.'));
  assert.deepEqual(declinedText.recipients, ['+639178888888']);
  await waitForText((text) => text.message.startsWith('ACIFAC: Your loan application for PHP 27,500.25 was declined. Reason: test cleanup.'));
  const memberNotes = await member.get('/api/notifications');
  assert.ok(memberNotes.data.data.some((n) => n.type === 'loan_declined' && /Incomplete documents/.test(n.message)));

  // The audit log names the borrower each payment and loan decision was for.
  const borrower = (await pool.query(`SELECT first_name || ' ' || last_name AS name, member_number FROM members WHERE id = $1`, [state.memberId])).rows[0];
  const payments = (await admin.get('/api/admin/audit-logs?module=Payments&limit=100')).data.data.filter((row) => row.entity_type === 'loan_payment');
  assert.ok(payments.length > 0);
  for (const row of payments) assert.deepEqual([row.target_name, row.target_member_number, row.target_kind], [borrower.name, borrower.member_number, 'member']);
  const requestEntries = (await admin.get('/api/admin/audit-logs?module=Loans&limit=100')).data.data.filter((row) => row.entity_type === 'loan_request' && row.entity_id === String(declined.data.request.id));
  // Newest first: declined after it was kept for evaluation twice (each message saved is logged).
  assert.deepEqual(requestEntries.map((row) => [row.action, row.target_name]), [
    ['LOAN_REJECTED', borrower.name], ['LOAN_REQUEST_EVALUATION', borrower.name], ['LOAN_REQUEST_EVALUATION', borrower.name], ['LOAN_APPLICATION_SUBMITTED', borrower.name],
  ]);
});

test('sms: a text the phone gateway refuses is retried later; members can switch SMS off', { skip }, async () => {
  const { flushSmsOutbox, queueSmsForUsers } = await import('../src/services/smsService.js');
  const textsBefore = sentTexts.length;
  const row = async () => (await pool.query(`SELECT status, attempts, last_error, retry_at > NOW() AS waiting FROM sms_outbox WHERE message = 'ACIFAC: retry test'`)).rows[0];

  smsMode = 'fail';
  assert.equal(await queueSmsForUsers([{ user_id: state.memberUserId }], () => 'ACIFAC: retry test'), 1);
  assert.equal(await flushSmsOutbox(), 0);
  const failed = await row();
  assert.deepEqual([failed.status, failed.attempts, failed.waiting], ['pending', 1, true]);
  assert.match(failed.last_error, /503/);

  smsMode = 'ok';
  assert.equal(await flushSmsOutbox(), 0, 'not retried before retry_at');
  await pool.query(`UPDATE sms_outbox SET retry_at = NOW() WHERE message = 'ACIFAC: retry test'`);
  assert.equal(await flushSmsOutbox(), 1);
  assert.deepEqual([(await row()).status, (await row()).attempts], ['sent', 2]);
  assert.equal(sentTexts.length, textsBefore + 1);

  const off = await member.patch('/api/auth/notification-preferences', { emailNotifications: true, smsNotifications: false, loanReminders: true });
  assert.equal(off.data.preferences.smsNotifications, false);
  assert.equal(await queueSmsForUsers([{ user_id: state.memberUserId }], () => 'ACIFAC: switched off'), 0);
  const on = await member.patch('/api/auth/notification-preferences', { emailNotifications: true, loanReminders: true });
  assert.equal(on.data.preferences.smsNotifications, true, 'SMS is on unless switched off');
});

test('machinery: catalogue, request, approve, overlap protection, member status', { skip }, async () => {
  const catalog = await member.get('/api/machinery/catalog');
  assert.ok(catalog.data.machinery.length >= 1);
  const machine = catalog.data.machinery.find((row) => row.status !== 'maintenance');
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();
  const plus = (days) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

  // The first machine is a harvester, booked at least a week ahead.
  const request = await member.post('/api/machinery/requests', { machineryId: machine.id, startDate: plus(8), endDate: plus(10), purpose: 'Land preparation' });
  assert.equal(request.status, 201, JSON.stringify(request.data));
  assert.equal(Number(request.data.request.duration), 2);
  assert.equal(Number(request.data.request.rentalFee), Number(machine.dailyFee) * 2);
  const other = await admin.post('/api/machinery/requests', { machineryId: machine.id, memberDatabaseId: state.secondMemberId, startDate: plus(9), endDate: plus(11), purpose: 'Hauling' });
  assert.equal(other.status, 201);

  assert.equal((await admin.patch(`/api/machinery/requests/${request.data.request.id}`, { status: 'approved' })).status, 200);
  // The member is texted that the rental was approved.
  const rentalText = await waitForText((text) => text.message.startsWith('ACIFAC: Your request to rent ') && text.message.includes(' was approved.'));
  assert.deepEqual(rentalText.recipients, ['+639178888888']);
  assert.ok(rentalText.message.length <= 160, rentalText.message);
  const overlap = await admin.patch(`/api/machinery/requests/${other.data.request.id}`, { status: 'approved' });
  assert.equal(overlap.status, 409);
  const booked = await member.post('/api/machinery/requests', { machineryId: machine.id, startDate: plus(9), endDate: plus(9), purpose: 'x' });
  assert.equal(booked.status, 409);

  const mine = await member.get('/api/members/me');
  assert.equal(mine.data.data.rentalRequests[0].status, 'approved');
  assert.equal(mine.data.data.rentalRequests[0].operationStatus, 'scheduled');

  const created = await admin.post('/api/machinery', { name: 'Combine Harvester', type: 'Harvester', dailyFee: '1500', acquisitionDate: '2026-01-10' });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const maintenance = await admin.patch(`/api/machinery/${created.data.machinery.id}`, { status: 'maintenance' });
  assert.equal(maintenance.data.machinery.status, 'maintenance');
  const blocked = await member.post('/api/machinery/requests', { machineryId: created.data.machinery.id, startDate: plus(1), endDate: plus(1), purpose: 'x' });
  assert.equal(blocked.status, 409);

  // On the booking's last day the member is reminded, once, that the machine is due back.
  const { refreshRentalStatuses } = await import('../src/controllers/machineryController.js');
  const operation = (await pool.query('SELECT id, member_id FROM machinery_operations WHERE rental_request_id = $1', [request.data.request.id])).rows[0];
  await pool.query('UPDATE machinery_operations SET start_date = $2::date, end_date = $2::date WHERE id = $1', [operation.id, today]);
  await refreshRentalStatuses();
  await refreshRentalStatuses();
  const reminders = (await pool.query(
    `SELECT n.title, n.message, n.link FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.member_id = $1 AND n.dedupe_key = $2`,
    [operation.member_id, `rental-return-${operation.id}`]
  )).rows;
  assert.equal(reminders.length, 1);
  assert.deepEqual([reminders[0].title, reminders[0].link], ['Time to return the machine', '/rental-booking']);
  assert.match(reminders[0].message, new RegExp(`Your rental of ${machine.name} ends today`));
});

test('machinery: the office rents to a non-member by name only', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();
  const plus = (days) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const pump = (await admin.get('/api/machinery')).data.machinery.find((row) => row.id === 'RT-02');
  const base = { machineryId: pump.id, clientCategory: 'non_member', startDate: plus(20), endDate: plus(22), purpose: 'Land preparation' };

  assert.equal((await admin.post('/api/machinery/requests', { ...base, clientName: '   ' })).status, 400, 'a name is required');
  assert.equal((await admin.post('/api/machinery/requests', { ...base, clientCategory: 'guest', clientName: 'Rosa Reyes' })).status, 400);
  assert.equal((await member.post('/api/machinery/requests', { ...base, clientName: 'Rosa Reyes' })).status, 403, 'members book only for themselves');
  assert.equal((await admin.post('/api/machinery/requests', { ...base, clientCategory: 'member', clientName: 'Rosa Reyes' })).status, 400, 'a member rental still needs the member');

  const notesBefore = (await pool.query(`SELECT COUNT(*)::int AS count FROM notifications WHERE type IN ('rental_approved', 'rental_declined')`)).rows[0].count;
  const mailsBefore = sentEmails.length;
  const textsBefore = sentTexts.length;
  const created = await admin.post('/api/machinery/requests', { ...base, clientName: 'Rosa Reyes', memberDatabaseId: state.memberId });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const request = created.data.request;
  assert.deepEqual([request.clientCategory, request.memberName, request.memberId, request.memberDatabaseId], ['non_member', 'Rosa Reyes', null, null], 'the member ID sent along is ignored');
  assert.equal(Number(request.rentalFee), Number(pump.dailyFee) * 2, 'the same daily fee as members');

  assert.equal((await admin.patch(`/api/machinery/requests/${request.id}`, { status: 'approved' })).status, 200);
  const data = (await admin.get('/api/machinery')).data;
  assert.equal(data.requests.find((row) => row.id === request.id).status, 'approved');
  const operation = data.operations.find((row) => row.rentalRequestId === request.id);
  assert.deepEqual([operation.clientCategory, operation.memberName, operation.memberId, operation.status], ['non_member', 'Rosa Reyes', null, 'scheduled']);
  // The dates are booked for everyone, and nobody's account is notified or emailed.
  assert.equal((await member.post('/api/machinery/requests', { machineryId: pump.id, startDate: plus(21), endDate: plus(21), purpose: 'x' })).status, 409);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS count FROM notifications WHERE type IN ('rental_approved', 'rental_declined')`)).rows[0].count, notesBefore);
  assert.equal(sentEmails.length, mailsBefore);
  assert.equal(sentTexts.length, textsBefore, 'nor texted');
  assert.ok(!(await member.get('/api/members/me')).data.data.rentalRequests.some((row) => row.id === request.id), 'not in any member\'s history');
  const audit = (await pool.query(`SELECT description FROM audit_logs WHERE entity_type = 'rental_request' AND entity_id = $1 ORDER BY id`, [String(request.id)])).rows.map((row) => row.description);
  assert.deepEqual(audit, [`Rental request for ${pump.name} by Rosa Reyes (non-member)`, 'Rental request approved for Rosa Reyes (non-member)']);
  // In the audit log the rental is for the non-member, by name only.
  const logged = (await admin.get('/api/admin/audit-logs?module=Machinery&limit=100')).data.data.filter((row) => row.entity_type === 'rental_request' && row.entity_id === String(request.id));
  assert.deepEqual(logged.map((row) => [row.target_name, row.target_kind, row.target_member_number]), [['Rosa Reyes', 'name', null], ['Rosa Reyes', 'name', null]]);

  // The database itself keeps the two kinds apart.
  await assert.rejects(pool.query(`UPDATE rental_requests SET member_id = $1 WHERE id = $2`, [state.memberId, request.id]), /rental_request_client_valid/);
  await assert.rejects(pool.query(`UPDATE machinery_operations SET member_name = ' ' WHERE id = $1`, [operation.id]), /machinery_operation_client_valid/);
});

test('machinery services: dated rates, fees, payments, expenses and the PhilMech report', { skip }, async () => {
  // sql/050: ACIFAC's fleet is two rotavators with tractor and two Kubota harvesters,
  // each with its own ID, all paid per service, with the rates the office had set.
  const fleet = (await admin.get('/api/machinery')).data.machinery;
  const tractor = fleet.find((row) => row.id === 'RT-01');
  const harvester = fleet.find((row) => row.id === 'HK-01');
  const seeded = fleet.filter((row) => /^(RT|HK)-/.test(row.id)).map((row) => [row.id, row.name, row.type, row.pricingMode]);
  assert.deepEqual(seeded, [
    ['HK-01', 'Harvester Kubota 1', 'Harvester Kubota', 'per_service'], ['HK-02', 'Harvester Kubota 2', 'Harvester Kubota', 'per_service'],
    ['RT-01', 'Rotavator w/ Tractor 1', 'Rotavator w/ Tractor', 'per_service'], ['RT-02', 'Rotavator w/ Tractor 2', 'Rotavator w/ Tractor', 'per_service'],
  ]);
  assert.ok(!fleet.some((row) => /^M-00[1-8]$/.test(row.id) && ['Water Pump', 'Rice Thresher', 'Hand Tractor'].includes(row.name)), 'the earlier machines are gone');
  for (const id of ['RT-01', 'RT-02']) {
    const rates = (await admin.get(`/api/machinery/${id}/rates`)).data.rates;
    assert.deepEqual(rates.map((rate) => [rate.serviceType, rate.unit, rate.memberRate, rate.nonMemberRate, rate.effectiveFrom, rate.effectiveTo]).sort(), [
      ['Rotavator', 'per_ha', '2800.00', '2800.00', '2026-01-01', '2026-04-30'], ['Rotavator', 'per_ha', '3800.00', '4000.00', '2026-05-01', null],
      ['Squadrone', 'per_ha', '3400.00', '3400.00', '2026-05-01', null], ['Squadrone', 'per_ha', '3500.00', '3500.00', '2026-04-01', '2026-04-30'],
      ['Tudling', 'per_ha', '1800.00', '1800.00', '2026-01-01', null],
    ], `${id} keeps the tractor's rates`);
  }
  // sql/069: the all-year harvest rate (10 / 12 bags per 100) ends the day before the
  // Combined Harvester Policy's seasonal shares begin: dry season 9 / 10 bags per 100,
  // wet season 4 / 5 bags per hectare.
  const migrated = (await pool.query(`SELECT applied_at FROM app_schema_migrations WHERE filename LIKE '069_%'`)).rows[0].applied_at;
  const seasonsFrom = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(migrated);
  const dayBefore = new Date(Date.parse(`${seasonsFrom}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  for (const id of ['HK-01', 'HK-02']) {
    const rates = (await admin.get(`/api/machinery/${id}/rates`)).data.rates;
    assert.deepEqual(rates.map((rate) => [rate.serviceType, rate.unit, rate.season, rate.memberRate, rate.nonMemberRate, rate.effectiveFrom, rate.effectiveTo]).sort(), [
      ['Harvesting', 'bags_per_ha', 'wet', '4.00', '5.00', seasonsFrom, null],
      ['Harvesting', 'per_100_bags', null, '10.00', '12.00', '2020-12-08', dayBefore],
      ['Harvesting', 'per_100_bags', 'dry', '9.00', '10.00', seasonsFrom, null],
    ], `${id} has the policy's seasonal rates`);
  }

  // Members book any machine of the fleet; its fee is charged when the work is recorded here.
  const catalog = (await member.get('/api/machinery/catalog')).data.machinery;
  assert.deepEqual(catalog.filter((row) => /^(RT|HK)-/.test(row.id)).map((row) => row.id), ['HK-01', 'HK-02', 'RT-01', 'RT-02']);
  const booking = await member.post('/api/machinery/requests', { machineryId: tractor.id, startDate: '2099-01-01', endDate: '2099-01-03', purpose: 'Land preparation' });
  assert.equal(booking.status, 201, JSON.stringify(booking.data));
  assert.deepEqual([booking.data.request.duration, Number(booking.data.request.rentalFee)], [2, 0]);
  // A decline needs the reason; the member gets it by email, text and notification, and sees it under Rental Booking.
  const noReason = await admin.patch(`/api/machinery/requests/${booking.data.request.id}`, { status: 'declined' });
  assert.deepEqual([noReason.status, noReason.data.message], [400, 'Give the reason the request is declined.']);
  assert.equal((await admin.patch(`/api/machinery/requests/${booking.data.request.id}`, { status: 'declined', reason: 'The tractor is in the shop for repairs.' })).status, 200);
  const declinedMail = await waitForMail((mail) => mail.subject === 'ACIFAC machinery rental declined' && mail.text.includes('Reason: The tractor is in the shop for repairs.'));
  assert.ok(declinedMail.to, 'sent to the member');
  // The text has as much of the reason as fits one SMS; the email has all of it.
  const declinedRental = await waitForText((text) => text.message.startsWith(`ACIFAC: Your request to rent ${tractor.name} from Jan 1 to Jan 3, 2099 was declined. Reason: The tractor is in the shop`));
  assert.deepEqual(declinedRental.recipients, ['+639178888888']);
  assert.ok(declinedRental.message.length <= 160, declinedRental.message);
  const mineNow = (await member.get('/api/members/me')).data.data.rentalRequests.find((row) => row.id === booking.data.request.id);
  assert.deepEqual([mineNow.status, mineNow.reviewNotes], ['declined', 'The tractor is in the shop for repairs.']);
  assert.equal((await admin.get('/api/machinery')).data.requests.find((row) => row.id === booking.data.request.id).reviewNotes, 'The tractor is in the shop for repairs.');
  assert.ok((await member.get('/api/notifications?limit=100')).data.data.some((note) => note.type === 'rental_declined' && /Reason: The tractor is in the shop for repairs\.$/.test(note.message)));
  assert.equal((await member.get('/api/machinery/day-rentals')).status, 404, 'Day Rentals are gone');
  assert.equal((await member.get('/api/machinery/services')).status, 403);

  // The report's member cases use the registered test member (the fee does not depend on the name).
  const galopeId = state.memberId;

  const quote = await admin.post('/api/machinery/services/quote', { machineryId: tractor.id, serviceType: 'rotavator', serviceDate: '2026-06-10', clientCategory: 'member', areaHa: '1.5' });
  assert.equal(quote.status, 200, JSON.stringify(quote.data));
  assert.equal(quote.data.quote.feeAmount, '5700.00');
  const early = await admin.post('/api/machinery/services/quote', { machineryId: tractor.id, serviceType: 'Squadrone', serviceDate: '2026-03-15', clientCategory: 'member', areaHa: '1' });
  assert.equal(early.status, 400);
  assert.match(early.data.message, /No Squadrone rate/);

  const base = { machineryId: tractor.id, croppingPeriod: '1st', year: 2026 };
  const rotavator = await admin.post('/api/machinery/services', { ...base, serviceType: 'Rotavator', serviceDate: '2026-06-10', clientCategory: 'member', memberDatabaseId: galopeId, areaHa: '1.5', amountPaid: '4000' });
  assert.equal(rotavator.status, 201, JSON.stringify(rotavator.data));
  assert.equal(rotavator.data.service.clientName, 'Juan Dela Cruz', 'a member\'s name and address come from the member record');
  assert.ok(rotavator.data.service.clientAddress);
  assert.equal(rotavator.data.service.feeAmount, '5700.00');
  assert.equal(rotavator.data.service.balance, '1700.00');
  assert.equal(rotavator.data.service.paymentStatus, 'partial');

  const squadrone = await admin.post('/api/machinery/services', { ...base, serviceType: 'Squadrone', serviceDate: '2026-06-11', clientCategory: 'non_member', clientName: 'Eleseo Acosta', clientAddress: 'Calintaan', areaHa: '1', amountPaid: '2000' });
  assert.equal(squadrone.status, 201, JSON.stringify(squadrone.data));
  assert.equal(squadrone.data.service.feeAmount, '3400.00');
  assert.equal(squadrone.data.service.balance, '1400.00');
  assert.equal(squadrone.data.service.memberDatabaseId, null);

  // A harvest is paid in hunos: bags typed in by the office, with no value of a bag and no peso fee.
  const harvestBase = { machineryId: harvester.id, serviceType: 'Harvesting', serviceDate: '2026-05-05', croppingPeriod: '1st', year: 2026, totalBags: '100' };
  const memberHarvest = await admin.post('/api/machinery/services', { ...harvestBase, clientCategory: 'member', memberDatabaseId: galopeId, areaHa: '2', feeBags: '10' });
  const guestHarvest = await admin.post('/api/machinery/services', { ...harvestBase, clientCategory: 'non_member', clientName: 'Rosa Reyes', feeBags: '12', bagValue: '1000' });
  assert.equal(memberHarvest.status, 201, JSON.stringify(memberHarvest.data));
  assert.deepEqual([memberHarvest.data.service.feeBags, memberHarvest.data.service.feeAmount, memberHarvest.data.service.balance, memberHarvest.data.service.paymentStatus], ['10.00', '0.00', '0.00', 'full']);
  assert.equal(guestHarvest.status, 201, JSON.stringify(guestHarvest.data));
  assert.deepEqual([guestHarvest.data.service.feeBags, guestHarvest.data.service.rateUsed, guestHarvest.data.service.bagValue, guestHarvest.data.service.feeAmount], ['12.00', '12.00', null, '0.00']);
  const noHunos = await admin.post('/api/machinery/services', { ...harvestBase, clientCategory: 'non_member', clientName: 'Rosa Reyes' });
  assert.deepEqual([noHunos.status, noHunos.data.message], [400, 'Enter the hunos, in bags.']);
  const tooMuch = await admin.post('/api/machinery/services', { ...harvestBase, clientCategory: 'non_member', clientName: 'Rosa Reyes', feeBags: '100.5' });
  assert.deepEqual([tooMuch.status, tooMuch.data.message], [400, 'Hunos cannot be more than the total bags harvested.']);
  const inPesos = await admin.post('/api/machinery/services', { ...harvestBase, clientCategory: 'non_member', clientName: 'Rosa Reyes', feeBags: '12', amountPaid: '500' });
  assert.equal(inPesos.status, 400, 'a harvest is not paid in pesos');
  const changedFee = await admin.post('/api/machinery/services', { ...harvestBase, clientCategory: 'non_member', clientName: 'Rosa Reyes', feeBags: '12', feeAmount: '500', feeOverrideReason: 'Discount' });
  assert.deepEqual([changedFee.status, changedFee.data.service.feeAmount, changedFee.data.service.computedFeeAmount], [201, '0.00', null], 'a harvest has no peso fee to change');
  assert.equal((await admin.request('DELETE', `/api/machinery/services/${changedFee.data.service.id}`)).status, 200);

  // A changed fee needs a reason and keeps the fee from the rate.
  const tudling = { ...base, serviceType: 'Tudling', serviceDate: '2026-06-12', clientCategory: 'non_member', clientName: 'Pedro Santos', areaHa: '1', feeAmount: '1500' };
  assert.equal((await admin.post('/api/machinery/services', tudling)).status, 400);
  const discounted = await admin.post('/api/machinery/services', { ...tudling, feeOverrideReason: 'Board-approved discount' });
  assert.equal(discounted.status, 201, JSON.stringify(discounted.data));
  assert.equal(discounted.data.service.computedFeeAmount, '1800.00');
  assert.equal(discounted.data.service.feeAmount, '1500.00');
  assert.equal(discounted.data.service.paymentStatus, 'unpaid');

  const serviceId = rotavator.data.service.id;
  const over = await admin.post(`/api/machinery/services/${serviceId}/payments`, { amount: '1700.01', paymentDate: '2026-06-20' });
  assert.equal(over.status, 400);
  const paid = await admin.post(`/api/machinery/services/${serviceId}/payments`, { amount: '1700', paymentDate: '2026-06-20' });
  assert.equal(paid.status, 201, JSON.stringify(paid.data));
  assert.equal(paid.data.service.paymentStatus, 'full');
  assert.equal(paid.data.payments.length, 2);
  const voided = await admin.request('DELETE', `/api/machinery/services/${serviceId}/payments/${paid.data.payments[1].id}`);
  assert.equal(voided.data.service.balance, '1700.00');
  assert.equal((await admin.request('DELETE', `/api/machinery/services/${serviceId}`)).status, 409, 'services with payments are not deleted');
  const lowered = await admin.patch(`/api/machinery/services/${serviceId}`, { ...base, serviceType: 'Rotavator', serviceDate: '2026-06-10', clientCategory: 'member', memberDatabaseId: galopeId, areaHa: '1' });
  assert.equal(lowered.status, 409, 'the fee cannot drop below what was collected');

  // A new open-ended rate ends the previous one the day before.
  const newRate = await admin.post(`/api/machinery/${tractor.id}/rates`, { serviceType: 'tudling', unit: 'per_ha', memberRate: '2000', nonMemberRate: '2200', effectiveFrom: '2026-07-01' });
  assert.equal(newRate.status, 201, JSON.stringify(newRate.data));
  const rates = (await admin.get(`/api/machinery/${tractor.id}/rates`)).data.rates.filter((rate) => rate.serviceType === 'Tudling');
  assert.deepEqual(rates.map((rate) => [rate.effectiveFrom, rate.effectiveTo, rate.memberRate]), [['2026-01-01', '2026-06-30', '1800.00'], ['2026-07-01', null, '2000.00']]);
  const julyQuote = await admin.post('/api/machinery/services/quote', { machineryId: tractor.id, serviceType: 'Tudling', serviceDate: '2026-07-02', clientCategory: 'non_member', areaHa: '1' });
  assert.equal(julyQuote.data.quote.feeAmount, '2200.00');
  assert.equal((await admin.post(`/api/machinery/${tractor.id}/rates`, { serviceType: 'Tudling', unit: 'per_ha', memberRate: '1', nonMemberRate: '1', effectiveFrom: '2026-06-01', effectiveTo: '2026-06-10' })).status, 409);
  assert.equal((await admin.request('DELETE', `/api/machinery/rates/${rates[0].id}`)).status, 409, 'a rate used by a service is ended, not deleted');

  const fuel = await admin.post('/api/machinery/expenses', { machineryId: tractor.id, expenseDate: '2026-06-01', croppingPeriod: '1st', year: 2026, category: 'fuel', amount: '2500', description: 'Diesel' });
  assert.equal(fuel.status, 201, JSON.stringify(fuel.data));
  await admin.post('/api/machinery/expenses', { machineryId: tractor.id, expenseDate: '2026-06-05', croppingPeriod: '1st', year: 2026, category: 'repair_maintenance', amount: '3000', description: 'Rotavator blades' });
  const late = await admin.post('/api/machinery/expenses', { machineryId: tractor.id, expenseDate: '2026-08-15', croppingPeriod: '1st', year: 2026, category: 'labor', amount: '1500' });
  const expenses = await admin.get(`/api/machinery/expenses?croppingPeriod=1st&year=2026`);
  assert.equal(expenses.data.totals.total, '7000.00');
  assert.equal((await admin.put('/api/machinery/period-balances', { machineryId: tractor.id, croppingPeriod: '1st', year: 2026, beginningCash: '10000', otherIncome: '500' })).status, 200);

  const report = await admin.get(`/api/machinery/reports/philmech?croppingPeriod=1st&year=2026&fromMonth=1&toMonth=7`);
  assert.equal(report.status, 200, JSON.stringify(report.data));
  const tractorReport = report.data.report.machines.find((row) => row.machineryId === tractor.id);
  assert.deepEqual(tractorReport.implements, [], 'the rotavator is part of the machine');
  assert.deepEqual(tractorReport.summary.farmers, { member: 1, nonMember: 2, total: 3 });
  assert.deepEqual(tractorReport.summary.areaHa, { member: '1.5000', nonMember: '2.0000', total: '3.5000' });
  assert.deepEqual(tractorReport.summary.grossIncome, { collected: '6000.00', collectibles: '4600.00', total: '10600.00' });
  assert.equal(tractorReport.summary.operatingExpenses, '7000.00');
  assert.equal(tractorReport.summary.availableFunds, '3600.00');
  assert.deepEqual(tractorReport.cashFlow.outflows, { fuel: '2500.00', labor: '1500.00', repair_maintenance: '3000.00', other: '0.00' });
  assert.equal(tractorReport.cashFlow.totalSourceOfCash, '16500.00');
  assert.equal(tractorReport.cashFlow.netCashFlow, '9500.00');
  assert.equal(tractorReport.clientTotals.accountsReceivable, '4600.00');
  assert.deepEqual(tractorReport.warnings.map((warning) => warning.code), ['EXPENSE_OUTSIDE_MONTHS', 'FEE_CHANGED', 'UNPAID_NO_PAYMENT']);
  const harvestReport = report.data.report.machines.find((row) => row.machineryId === harvester.id);
  assert.deepEqual(harvestReport.summary.bags, { member: '100.00', nonMember: '100.00', total: '200.00' });
  assert.ok(harvestReport.warnings.some((warning) => warning.code === 'SERVICE_WITHOUT_AREA'));

  assert.equal((await admin.request('DELETE', `/api/machinery/expenses/${late.data.expense.id}`)).status, 200);
  const expenseChanges = (await pool.query(`SELECT action, new_values ->> 'capital_change' AS change FROM audit_logs WHERE entity_type = 'machinery_expense' AND entity_id = $1 ORDER BY id`, [String(late.data.expense.id)])).rows;
  assert.deepEqual(expenseChanges.map((row) => [row.action, row.change]), [['MACHINERY_EXPENSE_RECORDED', '-1500.00'], ['MACHINERY_EXPENSE_DELETED', '+1500.00']], 'an expense takes from the capital; deleting it puts the money back');
  assert.equal((await admin.request('DELETE', `/api/machinery/services/${discounted.data.service.id}`)).status, 200);
  const actions = (await pool.query(`SELECT action FROM audit_logs WHERE module = 'Machinery' AND action LIKE 'MACHINERY_%' GROUP BY action ORDER BY action`)).rows.map((row) => row.action);
  for (const action of ['MACHINERY_EXPENSE_DELETED', 'MACHINERY_EXPENSE_RECORDED', 'MACHINERY_PERIOD_BALANCE_RECORDED', 'MACHINERY_RATE_ADDED', 'MACHINERY_RATE_UPDATED',
    'MACHINERY_SERVICE_DELETED', 'MACHINERY_SERVICE_PAYMENT_RECEIVED', 'MACHINERY_SERVICE_PAYMENT_VOIDED', 'MACHINERY_SERVICE_RECORDED']) {
    assert.ok(actions.includes(action), `${action} is audited`);
  }
});

test('machinery bag sales: bags from the hunos of harvests, sold by the kilo at a price typed in', { skip }, async () => {
  assert.equal((await member.get('/api/machinery/bag-sales')).status, 403);
  const start = (await admin.get('/api/machinery/bag-sales')).data.stock.rice;
  const bags = (value) => Number(value);

  // 200 bags harvested with a hunos of 10 bags: the cooperative has the 10 bags from the harvest.
  const harvestInput = {
    machineryId: 'HK-02', serviceType: 'Harvesting', serviceDate: '2026-05-20', croppingPeriod: '1st', year: 2026,
    clientCategory: 'member', memberDatabaseId: state.memberId, totalBags: '200', feeBags: '10', areaHa: '2',
  };
  const harvest = await admin.post('/api/machinery/services', harvestInput);
  assert.equal(harvest.status, 201, JSON.stringify(harvest.data));
  assert.deepEqual([harvest.data.service.feeBags, harvest.data.service.feeAmount], ['10.00', '0.00']);
  let stock = (await admin.get('/api/machinery/bag-sales')).data.stock.rice;
  assert.equal(bags(stock.received), bags(start.received) + 10, 'the hunos is bags received');
  assert.equal(bags(stock.toCollect), bags(start.toCollect), 'nothing to collect: the hunos is taken at the harvest');
  assert.equal(bags(stock.onHand), bags(start.onHand) + 10);

  // Every sale records its bags, kilograms and the price typed in; nothing is multiplied.
  const tooMany = await admin.post('/api/machinery/bag-sales', { saleDate: '2026-06-01', bags: (bags(stock.onHand) + 1).toFixed(2), kilograms: '500', amount: '9000' });
  assert.equal(tooMany.status, 409, 'no more bags can be sold than the cooperative holds');
  assert.match(tooMany.data.message, /on hand/);
  const first = await admin.post('/api/machinery/bag-sales', { saleDate: '2026-06-01', bags: '4', kilograms: '205.5', amount: '3800', buyer: 'Mindoro Rice Mill' });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.deepEqual([first.data.sale.bags, first.data.sale.kilograms, first.data.sale.pricePerBag, first.data.sale.amount, first.data.sale.buyer], ['4.00', '205.50', null, '3800.00', 'Mindoro Rice Mill']);
  const second = await admin.post('/api/machinery/bag-sales', { saleDate: '2026-06-15', bags: '2.5', kilograms: '120', amount: '2551.25' });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.equal(second.data.sale.amount, '2551.25', 'the price is the one typed in');

  for (const wrong of [{ bags: '0', kilograms: '50', amount: '900' }, { bags: '', kilograms: '50', amount: '900' }, { bags: '1', kilograms: '50', amount: '' }, { bags: '1', kilograms: '50', amount: '0' },
    { bags: '1.234', kilograms: '50', amount: '900' }, { bags: '1', kilograms: '', amount: '900' }, { bags: '1', kilograms: '0', amount: '900' }, { bags: '1', kilograms: '50.123', amount: '900' }]) {
    assert.equal((await admin.post('/api/machinery/bag-sales', { saleDate: '2026-06-01', ...wrong })).status, 400, JSON.stringify(wrong));
  }
  assert.equal((await admin.post('/api/machinery/bag-sales', { saleDate: '2099-01-01', bags: '1', kilograms: '50', amount: '900' })).status, 400, 'a sale cannot be dated in the future');

  let list = (await admin.get('/api/machinery/bag-sales?year=2026')).data;
  assert.deepEqual(list.sales.slice(0, 2).map((sale) => sale.id), [second.data.sale.id, first.data.sale.id], 'newest sale first');
  stock = list.stock.rice;
  assert.equal(bags(stock.sold), bags(start.sold) + 6.5);
  assert.equal(bags(stock.onHand), bags(start.onHand) + 3.5, 'received - sold');
  assert.equal((await admin.get('/api/machinery/bag-sales?year=2025')).data.sales.length, 0);
  const totals = (await admin.get('/api/machinery/bag-sales?year=2026&search=rice mill')).data.totals;
  assert.deepEqual(totals, { count: 1, bags: '4.00', kilograms: '205.50', amount: '3800.00' });

  // An edit is checked against the bags on hand without the sale being edited.
  const tooBig = await admin.patch(`/api/machinery/bag-sales/${first.data.sale.id}`, { saleDate: '2026-06-01', bags: (bags(stock.onHand) + 4.01).toFixed(2), kilograms: '500', amount: '9000' });
  assert.equal(tooBig.status, 409);
  const edited = await admin.patch(`/api/machinery/bag-sales/${first.data.sale.id}`, { saleDate: '2026-06-01', bags: (bags(stock.onHand) + 4).toFixed(2), kilograms: '380', amount: '7000', buyer: 'Mindoro Rice Mill' });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.deepEqual([edited.data.sale.kilograms, edited.data.sale.amount], ['380.00', '7000.00']);
  assert.equal(bags((await admin.get('/api/machinery/bag-sales')).data.stock.rice.onHand), 0, 'every bag on hand sold');

  // Correcting the hunos to 20 bags brings in the other 10 bags.
  const corrected = await admin.patch(`/api/machinery/services/${harvest.data.service.id}`, { ...harvestInput, feeBags: '20' });
  assert.equal(corrected.status, 200, JSON.stringify(corrected.data));
  stock = (await admin.get('/api/machinery/bag-sales')).data.stock.rice;
  assert.equal(bags(stock.onHand), 10);
  assert.equal(bags(stock.toCollect), bags(start.toCollect));

  assert.equal((await admin.request('DELETE', `/api/machinery/bag-sales/${second.data.sale.id}`)).status, 200);
  assert.equal((await admin.request('DELETE', `/api/machinery/bag-sales/${second.data.sale.id}`)).status, 404);
  assert.equal(bags((await admin.get('/api/machinery/bag-sales')).data.stock.rice.onHand), 12.5);

  // A harvest recorded before the hunos was typed in (with a value of one bag)
  // counts what was paid of its peso fee, in bags; saved again, its peso
  // payments have to be voided first.
  const id = harvest.data.service.id;
  await pool.query('UPDATE machinery_services SET bag_value = 900, fee_amount = 18000 WHERE id = $1', [id]);
  await pool.query(`INSERT INTO machinery_service_payments (service_id, amount, payment_date) VALUES ($1, 9000, '2026-06-20')`, [id]);
  stock = (await admin.get('/api/machinery/bag-sales')).data.stock.rice;
  assert.equal(bags(stock.received), bags(start.received) + 10, 'PHP 9,000 paid / PHP 900 a bag');
  assert.equal(bags(stock.toCollect), bags(start.toCollect) + 10, 'PHP 9,000 still owed / PHP 900 a bag');
  const resaved = await admin.patch(`/api/machinery/services/${id}`, { ...harvestInput, feeBags: '20' });
  assert.equal(resaved.status, 409);
  assert.match(resaved.data.message, /paid in hunos \(bags\), so void those payments first/);
  await pool.query('DELETE FROM machinery_service_payments WHERE service_id = $1', [id]);
  assert.equal((await admin.patch(`/api/machinery/services/${id}`, { ...harvestInput, feeBags: '20' })).data.service.bagValue, null, 'saved again: paid in hunos');
  assert.equal(bags((await admin.get('/api/machinery/bag-sales')).data.stock.rice.onHand), 12.5);
  const audited = (await pool.query(`SELECT action FROM audit_logs WHERE entity_type = 'machinery_bag_sale' ORDER BY id`)).rows.map((row) => row.action);
  assert.deepEqual([...new Set(audited)], ['MACHINERY_BAG_SALE_RECORDED', 'MACHINERY_BAG_SALE_UPDATED', 'MACHINERY_BAG_SALE_DELETED']);

  // Corn: its own rates, its own hunos and its own stock; corn is never sold as palay.
  const cornStart = (await admin.get('/api/machinery/bag-sales')).data.stock.corn;
  const riceBefore = (await admin.get('/api/machinery/bag-sales')).data.stock.rice;
  const noCornRate = await admin.post('/api/machinery/services', { ...harvestInput, crop: 'corn', feeBags: '6' });
  assert.equal(noCornRate.status, 400, 'a corn harvest needs a corn rate');
  assert.match(noCornRate.data.message, /for corn/);
  assert.equal((await admin.post('/api/machinery/services', { ...harvestInput, crop: 'wheat', feeBags: '6' })).status, 400);
  const ratesBefore = (await admin.get('/api/machinery/HK-02/rates')).data.rates;
  assert.ok(ratesBefore.length > 0 && ratesBefore.filter((rate) => ['per_100_bags', 'bags_per_ha'].includes(rate.unit)).every((rate) => rate.crop === 'rice'), 'harvesting rates recorded before are rice');
  const cornRate = await admin.post('/api/machinery/HK-02/rates', { serviceType: 'Harvesting', unit: 'per_100_bags', season: 'dry', crop: 'corn', memberRate: '7', nonMemberRate: '8', effectiveFrom: '2026-01-01' });
  assert.equal(cornRate.status, 201, `a corn rate runs beside the rice rate: ${JSON.stringify(cornRate.data)}`);
  assert.equal(cornRate.data.rate.crop, 'corn');
  const riceAfter = (await admin.get('/api/machinery/HK-02/rates')).data.rates.filter((rate) => rate.crop !== 'corn');
  assert.deepEqual(riceAfter.map((rate) => [rate.id, rate.effectiveTo]), ratesBefore.map((rate) => [rate.id, rate.effectiveTo]), 'a corn rate does not end the rice rate');
  const cornAgain = await admin.post('/api/machinery/HK-02/rates', { serviceType: 'Harvesting', unit: 'per_100_bags', season: 'dry', crop: 'corn', memberRate: '7', nonMemberRate: '8', effectiveFrom: '2026-01-01', effectiveTo: '2026-03-01' });
  assert.equal(cornAgain.status, 409, 'two corn rates still cannot overlap');
  const cornHarvest = await admin.post('/api/machinery/services', { ...harvestInput, crop: 'corn', feeBags: '6' });
  assert.equal(cornHarvest.status, 201, JSON.stringify(cornHarvest.data));
  assert.deepEqual([cornHarvest.data.service.crop, cornHarvest.data.service.rateUsed, cornHarvest.data.service.feeBags], ['corn', '7.00', '6.00']);
  assert.equal(harvest.data.service.crop, 'rice', 'a harvest without a crop is rice');
  const afterCorn = (await admin.get('/api/machinery/bag-sales')).data.stock;
  assert.equal(bags(afterCorn.corn.received), bags(cornStart.received) + 6);
  assert.equal(bags(afterCorn.rice.onHand), bags(riceBefore.onHand), 'corn hunos is not palay');
  const cornTooMany = await admin.post('/api/machinery/bag-sales', { crop: 'corn', saleDate: '2026-06-01', bags: (bags(afterCorn.corn.onHand) + 1).toFixed(2), kilograms: '400', amount: '5000' });
  assert.equal(cornTooMany.status, 409);
  assert.match(cornTooMany.data.message, /corn/);
  const cornSale = await admin.post('/api/machinery/bag-sales', { crop: 'corn', saleDate: '2026-06-01', bags: '6', kilograms: '300', amount: '4200' });
  assert.equal(cornSale.status, 201, JSON.stringify(cornSale.data));
  assert.equal(cornSale.data.sale.crop, 'corn');
  const afterSale = (await admin.get('/api/machinery/bag-sales')).data.stock;
  assert.equal(bags(afterSale.corn.onHand), bags(cornStart.onHand));
  assert.equal(bags(afterSale.rice.onHand), bags(riceBefore.onHand), 'a corn sale leaves the palay');
  assert.deepEqual((await admin.get('/api/machinery/bag-sales?crop=corn')).data.sales.map((sale) => sale.id), [cornSale.data.sale.id]);
  // Moving the corn harvest to rice: its bags become palay and the corn sold is more than the corn received.
  const asRice = await admin.patch(`/api/machinery/services/${cornHarvest.data.service.id}`, { ...harvestInput, crop: 'rice', feeBags: '6' });
  assert.deepEqual([asRice.status, asRice.data.service.crop], [200, 'rice']);
  assert.equal(bags((await admin.get('/api/machinery/bag-sales')).data.stock.corn.onHand), bags(cornStart.onHand) - 6);
  assert.equal((await admin.request('DELETE', `/api/machinery/bag-sales/${cornSale.data.sale.id}`)).status, 200);
  assert.equal((await admin.request('DELETE', `/api/machinery/services/${cornHarvest.data.service.id}`)).status, 200);
  assert.equal((await admin.request('DELETE', `/api/machinery/rates/${cornRate.data.rate.id}`)).status, 200);
});

test('machinery: the PhilMech report form is saved per cropping', { skip }, async () => {
  const url = '/api/machinery/reports/philmech/form';
  assert.equal((await member.get(`${url}?croppingPeriod=1st&year=2026`)).status, 403);

  // sql/028 records the form ACIFAC submitted for the 1st cropping of 2026.
  const first = await admin.get(`${url}?croppingPeriod=1st&year=2026`);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.form.saved, true);
  assert.equal(first.data.form.contactNumber, '09557733522');
  assert.deepEqual([first.data.form.fromMonth, first.data.form.toMonth, first.data.form.submissionDate], [1, 7, '2026-09-25']);
  assert.deepEqual([first.data.form.palayPriceFresh, first.data.form.palayPriceDry], ['14.00', '24.00']);
  assert.deepEqual([first.data.form.landPreparation, first.data.form.harvestingThreshing], [true, true]);

  // A cropping without a form starts from the last form's header and signatories, nothing else.
  const second = await admin.get(`${url}?croppingPeriod=2nd&year=2026`);
  assert.equal(second.data.form.saved, false);
  assert.equal(second.data.form.fcaName, first.data.form.fcaName);
  assert.equal(second.data.form.preparedByPosition, 'SECRETARY');
  assert.deepEqual([second.data.form.palayPriceFresh, second.data.form.submissionDate, second.data.form.problems], [null, null, []]);

  const form = {
    croppingPeriod: '2nd', year: 2026, fromMonth: 8, toMonth: 12, submissionDate: '2027-01-15', fcaName: 'ACIFAC', landPreparation: true, harvestingThreshing: false,
    palayPriceFresh: '15.5', palayPriceDry: '', problems: ['unpaid_collectibles', 'frequent_breakdown', 'unpaid_collectibles'], technicalOthers: 'Blades wear out',
    suggestedSolutions: 'Collect before the next cropping', preparedBy: 'Juan', preparedByPosition: 'Secretary', approvedBy: 'Pedro', approvedByPosition: 'Chairman/President',
  };
  assert.equal((await admin.put(url, { ...form, problems: ['made_up'] })).status, 400);
  assert.equal((await admin.put(url, { ...form, fromMonth: 9, toMonth: 8 })).status, 400);
  assert.equal((await admin.put(url, { ...form, toMonth: null })).status, 400);
  assert.equal((await admin.put(url, { ...form, palayPriceFresh: '-1' })).status, 400);
  const saved = await admin.put(url, form);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.form.saved, true);
  assert.deepEqual(saved.data.form.problems, ['frequent_breakdown', 'unpaid_collectibles'], 'each box once, in the order of the paper form');
  assert.deepEqual([saved.data.form.palayPriceFresh, saved.data.form.palayPriceDry], ['15.50', null]);
  assert.equal(saved.data.form.submissionDate, '2027-01-15', 'the date of submission may be ahead');

  assert.equal((await admin.put(url, { ...form, problems: [], technicalOthers: '' })).status, 200);
  const reloaded = (await admin.get(`${url}?croppingPeriod=2nd&year=2026`)).data.form;
  assert.deepEqual([reloaded.saved, reloaded.problems, reloaded.technicalOthers, reloaded.landPreparation], [true, [], '', true]);
  assert.equal((await admin.get(`${url}?croppingPeriod=1st&year=2026`)).data.form.fcaName, first.data.form.fcaName, 'other croppings are untouched');
  const audits = await pool.query(`SELECT COUNT(*)::int AS count FROM audit_logs WHERE action = 'MACHINERY_REPORT_FORM_SAVED'`);
  assert.equal(audits.rows[0].count, 2);
});

test('machinery: the booking calendar shows which machine is free each day; a booking is recorded as a service', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();
  const plus = (days) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

  // The office books RT-02 for a non-member; a member asks for HK-02 (still pending).
  const office = await admin.post('/api/machinery/requests', { machineryId: 'RT-02', clientCategory: 'non_member', clientName: 'Mario Reyes', startDate: plus(70), endDate: plus(72), purpose: 'Land preparation' });
  assert.equal(office.status, 201, JSON.stringify(office.data));
  assert.equal((await admin.patch(`/api/machinery/requests/${office.data.request.id}`, { status: 'approved' })).status, 200);
  const asked = await member.post('/api/machinery/requests', { machineryId: 'HK-02', startDate: plus(71), endDate: plus(71), purpose: 'Harvesting' });
  assert.equal(asked.status, 201, JSON.stringify(asked.data));
  assert.equal((await member.post('/api/machinery/requests', { machineryId: 'RT-02', startDate: plus(72), endDate: plus(74), purpose: 'x' })).status, 409, 'booked days are taken');

  const url = `/api/machinery/availability?from=${plus(69)}&to=${plus(73)}`;
  const seen = (await member.get(url)).data;
  assert.deepEqual(seen.machinery.filter((row) => /^(RT|HK)-/.test(row.id)).map((row) => row.id), ['HK-01', 'HK-02', 'RT-01', 'RT-02']);
  const mine = seen.bookings.filter((row) => ['RT-02', 'HK-02'].includes(row.machineryId));
  assert.deepEqual(mine.map((row) => [row.status, row.machineryId, row.startDate, row.endDate]), [['booked', 'RT-02', plus(70), plus(72)], ['pending', 'HK-02', plus(71), plus(71)]]);
  assert.ok(seen.bookings.every((row) => !('renter' in row) && !('purpose' in row)), 'members do not see who booked');
  const forOffice = (await admin.get(url)).data.bookings.find((row) => row.machineryId === 'RT-02');
  assert.deepEqual([forOffice.renter, forOffice.purpose, forOffice.requestId], ['Mario Reyes', 'Land preparation', office.data.request.id]);
  // Days outside the range are left out.
  assert.ok(!(await member.get(`/api/machinery/availability?from=${plus(80)}&to=${plus(85)}`)).data.bookings.some((row) => row.machineryId === 'RT-02' && row.startDate === plus(70)));
  for (const bad of [`from=${plus(5)}&to=${plus(4)}`, `from=${plus(1)}&to=${plus(100)}`, 'from=soon&to=later', '']) {
    assert.equal((await member.get(`/api/machinery/availability?${bad}`)).status, 400, bad);
  }

  // The work done on a booking is recorded as a service of that machine, at its rate.
  const service = await admin.post('/api/machinery/services', {
    machineryId: 'RT-02', croppingPeriod: '1st', year: 2026, serviceType: 'Rotavator', serviceDate: '2026-06-10', clientCategory: 'non_member', clientName: 'Mario Reyes', areaHa: '1',
    rentalRequestId: office.data.request.id,
  });
  assert.equal(service.status, 201, JSON.stringify(service.data));
  assert.equal(service.data.service.feeAmount, '4000.00', 'the non-member rotavator rate per hectare');
  const wrong = await admin.post('/api/machinery/services', { machineryId: 'HK-01', croppingPeriod: '1st', year: 2026, serviceType: 'Harvesting', serviceDate: '2026-05-05', clientCategory: 'non_member', clientName: 'Mario Reyes', totalBags: '100', feeBags: '10', rentalRequestId: office.data.request.id });
  assert.equal(wrong.status, 400, 'a booking belongs to its own machine');
  assert.equal((await admin.request('DELETE', `/api/machinery/services/${service.data.service.id}`)).status, 200);
  assert.equal((await admin.patch(`/api/machinery/requests/${asked.data.request.id}`, { status: 'declined', reason: 'test cleanup' })).status, 200);

  // The office is told on the day an approved booking starts, once per admin, member or non-member.
  const { refreshRentalStatuses } = await import('../src/controllers/machineryController.js');
  const dueToday = await admin.post('/api/machinery/requests', { machineryId: 'RT-01', clientCategory: 'non_member', clientName: 'Lito Manalo', startDate: today, endDate: plus(1), purpose: 'Land preparation' });
  assert.equal(dueToday.status, 201, JSON.stringify(dueToday.data));
  assert.equal((await admin.patch(`/api/machinery/requests/${dueToday.data.request.id}`, { status: 'approved' })).status, 200);
  await refreshRentalStatuses();
  await refreshRentalStatuses();
  const operations = (await admin.get('/api/machinery?limit=200')).data.operations;
  const todayOp = operations.find((row) => row.rentalRequestId === dueToday.data.request.id);
  const laterOp = operations.find((row) => row.rentalRequestId === office.data.request.id);
  const admins = (await pool.query(`SELECT COUNT(*)::int AS count FROM users WHERE role = 'ADMIN' AND account_status = 'ACTIVE'`)).rows[0].count;
  const told = (await pool.query(`SELECT title, message FROM notifications WHERE type = 'booking_due' AND dedupe_key = $1`, [`booking-due-${todayOp.id}`])).rows;
  assert.equal(told.length, admins, 'each admin once, however often the statuses are refreshed');
  assert.match(told[0].message, /^Rotavator w\/ Tractor 1: Lito Manalo \(non-member\), .* to .*\. Purpose: Land preparation\.$/);
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS count FROM notifications WHERE dedupe_key = $1`, [`booking-due-${laterOp.id}`])).rows[0].count, 0, 'not before its day');
  assert.equal((await admin.request('PATCH', `/api/machinery/operations/${todayOp.id}`, { body: { status: 'completed' } })).status, 200);
});

test('machinery: the office enters who operated the machine on each booking and each service', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();
  const plus = (days) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const book = async (machineryId, clientName, from) => {
    const created = await admin.post('/api/machinery/requests', { machineryId, clientCategory: 'non_member', clientName, startDate: plus(from), endDate: plus(from + 1), purpose: 'Land preparation' });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal((await admin.patch(`/api/machinery/requests/${created.data.request.id}`, { status: 'approved' })).status, 200);
    return { requestId: created.data.request.id, operation: (await admin.get('/api/machinery?limit=200')).data.operations.find((row) => row.rentalRequestId === created.data.request.id) };
  };

  // A booking: no operator until the office enters one, at any time.
  const nena = await book('RT-02', 'Nena Cruz', 140);
  assert.equal(nena.operation.operatorName, null);
  const set = await admin.patch(`/api/machinery/operations/${nena.operation.id}/operator`, { operatorName: '  Pedro Santos  ' });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.operation.operatorName, 'Pedro Santos', 'kept without the spaces around it');
  assert.equal((await admin.get('/api/machinery?limit=200')).data.operations.find((row) => row.id === nena.operation.id).operatorName, 'Pedro Santos');
  assert.equal((await member.patch(`/api/machinery/operations/${nena.operation.id}/operator`, { operatorName: 'Juan' })).status, 403, 'the office only');
  assert.equal((await admin.patch(`/api/machinery/operations/${nena.operation.id}/operator`, { operatorName: 42 })).status, 400);
  assert.equal((await admin.patch('/api/machinery/operations/999999/operator', { operatorName: 'Juan' })).status, 404);
  const [audited] = (await pool.query(`SELECT description, old_values, new_values FROM audit_logs WHERE action = 'OPERATION_OPERATOR_SET' AND entity_id = $1 ORDER BY id`, [String(nena.operation.id)])).rows;
  assert.equal(audited.description, 'Set Pedro Santos as operator of the Rotavator w/ Tractor 2 booking of Nena Cruz');
  assert.deepEqual([audited.old_values.operator_name, audited.new_values.operator_name], [null, 'Pedro Santos']);

  // A service: entered with the work, changed or removed when it is edited.
  const body = { machineryId: 'RT-02', croppingPeriod: '1st', year: 2026, serviceType: 'Rotavator', serviceDate: '2026-06-10', clientCategory: 'non_member', clientName: 'Nena Cruz', areaHa: '1', rentalRequestId: nena.requestId };
  const service = await admin.post('/api/machinery/services', { ...body, operatorName: 'pedro santos' });
  assert.equal(service.status, 201, JSON.stringify(service.data));
  assert.equal(service.data.service.operatorName, 'pedro santos');
  assert.equal((await admin.get('/api/machinery/services?machineryId=RT-02&limit=200')).data.services.find((row) => row.id === service.data.service.id).operatorName, 'pedro santos');

  // Suggestions: who ran this machine first, then the others; the same name in other capitals once, as last used.
  const ana = await book('RT-01', 'Ana Lim', 150);
  assert.equal((await admin.patch(`/api/machinery/operations/${ana.operation.id}/operator`, { operatorName: 'Ana Reyes' })).status, 200);
  const names = async (machineryId) => (await admin.get(`/api/machinery/operators${machineryId ? `?machineryId=${machineryId}` : ''}`)).data.operators
    .filter((row) => /^(pedro santos|ana reyes)$/i.test(row.name)).map((row) => [row.name, row.onMachine]);
  assert.deepEqual(await names('RT-02'), [['Pedro Santos', true], ['Ana Reyes', false]], 'the booking (later) gives the spelling');
  assert.deepEqual(await names('RT-01'), [['Ana Reyes', true], ['Pedro Santos', false]]);
  assert.deepEqual(await names(), [['Ana Reyes', false], ['Pedro Santos', false]], 'no machine: the most recent first');
  assert.equal((await member.get('/api/machinery/operators')).status, 403);

  const edited = await admin.patch(`/api/machinery/services/${service.data.service.id}`, { ...body, operatorName: '   ' });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.service.operatorName, null, 'a blank name removes it');
  const cleared = await admin.patch(`/api/machinery/operations/${nena.operation.id}/operator`, { operatorName: '' });
  assert.equal(cleared.data.operation.operatorName, null);
  assert.equal((await pool.query(`SELECT description FROM audit_logs WHERE action = 'OPERATION_OPERATOR_SET' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(nena.operation.id)])).rows[0].description,
    'Removed the operator of the Rotavator w/ Tractor 2 booking of Nena Cruz');
  assert.equal((await admin.request('DELETE', `/api/machinery/services/${service.data.service.id}`)).status, 200);
});

test('machinery analytics: utilization, revenue and cost, alerts, downtime, ROI and recommendations', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();
  const plus = (days) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

  // A machine owned for 101 days, with an overdue maintenance date and a purchase cost.
  assert.equal((await admin.post('/api/machinery', { name: 'Analytics Tractor', type: 'Tractor', dailyFee: '1000', acquisitionDate: plus(-100), purchaseCost: '-5' })).status, 400);
  const created = await admin.post('/api/machinery', { name: 'Analytics Tractor', type: 'Tractor', dailyFee: '1000', acquisitionDate: plus(-100), nextMaintenance: plus(-3), purchaseCost: '200000' });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.machinery.id;
  assert.equal(Number(created.data.machinery.purchaseCost), 200000);

  // A 3-day rental 10 days ago, fuel and repairs, and 2 days in maintenance.
  await pool.query(`INSERT INTO machinery_operations (machinery_id, machinery_name, member_id, member_name, purpose, start_date, end_date, duration, rental_fee, status)
                    VALUES ($1, 'Analytics Tractor', $2, 'Juan Dela Cruz', 'Plowing', $3, $4, 3, 3000, 'completed')`, [id, state.memberId, plus(-10), plus(-7)]);
  for (const [category, amount] of [['fuel', '500'], ['repair_maintenance', '2000']]) {
    const expense = await admin.post('/api/machinery/expenses', { machineryId: id, expenseDate: plus(-5), croppingPeriod: '2nd', year: Number(today.slice(0, 4)), category, amount });
    assert.equal(expense.status, 201, JSON.stringify(expense.data));
  }
  assert.equal((await admin.patch(`/api/machinery/${id}`, { status: 'maintenance' })).status, 200);
  assert.equal((await admin.patch(`/api/machinery/${id}`, { status: 'available' })).status, 200);
  await pool.query(`UPDATE audit_logs SET created_at = NOW() - CASE WHEN new_values ->> 'status' = 'maintenance' THEN INTERVAL '3 days' ELSE INTERVAL '1 day' END
                    WHERE entity_type = 'machinery' AND entity_id = $1 AND action = 'MACHINERY_UPDATED'`, [id]);

  assert.equal((await member.get(`/api/admin/analytics/machinery?from=${plus(-30)}&to=${today}`)).status, 403);
  assert.equal((await admin.get('/api/admin/analytics/machinery?from=2026-02-30&to=2026-03-01')).status, 400);
  const response = await admin.get(`/api/admin/analytics/machinery?from=${plus(-30)}&to=${today}`);
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const data = response.data;
  const machine = data.machines.find((row) => row.id === id);
  assert.deepEqual([machine.usedDays, machine.ownedDays, machine.utilization, machine.bookings], [3, 31, 9.7, 1]);
  assert.deepEqual([machine.revenue, machine.cost, machine.net], [3000, 2500, 500]);
  assert.deepEqual(machine.costByCategory, { fuel: 500, labor: 0, repair_maintenance: 2000, other: 0 });
  assert.deepEqual([machine.downtimeDays, machine.downtimeEvents, machine.downSince], [2, 1, null]);
  assert.deepEqual(machine.alerts.map((alert) => alert.kind).sort(), ['overdue', 'repair_cost']);
  assert.equal(data.alerts[0].severity, 'high', 'the most urgent alerts come first');
  assert.ok(data.fleet.revenue >= 3000 && data.fleet.utilization !== null);
  assert.ok(data.bookings.upcoming.some((row) => row.kind === 'booking'), 'the booking approved in the machinery test is coming up');

  assert.equal(machine.roi.status, 'ok');
  assert.deepEqual([machine.roi.lifetimeRevenue, machine.roi.lifetimeCost, machine.roi.lifetimeNet], [3000, 2500, 500]);
  assert.ok(machine.roi.earnedBack > 0 && machine.roi.paybackYears > 100);
  assert.equal(data.forecast.history.length, 13);
  assert.equal(data.forecast.forecast.length, 6);
  // Used 3 of 101 days in the last 12 months while earning more than it cost: find it more work
  // (one recommendation for all such machines). Repairs are 2/3 of its revenue.
  // Alone or with other little-used machines (one recommendation either way).
  assert.ok(data.ruleRecommendations.some((item) => item.type === 'promote' && /Analytics Tractor \(3%\)|Find more work for Analytics Tractor[\s\S]*Only 3%/.test(`${item.title} ${item.reason}`)), JSON.stringify(data.ruleRecommendations));
  assert.ok(data.ruleRecommendations.some((item) => item.machineId === id && item.type === 'maintenance' && /66\.7%/.test(item.reason)));

  // A period still to come has nothing to measure yet.
  const ahead = (await admin.get(`/api/admin/analytics/machinery?from=${plus(10)}&to=${plus(20)}`)).data;
  assert.ok(ahead.machines.every((row) => row.utilization === null && row.downtimeDays === 0));

  // The purchase cost is cleared with a blank; 0 is a machine received as a grant.
  assert.equal((await admin.patch(`/api/machinery/${id}`, { purchaseCost: '' })).data.machinery.purchaseCost, null);
  assert.equal(Number((await admin.patch(`/api/machinery/${id}`, { purchaseCost: '0' })).data.machinery.purchaseCost), 0);
  assert.equal((await admin.get(`/api/admin/analytics/machinery?from=${plus(-30)}&to=${today}`)).data.machines.find((row) => row.id === id).roi.status, 'grant');

  // AI recommendations: only known types, priorities and machines are kept.
  stubRecommendations = { summary: 'A small fleet.', recommendations: [
    { type: 'rates', priority: 'high', machineId: id, title: 'Raise the rate', reason: 'Used 9.7% of days.', impact: 'More revenue' },
    { type: 'made_up', priority: 'urgent', machineId: 'M-999', title: 'Something else', reason: 'Because.' },
    { type: 'buy', priority: 'low', title: '' },
  ] };
  const url = '/api/admin/analytics/machinery/recommendations';
  assert.equal((await member.post(url, { from: plus(-30), to: today })).status, 403);
  const advice = await admin.post(url, { from: plus(-30), to: today });
  assert.equal(advice.status, 200, JSON.stringify(advice.data));
  assert.equal(advice.data.source, 'ai');
  assert.equal(advice.data.summary, 'A small fleet.');
  assert.deepEqual(advice.data.recommendations.map(({ type, priority, machineId, machine: name }) => [type, priority, machineId, name]),
    [['rates', 'high', id, 'Analytics Tractor'], ['other', 'medium', null, null]]);
  const facts = JSON.parse(recommendationRequests.at(-1).replace(/^[^{]*/, '').replace(/ Return JSON only\.$/, ''));
  assert.equal(facts.machines.find((row) => row.id === id).last12Months.revenue, 3000);
  assert.ok(!JSON.stringify(facts).includes('Juan Dela Cruz'), 'no member names are sent to the AI');

  // When the AI is down, the rule-based recommendations are shown instead.
  stubMode = 'fail';
  try {
    const rules = (await admin.post(url, { from: plus(-30), to: today })).data;
    assert.equal(rules.source, 'rules');
    assert.match(rules.notice, /AI could not answer/);
    assert.ok(rules.recommendations.some((item) => item.machineId === id));
  } finally {
    stubMode = 'ok';
  }
});

test('kadiwa: sales decrement stock, reject overselling and race safely', { skip }, async () => {
  // A product saved before cost prices were required cannot be sold until it has one.
  assert.equal((await admin.get('/api/kadiwa')).data.summary.missingCostItems, 4);
  const noCost = await admin.post('/api/kadiwa/sales', { encoderName: 'Tester', items: [{ inventoryId: 'INV-001', quantity: '1' }] });
  assert.equal(noCost.status, 400);
  assert.match(noCost.data.message, /Set the cost price of Rice before selling it/);
  await pool.query(`UPDATE kadiwa_inventory SET cost_price = ROUND(price * 0.8, 2) WHERE cost_price IS NULL`);

  const before = await admin.get('/api/kadiwa');
  const rice = before.data.inventory.find((item) => item.id === 'INV-001');
  const startStock = Number(rice.stock);
  const sale = await admin.post('/api/kadiwa/sales', { encoderName: 'Tester', items: [{ inventoryId: 'INV-001', quantity: '5' }], totalExpenses: '10' });
  assert.equal(sale.status, 201, JSON.stringify(sale.data));
  assert.equal(Number(sale.data.sale.groceries), 5 * Number(rice.price));
  // Net income = sold - expenses - cost of the items sold; each item keeps the cost it was sold at.
  assert.equal(Number(sale.data.sale.costOfGoods), 5 * Number(rice.costPrice));
  assert.equal(Number(sale.data.sale.netSales), 5 * Number(rice.price) - 10 - 5 * Number(rice.costPrice));
  assert.deepEqual([Number(sale.data.sale.items[0].unitCost), Number(sale.data.sale.items[0].lineCost)], [Number(rice.costPrice), 5 * Number(rice.costPrice)]);
  const today = (await admin.get('/api/kadiwa')).data.summary;
  assert.deepEqual([today.todaySales, Number(today.todayRevenue), Number(today.todayCost), Number(today.todayExpenses), Number(today.todayNetIncome), today.missingCostItems],
    [1, 5 * Number(rice.price), 5 * Number(rice.costPrice), 10, Number(sale.data.sale.netSales), 0], 'today\'s revenue, cost, expenses and net income');
  const audit = await pool.query(`SELECT new_values FROM audit_logs WHERE action = 'KADIWA_SALE_CREATED' AND entity_id = $1`, [sale.data.sale.id]);
  const logged = typeof audit.rows[0].new_values === 'string' ? JSON.parse(audit.rows[0].new_values) : audit.rows[0].new_values;
  assert.deepEqual([logged.cost_of_goods, logged.net_sales, logged.items[0].unit_cost], [sale.data.sale.costOfGoods, sale.data.sale.netSales, rice.costPrice], 'the audit log keeps the cost and the net income');
  const afterSale = await admin.get('/api/kadiwa');
  assert.equal(Number(afterSale.data.inventory.find((item) => item.id === 'INV-001').stock), startStock - 5);

  const oversell = await admin.post('/api/kadiwa/sales', { encoderName: 'Tester', items: [{ inventoryId: 'INV-001', quantity: String(startStock) }] });
  assert.equal(oversell.status, 409);

  const remaining = startStock - 5;
  const half = String(Math.floor(remaining / 2) + 1);
  const results = await Promise.all([1, 2].map(() => admin.post('/api/kadiwa/sales', { encoderName: 'Race', items: [{ inventoryId: 'INV-001', quantity: half }] })));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  const final = await admin.get('/api/kadiwa');
  const finalStock = Number(final.data.inventory.find((item) => item.id === 'INV-001').stock);
  assert.equal(finalStock, remaining - Number(half));
  assert.ok(finalStock >= 0);
});

test('kadiwa: inventory is added as a sheet of products with size, quantity, price and cost', { skip }, async () => {
  const before = await admin.get('/api/kadiwa');
  const count = before.data.inventory.length;
  const tuna = { name: 'Century Tuna', sizeValue: '150', sizeUnit: 'g', unit: 'pc', stock: '13', price: '38', costPrice: '35', reorderLevel: '5' };
  const toyo = { name: 'Silver Swan Toyo', sizeValue: 200, sizeUnit: 'ml', unit: 'bottle', stock: 5, price: 14, costPrice: 11, reorderLevel: 2 };

  // A bad row, or the same product twice, saves nothing and names the row.
  const badUnit = await admin.post('/api/kadiwa/inventory', { items: [tuna, { ...toyo, sizeUnit: 'oz' }] });
  assert.equal(badUnit.status, 400);
  assert.match(badUnit.data.message, /^Row 2: Choose the size unit/);
  const twice = await admin.post('/api/kadiwa/inventory', { items: [tuna, { ...tuna, name: 'century tuna', sizeValue: '150.0' }] });
  assert.equal(twice.status, 400);
  assert.match(twice.data.message, /^Row 2: .*already on row 1/);
  assert.equal((await admin.get('/api/kadiwa')).data.inventory.length, count);

  const noCost = await admin.post('/api/kadiwa/inventory', { items: [tuna, toyo, { ...tuna, sizeValue: '180', costPrice: '' }] });
  assert.equal(noCost.status, 400);
  assert.match(noCost.data.message, /^Row 3: Enter the cost price/, 'the cost price is required');
  const sheet = await admin.post('/api/kadiwa/inventory', { items: [tuna, toyo, { ...tuna, sizeValue: '180', costPrice: '36' }] });
  assert.equal(sheet.status, 201, JSON.stringify(sheet.data));
  assert.equal(sheet.data.items.length, 3);
  const saved = Object.fromEntries(sheet.data.items.map((item) => [`${item.name} ${Number(item.sizeValue)}${item.sizeUnit}`, item]));
  const tunaRow = saved['Century Tuna 150g'];
  assert.equal(saved['Silver Swan Toyo 200mL'].unit, 'bottle', 'the size unit is written mL');
  assert.deepEqual([Number(tunaRow.stock), Number(tunaRow.price), Number(tunaRow.costPrice), Number(tunaRow.reorderLevel)], [13, 38, 35, 5]);
  assert.equal(Number(saved['Century Tuna 180g'].costPrice), 36);
  const audit = await pool.query(`SELECT description FROM audit_logs WHERE action = 'INVENTORY_CREATED' ORDER BY id DESC LIMIT 1`);
  assert.equal(audit.rows[0].description, 'Added 3 inventory items to Main Store (Groceries)');

  // The same product again is refused; another size of it was not.
  const again = await admin.post('/api/kadiwa/inventory', tuna);
  assert.equal(again.status, 409);
  assert.match(again.data.message, /Century Tuna 150 g \(pc\) is already in the Main Store Groceries inventory/);

  // The stock is valued at cost, like the notebook total; at the selling price when no cost is set.
  const after = await admin.get('/api/kadiwa');
  const added = 13 * 35 + 5 * 11 + 13 * 36;
  assert.equal(Math.round(Number(after.data.summary.inventoryValue) * 100), Math.round((Number(before.data.summary.inventoryValue) + added) * 100));

  // A sale line carries the size with the name.
  const sale = await admin.post('/api/kadiwa/sales', { encoderName: 'Tester', items: [{ inventoryId: tunaRow.id, quantity: '2' }] });
  assert.equal(sale.status, 201, JSON.stringify(sale.data));
  assert.equal(sale.data.sale.items[0].name, 'Century Tuna 150 g');
  assert.equal(Number(sale.data.sale.groceries), 76);

  // Editing changes the details; a count replaces the quantity only while it is still what was opened.
  const url = `/api/kadiwa/inventory/${tunaRow.id}`;
  const edit = await admin.patch(url, { ...tuna, price: '40', costPrice: '36', stock: undefined });
  assert.equal(edit.status, 200, JSON.stringify(edit.data));
  assert.deepEqual([Number(edit.data.item.price), Number(edit.data.item.costPrice), Number(edit.data.item.stock)], [40, 36, 11]);
  const stale = await admin.patch(url, { ...tuna, price: '40', costPrice: '36', stock: '10', expectedStock: '13' });
  assert.equal(stale.status, 409);
  assert.match(stale.data.message, /is now 11 pc/);
  const counted = await admin.patch(url, { ...tuna, price: '40', costPrice: '36', stock: '10', expectedStock: '11' });
  assert.equal(counted.status, 200, JSON.stringify(counted.data));
  assert.equal(Number(counted.data.item.stock), 10);
  const actions = await pool.query(`SELECT action FROM audit_logs WHERE entity_id = $1 AND action IN ('INVENTORY_UPDATED', 'INVENTORY_COUNTED') ORDER BY id`, [tunaRow.id]);
  assert.deepEqual(actions.rows.map((row) => row.action), ['INVENTORY_UPDATED', 'INVENTORY_COUNTED']);

  // Renaming one size onto the other is refused.
  const clash = await admin.patch(`/api/kadiwa/inventory/${saved['Century Tuna 180g'].id}`, { ...tuna, sizeValue: '150' });
  assert.equal(clash.status, 409);
  assert.equal((await admin.patch('/api/kadiwa/inventory/INV-9999', tuna)).status, 404);
});

test('kadiwa: groceries and goods are two inventories; sales and the report count them as before', { skip }, async () => {
  const pork = { name: 'Zz Goods Pork', unit: 'kg', stock: '10', price: '400', costPrice: '320', reorderLevel: '2', category: 'Meat' };
  const soap = { name: 'Zz Groceries Soap', unit: 'pc', stock: '6', price: '25', costPrice: '20', reorderLevel: '1' };

  assert.equal((await admin.post('/api/kadiwa/inventory', { kind: 'snacks', items: [pork] })).status, 400, 'only groceries or goods');
  const goods = await admin.post('/api/kadiwa/inventory', { kind: 'goods', items: [pork] });
  assert.equal(goods.status, 201, JSON.stringify(goods.data));
  assert.equal(goods.data.item.kind, 'goods');
  const audit = await pool.query(`SELECT description FROM audit_logs WHERE action = 'INVENTORY_CREATED' ORDER BY id DESC LIMIT 1`);
  assert.equal(audit.rows[0].description, 'Added inventory item Zz Goods Pork to Main Store (Goods)');
  // Without a kind a product is a grocery, as every product added before.
  const grocery = await admin.post('/api/kadiwa/inventory', { items: [soap] });
  assert.equal(grocery.data.item.kind, 'groceries');
  const listed = (await admin.get('/api/kadiwa')).data.inventory;
  assert.equal(listed.find((item) => item.id === goods.data.item.id).kind, 'goods');
  assert.ok(listed.every((item) => ['groceries', 'goods'].includes(item.kind)));

  // A product is in one inventory only: adding it to the other names where it is.
  const twice = await admin.post('/api/kadiwa/inventory', { kind: 'groceries', items: [pork] });
  assert.equal(twice.status, 409);
  assert.match(twice.data.message, /Zz Goods Pork \(kg\) is already in the Main Store Goods inventory/);

  // Editing keeps the inventory unless another is chosen; then it moves.
  const url = `/api/kadiwa/inventory/${grocery.data.item.id}`;
  assert.equal((await admin.patch(url, { ...soap, price: '26' })).data.item.kind, 'groceries');
  assert.equal((await admin.patch(url, { ...soap, kind: 'nope' })).status, 400);
  const moved = await admin.patch(url, { ...soap, kind: 'goods' });
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  assert.equal(moved.data.item.kind, 'goods');
  const movedAudit = await pool.query(`SELECT old_values, new_values FROM audit_logs WHERE action = 'INVENTORY_UPDATED' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [grocery.data.item.id]);
  assert.deepEqual([movedAudit.rows[0].old_values.kind, movedAudit.rows[0].new_values.kind], ['groceries', 'goods']);

  // A goods product sells like any store item: stock down, its category's total, GROCERIES on the form and report.
  const sale = await admin.post('/api/kadiwa/sales', { items: [{ inventoryId: goods.data.item.id, quantity: '1.5' }] });
  assert.equal(sale.status, 201, JSON.stringify(sale.data));
  assert.deepEqual([Number(sale.data.sale.meat), Number(sale.data.sale.groceries), Number(sale.data.sale.costOfGoods)], [600, 0, 480]);
  assert.deepEqual(sale.data.sale.lines.map((line) => [line.name, Number(line.amount)]), [['GROCERIES', 600]]);
  const day = (await admin.get(`/api/kadiwa/sales?from=${sale.data.sale.saleDate}&to=${sale.data.sale.saleDate}`)).data;
  assert.ok(day.sales.some((row) => row.id === sale.data.sale.id));
  assert.ok(day.report.lines.some((line) => line.name === 'GROCERIES'));
  const after = (await admin.get('/api/kadiwa')).data.inventory.find((item) => item.id === goods.data.item.id);
  assert.equal(Number(after.stock), 8.5);
});

test('kadiwa: a product is deleted; one already sold stays for its past sales', { skip }, async () => {
  const created = await admin.post('/api/kadiwa/inventory', { items: [
    { name: 'Delete Me', unit: 'pc', stock: '5', price: '10', costPrice: '8', reorderLevel: '1' },
    { name: 'Sold Then Deleted', unit: 'pc', stock: '5', price: '20', costPrice: '15', reorderLevel: '1' },
  ] });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const [unsold, sold] = ['Delete Me', 'Sold Then Deleted'].map((name) => created.data.items.find((item) => item.name === name));
  const sale = await admin.post('/api/kadiwa/sales', { sellerName: 'Tester', items: [{ inventoryId: sold.id, quantity: '2' }] });
  assert.equal(sale.status, 201, JSON.stringify(sale.data));
  const valueBefore = Number((await admin.get('/api/kadiwa')).data.summary.inventoryValue);

  // Never sold: removed.
  const removed = await admin.request('DELETE', `/api/kadiwa/inventory/${unsold.id}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.deepEqual([removed.data.name, removed.data.keptForPastSales], ['Delete Me', false]);
  assert.equal((await pool.query('SELECT 1 FROM kadiwa_inventory WHERE id = $1', [unsold.id])).rowCount, 0);

  // Sold: kept for its past sale, gone from the inventory and its totals.
  const archived = await admin.request('DELETE', `/api/kadiwa/inventory/${sold.id}`);
  assert.equal(archived.status, 200, JSON.stringify(archived.data));
  assert.deepEqual([archived.data.keptForPastSales, archived.data.pastSales], [true, 1]);
  const after = (await admin.get('/api/kadiwa')).data;
  assert.ok(!after.inventory.some((item) => item.id === sold.id || item.id === unsold.id), 'gone from the inventory');
  assert.equal(Math.round(Number(after.summary.inventoryValue) * 100), Math.round((valueBefore - 5 * 8 - 3 * 15) * 100), 'left out of the inventory value');
  const day = sale.data.sale.saleDate;
  const history = await admin.get(`/api/kadiwa/sales?from=${day}&to=${day}`);
  const pastSale = history.data.sales.find((entry) => entry.id === sale.data.sale.id);
  assert.ok(pastSale.items.some((item) => item.inventoryId === sold.id && item.name === 'Sold Then Deleted'), 'the past sale still shows it');

  // Overall: every completed sale, from the first one to today, however long ago.
  const overall = (await admin.get(`${'/api/kadiwa/sales'}?overall=true`)).data;
  const counted = (await pool.query(`SELECT COUNT(*)::int AS count, COALESCE(SUM(net_sales), 0) AS net, TO_CHAR(MIN(sale_date), 'YYYY-MM-DD') AS first FROM kadiwa_sales WHERE status = 'completed' AND sale_date <= (NOW() AT TIME ZONE 'Asia/Manila')::date`)).rows[0];
  assert.deepEqual([overall.from, overall.sales.length, overall.report.totals.sales], [counted.first, counted.count, counted.count]);
  assert.equal(Math.round(Number(overall.report.totals.net) * 100), Math.round(Number(counted.net) * 100), 'the same net income as the Net Income card counts');
  assert.ok(overall.sales.some((entry) => entry.id === sale.data.sale.id));
  assert.equal((await admin.get('/api/kadiwa/sales?from=2020-01-01&to=2026-01-01')).status, 400, 'a chosen period is still at most a year');

  // A deleted product cannot be sold, restocked, edited or deleted again; the same product can be added as a new one.
  assert.equal((await admin.post('/api/kadiwa/sales', { sellerName: 'Tester', items: [{ inventoryId: sold.id, quantity: '1' }] })).status, 404);
  assert.equal((await admin.patch(`/api/kadiwa/inventory/${sold.id}/restock`, { quantity: '1' })).status, 404);
  assert.equal((await admin.patch(`/api/kadiwa/inventory/${sold.id}`, { name: 'Sold Then Deleted', unit: 'pc', price: '20', costPrice: '15' })).status, 404);
  assert.equal((await admin.request('DELETE', `/api/kadiwa/inventory/${sold.id}`)).status, 404);
  const again = await admin.post('/api/kadiwa/inventory', { name: 'Sold Then Deleted', unit: 'pc', stock: '1', price: '20', costPrice: '15' });
  assert.equal(again.status, 201, JSON.stringify(again.data));
  assert.notEqual(again.data.item.id, sold.id);
  const audits = await pool.query(`SELECT entity_id, new_values FROM audit_logs WHERE action = 'INVENTORY_DELETED' ORDER BY id`);
  assert.deepEqual(audits.rows.map((row) => [row.entity_id, row.new_values.kept_for_past_sales]), [[unsold.id, false], [sold.id, true]]);
});

test('kadiwa: a sale is the daily form of goods sold, reported per 15 days and per month', { skip }, async () => {
  const url = '/api/kadiwa/sales';
  const rice = (await admin.get('/api/kadiwa')).data.inventory.find((item) => item.id === 'INV-001');
  const day1 = {
    sellerName: 'Ana Seller', saleDate: '2026-09-01',
    goods: [
      { name: 'PORK', unit: 'KILO', price: '400', amount: '300' },
      { name: 'Egg', unit: 'tray', price: '260', quantity: '2' },
      { name: 'GROCERIES', amount: '745' },
      { name: 'KALABASA', unit: 'BALOT', price: '15', amount: '517' },
      { name: '  patola ', unit: 'kilo', price: '20', quantity: '5.75', category: 'Vegetables' },
    ],
    items: [{ inventoryId: 'INV-001', quantity: '1' }],
    expenses: [{ description: 'None', amount: '0' }],
  };

  // The seller, a date not ahead of today, and an amount (or quantity and price) on every line.
  // Without a seller name, the sale is recorded under the person who saves it (checked below, once valid).
  const recorder = (await pool.query(`SELECT COALESCE(NULLIF(BTRIM(full_name), ''), username) AS name FROM users WHERE username = 'testadmin'`)).rows[0].name;
  assert.match((await admin.post(url, { ...day1, saleDate: '2999-01-01' })).data.message, /cannot be in the future/);
  assert.match((await admin.post(url, { ...day1, goods: [...day1.goods, { name: 'pork', unit: 'Kilo', amount: '1' }] })).data.message, /PORK \(KILO\) is written twice/);
  const noAmount = await admin.post(url, { ...day1, goods: [{ name: 'SITAW', unit: 'BALOT', price: '15' }] });
  assert.equal(noAmount.status, 400);
  assert.match(noAmount.data.message, /^SITAW: enter the total amount, or the quantity and the price/);
  assert.match((await admin.post(url, { sellerName: 'Ana Seller', goods: [] })).data.message, /at least one product/);
  // The expenses are optional (none sent = none): a sale without them gets past them to the next check.
  const { expenses: _none, ...withoutExpenses } = day1;
  assert.match((await admin.post(url, { ...withoutExpenses, saleDate: '2999-01-01' })).data.message, /cannot be in the future/);
  assert.match((await admin.post(url, { ...day1, expenses: [], saleDate: '2999-01-01' })).data.message, /cannot be in the future/);
  // A typed expense needs what it was for and the amount.
  assert.match((await admin.post(url, { ...day1, expenses: [{ description: ' ', amount: '10' }] })).data.message, /^Expense 1: enter what it was for/);
  assert.match((await admin.post(url, { ...day1, expenses: [{ description: 'Ice', amount: '' }] })).data.message, /^Ice: enter the amount/);
  assert.match((await admin.post(url, { ...day1, expenses: [{ description: 'Ice', amount: '-5' }] })).data.message, /^Ice: enter the amount/);

  const first = await admin.post(url, day1);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const sale = first.data.sale;
  // The seller is the person who saves the sale: a typed name is not taken.
  assert.deepEqual([sale.saleDate, sale.seller], ['2026-09-01', recorder]);
  assert.match(sale.id, /^S-2026-/);
  // Groceries: egg 520 + groceries 745 + rice from the store 1 x price; vegetables: kalabasa 517 + patola 115; meat: pork 300.
  const riceCents = Math.round(Number(rice.price) * 100);
  assert.deepEqual([sale.groceries, sale.vegetables, sale.meat].map((value) => Math.round(Number(value) * 100)), [52000 + 74500 + riceCents, 51700 + 11500, 30000]);
  // Only the rice from the store has a cost price; the goods typed on the form have none.
  assert.equal(Math.round(Number(sale.costOfGoods) * 100), Math.round(Number(rice.costPrice) * 100));
  assert.equal(Math.round(Number(sale.netSales) * 100), 52000 + 74500 + riceCents + 51700 + 11500 + 30000 - Math.round(Number(rice.costPrice) * 100));
  const lines = Object.fromEntries(sale.lines.map((line) => [line.name, line]));
  assert.equal(lines.PORK.quantity, 0.75, 'quantity = amount / price when only the amount is written');
  assert.equal(lines.EGG.unit, 'TRAY');
  assert.equal(Number(lines.EGG.amount), 520, 'amount = quantity x price when the amount is left blank');
  assert.equal(Number(lines.GROCERIES.amount), 745 + Number(rice.price), 'store items are counted under GROCERIES');
  assert.equal(lines.KALABASA.quantity, 34.4667);
  assert.equal(Number(lines.PATOLA.amount), 115);
  assert.deepEqual(sale.lines.map((line) => line.name), ['PORK', 'EGG', 'GROCERIES', 'KALABASA', 'PATOLA'], 'in the order of the paper form');

  const second = await admin.post(url, { sellerName: 'Ben Seller', saleDate: '2026-09-10', totalExpenses: '999', expenses: [{ description: '  Transportation ', amount: '30' }, { description: 'Plastic bags', amount: '20.00' }], goods: [{ name: 'PORK', unit: 'KILO', price: '400', amount: '400' }, { name: 'EGG', unit: 'TRAY', price: '280', amount: '260' }] });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.equal(Number(second.data.sale.netSales), 610, 'the expenses are the sum of the lines, not totalExpenses');
  assert.equal(Number(second.data.sale.totalExpenses), 50);
  assert.deepEqual(second.data.sale.expenses.map((line) => [line.description, Number(line.amount)]), [['Transportation', 30], ['Plastic bags', 20]]);
  const expenseAudit = await pool.query(`SELECT new_values FROM audit_logs WHERE action = 'KADIWA_SALE_CREATED' AND entity_id = $1`, [second.data.sale.id]);
  const loggedExpenses = expenseAudit.rows[0].new_values.expenses;
  assert.deepEqual(loggedExpenses, [{ description: 'Transportation', amount: '30.00' }, { description: 'Plastic bags', amount: '20.00' }], 'the audit log keeps each expense');
  const third = await admin.post(url, { sellerName: ' ', saleDate: '2026-09-20', expenses: [{ description: 'None', amount: '0' }], goods: [{ name: 'SITAW', unit: 'BALOT', price: '15', amount: '565' }] });
  assert.equal(third.status, 201, JSON.stringify(third.data));
  assert.equal(third.data.sale.seller, recorder, 'recorded under the person who saved it');
  assert.equal(second.data.sale.seller, recorder, 'a typed seller name is ignored');

  // September 1 to 15: every good added up, like the 15-day summary.
  const half = await admin.get(`${url}?from=2026-09-01&to=2026-09-15`);
  assert.equal(half.status, 200, JSON.stringify(half.data));
  assert.deepEqual(half.data.sales.map((entry) => entry.saleDate), ['2026-09-10', '2026-09-01'], 'newest first');
  const report = Object.fromEntries(half.data.report.lines.map((line) => [line.name, line]));
  assert.deepEqual([report.PORK.quantity, Number(report.PORK.amount), Number(report.PORK.price)], [1.75, 700, 400]);
  assert.deepEqual([Number(report.EGG.price), Number(report.EGG.priceMax), Number(report.EGG.amount)], [260, 280, 780], 'a good sold at two prices shows both');
  assert.equal(report.SITAW, undefined, 'September 20 is in the second half');
  const totals = half.data.report.totals;
  assert.deepEqual([totals.sales, totals.days], [2, 2]);
  assert.equal(Math.round(Number(totals.gross) * 100), half.data.report.lines.reduce((sum, line) => sum + Math.round(Number(line.amount) * 100), 0), 'the lines add up to the gross sales');
  assert.equal(Math.round(Number(totals.costOfGoods) * 100), Math.round(Number(rice.costPrice) * 100), 'the cost of the store items sold');
  assert.equal(Math.round(Number(totals.net) * 100), Math.round(Number(totals.gross) * 100) - 5000 - Math.round(Number(totals.costOfGoods) * 100));

  const month = await admin.get(`${url}?from=2026-09-01&to=2026-09-30`);
  assert.equal(month.data.report.totals.sales, 3);
  assert.equal(Number(month.data.report.lines.find((line) => line.name === 'SITAW').quantity), 37.6667);
  assert.equal((await admin.get(`${url}?from=2026-09-15&to=2026-09-01`)).status, 400);

  // The form starts from the goods with the price each was last sold at; a new good is kept.
  const goods = (await admin.get('/api/kadiwa')).data.goods;
  assert.deepEqual(goods.slice(0, 3).map((good) => good.name), ['PORK', 'EGG', 'GROCERIES']);
  assert.equal(Number(goods.find((good) => good.name === 'EGG').price), 280);
  assert.ok(goods.some((good) => good.name === 'PATOLA'));
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS count FROM kadiwa_sale_goods WHERE sale_id = $1`, [sale.id])).rows[0].count, 5);

  // Analytics plots one month day by day, with 0 on the days without a sale; longer periods month by month.
  const daily = (await admin.get('/api/admin/analytics?from=2026-09-01&to=2026-09-30')).data.sales;
  assert.equal(daily.length, 30);
  assert.deepEqual([daily[0].period, daily[29].period], ['Sep 1', 'Sep 30']);
  assert.deepEqual([daily[9].gross, daily[9].expenses, daily[9].costOfGoods, daily[9].sales, daily[9].transactions], [660, 50, 0, 610, 1], 'September 10: net income = total sold - expenses - cost');
  assert.equal(Math.round(daily[0].costOfGoods * 100), Math.round(Number(rice.costPrice) * 100), 'September 1: the rice from the store has a cost');
  assert.equal(Math.round(daily[0].sales * 100), Math.round((daily[0].gross - daily[0].expenses - daily[0].costOfGoods) * 100));
  assert.deepEqual([daily[1].sales, daily[1].expenses, daily[1].transactions], [0, 0, 0], 'September 2 has no sale');
  assert.deepEqual(daily.filter((day) => day.transactions).map((day) => day.period), ['Sep 1', 'Sep 10', 'Sep 20']);
  const quarter = (await admin.get('/api/admin/analytics?from=2026-07-01&to=2026-09-30')).data.sales;
  assert.deepEqual(quarter.map((row) => [row.period, row.transactions]), [['Sep 2026', 3]]);
  // The current month stops at today.
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const [year, monthNumber, dayNumber] = todayDateOnly().split('-').map(Number);
  const monthPrefix = todayDateOnly().slice(0, 8);
  const current = (await admin.get(`/api/admin/analytics?from=${monthPrefix}01&to=${monthPrefix}${new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()}`)).data.sales;
  assert.equal(current.length, dayNumber);
});

test('kadiwa analytics: best sellers and items running out', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();
  const daysAgo = (n) => new Date(Date.parse(`${today}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);
  const product = (name, stock, extra = {}) => ({ name, unit: 'pc', stock: String(stock), price: '20', costPrice: '15', reorderLevel: '2', ...extra });
  const added = await admin.post('/api/kadiwa/inventory', { items: [product('Zz Fast Soap', 10), product('Zz Slow Vinegar', 20)] });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const id = (name) => added.data.items.find((item) => item.name === name).id;
  const sell = (saleDate, items, goods = []) => admin.post('/api/kadiwa/sales', { sellerName: 'Tester', saleDate, items, goods, expenses: [{ description: 'None', amount: '0' }] });
  assert.equal((await sell(daysAgo(8), [{ inventoryId: id('Zz Fast Soap'), quantity: '3' }])).status, 201);
  assert.equal((await sell(daysAgo(4), [{ inventoryId: id('Zz Fast Soap'), quantity: '3' }, { inventoryId: id('Zz Slow Vinegar'), quantity: '1' }], [{ name: 'Zz Lechon', unit: 'kilo', amount: '95000' }])).status, 201);

  // Ten days, today included: soap sold 6 (0.6 a day) and has 4 left, about 6 days.
  const url = `/api/admin/analytics/kadiwa-products?from=${daysAgo(9)}&to=${today}`;
  assert.equal((await member.get(url)).status, 403);
  const data = (await admin.get(url)).data;
  assert.equal(data.period.days, 10);
  assert.deepEqual([data.bestSellers[0].name, data.bestSellers[0].kind, data.bestSellers[0].amount], ['ZZ LECHON', 'goods', 95000], 'goods and store items ranked together by sales');
  const soap = data.runningOut.find((item) => item.name === 'Zz Fast Soap');
  assert.deepEqual([soap?.quantity, soap?.stock, soap?.perDay, soap?.daysLeft], [6, 4, 0.6, 6]);
  assert.ok(!data.runningOut.some((item) => item.name === 'Zz Slow Vinegar'), 'vinegar has 190 days left at its pace');
  assert.ok(data.summary.totalSales >= 95000 + 6 * 20 + 20);
  assert.equal(data.noSales, undefined, 'items not selling are not listed');
  // A period still to come has nothing to judge.
  const ahead = (await admin.get(`/api/admin/analytics/kadiwa-products?from=2999-01-01&to=2999-01-31`)).data;
  assert.deepEqual([ahead.period.days, ahead.bestSellers.length, ahead.runningOut.length], [0, 0, 0]);
  assert.equal((await admin.post('/api/admin/analytics/kadiwa-products/advice', { from: daysAgo(9), to: today })).status, 404, 'no suggestions endpoint');
});

test('kadiwa: member purchases on a sale earn Kadiwa points, listed per member', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const member = (await pool.query(`SELECT id, member_number, first_name, last_name FROM members WHERE id = $1`, [state.memberId])).rows[0];
  const second = (await pool.query(`SELECT id FROM members WHERE id = $1`, [state.secondMemberId])).rows[0];

  // Members are found by member ID or name.
  const byNumber = await admin.get(`/api/kadiwa/members?search=${encodeURIComponent(member.member_number)}`);
  assert.equal(byNumber.status, 200);
  assert.equal(byNumber.data.members[0].id, member.id);
  const byName = await admin.get(`/api/kadiwa/members?search=${encodeURIComponent(member.last_name)}`);
  assert.ok(byName.data.members.some((row) => row.id === member.id));
  assert.deepEqual((await admin.get('/api/kadiwa/members?search=a')).data.members, []);

  const sale = {
    saleDate: todayDateOnly(), goods: [{ name: 'TALONG', unit: 'KILO', price: '100', amount: '1000' }], items: [], expenses: [{ description: 'None', amount: '0' }],
  };
  const url = '/api/kadiwa/sales';
  // Together never more than the day's sales; each member once; amounts more than zero; only active members.
  assert.match((await admin.post(url, { ...sale, memberPurchases: [{ memberId: member.id, amount: '1200' }] })).data.message, /more than the day's total sales/);
  assert.match((await admin.post(url, { ...sale, memberPurchases: [{ memberId: member.id, amount: '100' }, { memberId: member.id, amount: '50' }] })).data.message, /already listed/);
  assert.equal((await admin.post(url, { ...sale, memberPurchases: [{ memberId: member.id, amount: '0' }] })).status, 400);
  assert.equal((await admin.post(url, { ...sale, memberPurchases: [{ memberId: 999999, amount: '10' }] })).status, 400);

  const saved = await admin.post(url, { ...sale, memberPurchases: [{ memberId: member.id, amount: '650' }, { memberId: second.id, amount: '125.50' }] });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.deepEqual(saved.data.sale.memberPurchases.map((line) => [line.memberId, Number(line.amount), Number(line.points)]), [[member.id, 650, 6.5], [second.id, 125.5, 1.26]]);
  // On the sale's record in the audit log too.
  const audit = (await admin.get('/api/admin/audit-logs?action=KADIWA_SALE_CREATED')).data.data[0];
  assert.equal(audit.new_values.member_purchases[0].member_number, member.member_number);
  // Listed with the sales.
  const listed = (await admin.get('/api/kadiwa')).data.sales.find((row) => row.id === saved.data.sale.id);
  assert.equal(listed.memberPurchases.length, 2);

  // The members who bought, with their points (1 per PHP 100), most first; administrators only.
  const today = todayDateOnly();
  assert.equal((await new Client().get('/api/kadiwa/member-points')).status, 401);
  assert.equal((await admin.get(`/api/kadiwa/member-points?from=${today}`)).status, 400, 'from and to together');
  const again = await admin.post(url, { ...sale, memberPurchases: [{ memberId: member.id, amount: '99.99' }] });
  assert.equal(again.status, 201, JSON.stringify(again.data));
  const points = (await admin.get(`/api/kadiwa/member-points?from=${today}&to=${today}`)).data;
  const mine = points.members.find((row) => row.memberId === member.id);
  assert.deepEqual([mine.purchases, Number(mine.amount), Number(mine.points), mine.lastPurchase, mine.memberNumber], [2, 749.99, 7.5, today, member.member_number]);
  assert.equal(Number(points.members.find((row) => row.memberId === second.id).points), 1.26);
  assert.ok(points.members.findIndex((row) => row.memberId === member.id) < points.members.findIndex((row) => row.memberId === second.id), 'most bought first');
  assert.equal(points.pesosPerPoint, 100);
  assert.equal(Number(points.totals.amount), points.members.reduce((sum, row) => Math.round((sum + Number(row.amount)) * 100) / 100, 0));
  // Every purchase so far, without a period; none in a period without sales; another branch has none.
  assert.ok((await admin.get('/api/kadiwa/member-points')).data.members.some((row) => row.memberId === member.id));
  assert.deepEqual((await admin.get('/api/kadiwa/member-points?from=2001-01-01&to=2001-01-31')).data.members, []);
  // One member's purchases, newest first.
  const detail = (await admin.get(`/api/kadiwa/member-points/${member.id}?from=${today}&to=${today}`)).data;
  assert.deepEqual(detail.purchases.map((row) => [row.saleId, Number(row.amount), Number(row.points)]), [[again.data.sale.id, 99.99, 1], [saved.data.sale.id, 650, 6.5]]);
  assert.deepEqual([detail.member.memberNumber, Number(detail.totals.points)], [member.member_number, 7.5]);
  assert.equal((await admin.get('/api/kadiwa/member-points/999999')).status, 404);
});

test('kadiwa: a wrong sale is edited or deleted, and a member\'s points are deleted', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();
  const url = '/api/kadiwa/sales';
  const added = await admin.post('/api/kadiwa/inventory', { items: [
    { name: 'Zz Fix Soap', unit: 'pc', stock: '10', price: '25', costPrice: '20', reorderLevel: '1' },
    { name: 'Zz Fix Pork', unit: 'kg', kind: 'goods', stock: '10', costPrice: '300', reorderLevel: '1', category: 'Meat' },
  ] });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const [soap, pork] = ['Zz Fix Soap', 'Zz Fix Pork'].map((name) => added.data.items.find((item) => item.name === name));
  const stock = async (id) => Number((await pool.query('SELECT stock FROM kadiwa_inventory WHERE id = $1', [id])).rows[0].stock);
  const netTotal = async () => Number((await admin.get('/api/kadiwa')).data.summary.totalNetSales);
  const netBefore = await netTotal();
  const sale = (await admin.post(url, {
    saleDate: today, items: [{ inventoryId: soap.id, quantity: '4' }, { inventoryId: pork.id, quantity: '2', price: '400' }],
    expenses: [{ description: 'Ice', amount: '50' }], memberPurchases: [{ memberId: state.memberId, amount: '300' }],
  })).data.sale;
  assert.deepEqual([await stock(soap.id), await stock(pork.id), Number(sale.netSales)], [6, 8, 170]);

  // The soap's prices change and it leaves the inventory; the sale keeps what it was sold at.
  assert.equal((await admin.patch(`/api/kadiwa/inventory/${soap.id}`, { name: 'Zz Fix Soap', unit: 'pc', price: '99', costPrice: '90' })).status, 200);
  assert.equal((await admin.request('DELETE', `/api/kadiwa/inventory/${soap.id}`)).status, 200);
  const edit = {
    saleDate: '2026-12-01', goods: [], items: [{ inventoryId: soap.id, quantity: '10' }, { inventoryId: pork.id, quantity: '1', price: '410' }],
    expenses: [], memberPurchases: [{ memberId: state.memberId, amount: '200' }],
  };
  assert.equal((await admin.patch(`${url}/${sale.id}`, { saleDate: today })).status, 400, 'the whole sale is sent');
  assert.equal((await admin.patch(`${url}/NOPE`, edit)).status, 404);
  assert.equal((await admin.patch(`${url}/${sale.id}`, { ...edit, items: [], expenses: [] , memberPurchases: [] })).status, 400, 'nothing left');
  // More than the stock with the sale's own put back: refused, and nothing changes.
  assert.equal((await admin.patch(`${url}/${sale.id}`, { ...edit, items: [{ inventoryId: soap.id, quantity: '11' }] })).status, 409);
  assert.match((await admin.patch(`${url}/${sale.id}`, { ...edit, memberPurchases: [{ memberId: state.memberId, amount: '5000' }] })).data.message, /more than the day's total sales/);
  assert.deepEqual([await stock(soap.id), await stock(pork.id)], [6, 8]);
  const saved = await admin.patch(`${url}/${sale.id}`, edit);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const after = saved.data.sale;
  assert.deepEqual([after.id, after.saleDate, after.seller, Number(after.groceries), Number(after.meat), Number(after.costOfGoods), Number(after.totalExpenses), Number(after.netSales)],
    [sale.id, '2026-12-01', sale.seller, 250, 410, 500, 0, 160]);
  assert.deepEqual([after.expenses.length, Number(after.memberPurchases[0].points)], [0, 2]);
  assert.deepEqual([await stock(soap.id), await stock(pork.id)], [0, 9]);
  assert.equal(Math.round((await netTotal() - netBefore) * 100), 16000);
  const log = (await pool.query(`SELECT old_values, new_values FROM audit_logs WHERE action = 'KADIWA_SALE_UPDATED' AND entity_id = $1`, [sale.id])).rows;
  assert.deepEqual([log.length, log[0].old_values.net_sales, log[0].new_values.capital_change], [1, '170.00', '-10.00']);

  // Amounts of a sale that no line accounts for stay when it is edited.
  const older = (await admin.post(url, { saleDate: today, vegetablesPrice: '100', goods: [{ name: 'PORK', unit: 'KILO', price: '400', quantity: '1' }], expenses: [] })).data.sale;
  const olderEdited = await admin.patch(`${url}/${older.id}`, { saleDate: today, goods: [{ name: 'PORK', unit: 'KILO', price: '400', quantity: '2' }], items: [], expenses: [], memberPurchases: [{ memberId: state.memberId, amount: '100' }, { memberId: state.secondMemberId, amount: '50' }] });
  assert.deepEqual([Number(olderEdited.data.sale.meat), Number(olderEdited.data.sale.vegetables)], [800, 100]);

  // A member's points: off one sale, then all of the period shown. The sales stay.
  const pointsUrl = `/api/kadiwa/member-points/${state.memberId}`;
  assert.equal((await member.request('DELETE', pointsUrl)).status, 403);
  const one = await admin.request('DELETE', `${pointsUrl}?sale=${older.id}`);
  assert.equal(one.status, 200, JSON.stringify(one.data));
  assert.deepEqual([one.data.purchases, one.data.points], [1, '1.00']);
  assert.deepEqual((await pool.query('SELECT member_id FROM kadiwa_sale_members WHERE sale_id = $1', [older.id])).rows.map((row) => row.member_id), [state.secondMemberId]);
  assert.equal((await admin.request('DELETE', `${pointsUrl}?sale=${older.id}`)).status, 404);
  assert.equal((await admin.request('DELETE', `${pointsUrl}?from=2026-12-01&to=2026-12-01`)).data.purchases, 1);
  assert.ok(!(await admin.get('/api/kadiwa/member-points?from=2026-12-01&to=2026-12-01')).data.members.some((row) => row.memberId === state.memberId));
  assert.equal((await pool.query('SELECT net_sales FROM kadiwa_sales WHERE id = $1', [sale.id])).rows[0].net_sales, '160.00');

  // Deleted: the stock is back, the lines and totals are gone, its scan returns to review.
  const scan = (await pool.query(`INSERT INTO document_scans (original_file_name, stored_file_path, mime_type, file_size, file_sha256, detected_document_type, review_status, posted_module, posted_record_id, posted_at)
    VALUES ('fix.jpg', '', 'image/jpeg', 1, REPEAT('f', 64), 'Kadiwa Daily Sales Form', 'posted', 'kadiwa', $1, NOW()) RETURNING id`, [sale.id])).rows[0].id;
  assert.equal((await member.request('DELETE', `${url}/${sale.id}`)).status, 403);
  const removed = await admin.request('DELETE', `${url}/${sale.id}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.deepEqual([removed.data.stockReturned, removed.data.scansToReview], [2, 1]);
  assert.deepEqual([await stock(soap.id), await stock(pork.id)], [10, 10]);
  assert.equal((await pool.query('SELECT 1 FROM kadiwa_sale_items WHERE sale_id = $1', [sale.id])).rowCount, 0);
  assert.deepEqual((await pool.query('SELECT review_status, posted_at FROM document_scans WHERE id = $1', [scan])).rows[0], { review_status: 'needs_review', posted_at: null });
  await pool.query('DELETE FROM document_scans WHERE id = $1', [scan]);
  assert.equal((await admin.request('DELETE', `${url}/${sale.id}`)).status, 404);
  assert.equal((await admin.request('DELETE', `${url}/${older.id}`)).status, 200);
  assert.equal(Math.round((await netTotal() - netBefore) * 100), 0, 'as if never saved');
  // A vendor's sale still waiting is reviewed, not edited or deleted here.
  await pool.query(`INSERT INTO kadiwa_sales (id, encoder_name, status) VALUES ('S-WAIT', 'Vendor', 'pending')`);
  assert.equal((await admin.request('DELETE', `${url}/S-WAIT`)).status, 409);
  assert.equal((await admin.patch(`${url}/S-WAIT`, edit)).status, 409);
  await pool.query(`DELETE FROM kadiwa_sales WHERE id = 'S-WAIT'`);
});

test('kadiwa vendors: an administrator makes the account; the vendor\'s sales count only once an administrator confirms them', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();
  const vendor = new Client();

  // The account: a name, a username and a password the administrator gives.
  const account = { fullName: 'Rosa Vendor', username: 'rosa.vendor', password: 'Vendor123!', confirmPassword: 'Vendor123!' };
  assert.equal((await admin.post('/api/admin/accounts/vendors', { ...account, confirmPassword: 'Other123!' })).status, 400);
  assert.equal((await admin.post('/api/admin/accounts/vendors', { ...account, fullName: '' })).status, 400);
  assert.equal((await admin.post('/api/admin/accounts/vendors', { ...account, password: 'short', confirmPassword: 'short' })).status, 400);
  assert.equal((await member.post('/api/admin/accounts/vendors', account)).status, 403);
  const created = await admin.post('/api/admin/accounts/vendors', account);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.user.role, 'VENDOR');
  assert.equal(created.data.user.password_hash, undefined);
  assert.equal((await admin.post('/api/admin/accounts/vendors', account)).status, 409, 'username taken');
  const vendorId = created.data.user.id;
  const listed = (await admin.get('/api/admin/accounts')).data.accounts.find((row) => row.user_id === vendorId);
  assert.equal(listed.role, 'VENDOR');
  assert.equal(listed.full_name, 'Rosa Vendor');

  // The vendor signs in on the same login with the username, and sees only the vendor pages.
  const login = await vendor.post('/api/auth/login', { usernameOrEmail: 'rosa.vendor', password: 'Vendor123!' });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  assert.equal(login.data.role, 'VENDOR');
  assert.equal(login.data.mustChangePassword, false);
  // A vendor stays signed in at the store until they log out: no inactivity timeout, a long session.
  const vendorSession = (await pool.query(`SELECT id, expires_at FROM sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY id DESC LIMIT 1`, [created.data.user.id])).rows[0];
  assert.ok(new Date(vendorSession.expires_at) - Date.now() > 300 * 24 * 3600 * 1000);
  await pool.query(`UPDATE sessions SET last_activity_at = NOW() - INTERVAL '3 hours' WHERE id = $1`, [vendorSession.id]);
  assert.equal((await vendor.get('/api/vendor/kadiwa')).status, 200, 'still signed in after hours without activity');
  for (const url of ['/api/kadiwa', '/api/admin/accounts', '/api/members', '/api/members/me']) assert.equal((await vendor.get(url)).status, 403, url);
  assert.equal((await vendor.post('/api/kadiwa/sales', { goods: [] })).status, 403);
  assert.equal((await admin.get('/api/vendor/kadiwa')).status, 403, 'the vendor pages are for vendors');
  const page = await vendor.get('/api/vendor/kadiwa');
  assert.equal(page.status, 200);
  assert.ok(page.data.goods.some((good) => good.name === 'TALONG'));
  assert.deepEqual(page.data.sales, []);
  // Every store item in the inventory, with its selling and cost price.
  const rice = page.data.inventory.find((item) => item.id === 'INV-001');
  assert.ok(rice && rice.costPrice !== null);
  assert.equal(page.data.inventory.length, (await admin.get('/api/kadiwa')).data.inventory.length);
  const stockOf = async () => Number((await pool.query(`SELECT stock FROM kadiwa_inventory WHERE id = 'INV-001'`)).rows[0].stock);
  const startStock = await stockOf();
  // The name stays the one the administrator gave.
  await vendor.patch('/api/auth/profile', { name: 'Someone Else' });
  assert.equal((await vendor.get('/api/auth/me')).data.user.full_name, 'Rosa Vendor');

  // A sale: the goods sold and the expenses, sent for review under the vendor's name.
  const sale = { saleDate: today, goods: [{ name: 'TALONG', unit: 'KILO', price: '80', amount: '400' }], expenses: [{ description: 'Ice', amount: '30' }] };
  // Expenses are not required on a vendor's sale: none typed means none.
  assert.match((await vendor.post('/api/vendor/kadiwa/sales', { ...sale, goods: [], expenses: [] })).data.message, /goods sold, a store item, or an expense/);
  // Expenses alone can be sent: the day's costs, with nothing sold.
  const expensesOnly = await vendor.post('/api/vendor/kadiwa/sales', { ...sale, goods: [] });
  assert.equal(expensesOnly.status, 201, JSON.stringify(expensesOnly.data));
  assert.deepEqual([Number(expensesOnly.data.sale.totalExpenses), Number(expensesOnly.data.sale.netSales)], [30, -30]);
  await admin.post(`/api/kadiwa/sales/${expensesOnly.data.sale.id}/review`, { decision: 'reject', notes: 'Test' });
  const before = (await admin.get('/api/kadiwa')).data.summary;
  assert.equal((await vendor.post('/api/vendor/kadiwa/sales', { ...sale, items: [{ inventoryId: 'INV-001', quantity: String(startStock + 1) }] })).status, 409, 'no overselling');
  // Store items: taken from the stock as the sale is sent, counted under GROCERIES; net income less their cost price.
  const sent = await vendor.post('/api/vendor/kadiwa/sales', { ...sale, sellerName: 'Not Me', items: [{ inventoryId: 'INV-001', quantity: '2' }], memberPurchases: [{ memberId: state.memberId, amount: '100' }] });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  assert.equal(sent.data.sale.status, 'pending');
  assert.equal(sent.data.sale.seller, 'Rosa Vendor');
  assert.equal(sent.data.sale.byVendor, true);
  assert.equal(sent.data.sale.items.length, 1);
  assert.equal(Number(sent.data.sale.groceries), 2 * Number(rice.price));
  assert.equal(Number(sent.data.sale.costOfGoods), 2 * Number(rice.costPrice));
  // The members who bought (optional): found with the same member search, and their points count once the sale is confirmed.
  const found = await vendor.get(`/api/kadiwa/members?search=${encodeURIComponent(sent.data.sale.memberPurchases[0].memberNumber)}`);
  assert.equal(found.status, 200);
  assert.equal(found.data.members[0].id, state.memberId);
  assert.equal((await member.get('/api/kadiwa/members?search=ju')).status, 403);
  assert.deepEqual(sent.data.sale.memberPurchases.map((line) => [line.memberId, Number(line.amount)]), [[state.memberId, 100]]);
  assert.equal(Math.round(Number(sent.data.sale.netSales) * 100), Math.round((400 + 2 * Number(rice.price) - 30 - 2 * Number(rice.costPrice)) * 100));
  assert.equal(await stockOf(), startStock - 2);
  const saleId = sent.data.sale.id;

  // Waiting for review: listed for the administrators, counted nowhere.
  const kadiwa = (await admin.get('/api/kadiwa')).data;
  assert.equal(kadiwa.pendingSales.find((row) => row.id === saleId).seller, 'Rosa Vendor');
  assert.ok(!kadiwa.sales.some((row) => row.id === saleId));
  assert.equal(Number(kadiwa.summary.todaySales), Number(before.todaySales));
  assert.equal(Number(kadiwa.summary.totalNetSales), Number(before.totalNetSales));
  assert.ok(!(await admin.get(`/api/kadiwa/sales?from=${today}&to=${today}`)).data.sales.some((row) => row.id === saleId));
  const submitted = (await admin.get(`/api/admin/audit-logs?action=KADIWA_SALE_SUBMITTED`)).data.data.find((row) => row.entity_id === saleId);
  assert.equal(submitted.user_role_snapshot, 'VENDOR');
  assert.equal(submitted.new_values.capital_change, undefined);
  const notified = await pool.query(`SELECT 1 FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.role = 'ADMIN' AND n.type = 'kadiwa_sale_submitted' AND n.entity_id = $1`, [saleId]);
  assert.ok(notified.rowCount > 0);

  // Rejected with the reason; it can be reviewed once only.
  assert.equal((await vendor.post(`/api/kadiwa/sales/${saleId}/review`, { decision: 'confirm' })).status, 403, 'a vendor cannot confirm');
  assert.match((await admin.post(`/api/kadiwa/sales/${saleId}/review`, { decision: 'reject' })).data.message, /reason/);
  const rejected = await admin.post(`/api/kadiwa/sales/${saleId}/review`, { decision: 'reject', notes: 'TALONG was 300, not 400.' });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.data));
  assert.equal(rejected.data.sale.status, 'rejected');
  assert.equal(rejected.data.sale.reviewNotes, 'TALONG was 300, not 400.');
  assert.equal(await stockOf(), startStock, 'a rejected sale puts its store items back');
  const rejectAudit = (await admin.get('/api/admin/audit-logs?action=KADIWA_SALE_REJECTED')).data.data[0];
  assert.equal(Number(rejectAudit.new_values.stock_returned[0].quantity), 2);
  assert.equal((await admin.post(`/api/kadiwa/sales/${saleId}/review`, { decision: 'confirm' })).status, 409);
  assert.equal((await admin.post('/api/kadiwa/sales/S-0000-99999/review', { decision: 'confirm' })).status, 404);
  assert.ok(!(await admin.get('/api/kadiwa')).data.pendingSales.some((row) => row.id === saleId));
  const mine = (await vendor.get('/api/vendor/kadiwa')).data.sales;
  assert.equal(mine.find((row) => row.id === saleId).status, 'rejected');

  // Sent again, corrected, and confirmed: now it counts, and the audit log names the administrator who confirmed it.
  const again = await vendor.post('/api/vendor/kadiwa/sales', { ...sale, goods: [{ name: 'TALONG', unit: 'KILO', price: '80', amount: '300' }] });
  assert.equal(again.status, 201);
  // A sale without expenses.
  const storeOnly = await vendor.post('/api/vendor/kadiwa/sales', { saleDate: today, goods: [{ name: 'TALONG', unit: 'KILO', price: '80', amount: '80' }], items: [{ inventoryId: 'INV-001', quantity: '1' }], expenses: [] });
  assert.equal(storeOnly.status, 201, JSON.stringify(storeOnly.data));
  assert.equal(Number(storeOnly.data.sale.totalExpenses), 0, 'no expenses typed');
  assert.equal(await stockOf(), startStock - 1);
  const confirmed = await admin.post(`/api/kadiwa/sales/${again.data.sale.id}/review`, { decision: 'confirm' });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.sale.status, 'completed');
  assert.ok(confirmed.data.sale.reviewedBy);
  const after = (await admin.get('/api/kadiwa')).data.summary;
  assert.equal(Number(after.todaySales), Number(before.todaySales) + 1);
  assert.equal(Math.round((Number(after.totalNetSales) - Number(before.totalNetSales)) * 100), 27000);
  assert.ok((await admin.get(`/api/kadiwa/sales?from=${today}&to=${today}`)).data.sales.some((row) => row.id === again.data.sale.id));
  const audit = (await admin.get('/api/admin/audit-logs?action=KADIWA_SALE_CONFIRMED')).data.data[0];
  assert.equal(audit.entity_id, again.data.sale.id);
  assert.equal(audit.user_role_snapshot, 'ADMIN');
  assert.equal(audit.new_values.vendor, 'Rosa Vendor');
  assert.equal(audit.new_values.capital_change, '+270.00');
  const reviewed = (await vendor.get('/api/notifications')).data;
  assert.ok(JSON.stringify(reviewed).includes('Sale confirmed'));
  assert.ok(JSON.stringify(reviewed).includes('TALONG was 300'));

  // The administrator renames the vendor and changes the password: the vendor is signed out and uses the new one.
  assert.equal((await admin.patch(`/api/admin/accounts/vendors/${vendorId}`, { fullName: 'Rosa M. Vendor' })).status, 200);
  const memberUser = (await pool.query(`SELECT id FROM users WHERE role = 'MEMBER' LIMIT 1`)).rows[0];
  assert.equal((await admin.patch(`/api/admin/accounts/vendors/${memberUser.id}`, { fullName: 'Not A Vendor' })).status, 400, 'members are not renamed here');
  assert.equal((await admin.post(`/api/admin/accounts/vendors/${vendorId}/password`, { password: 'Vendor456!', confirmPassword: 'Vendor999!' })).status, 400);
  const changed = await admin.post(`/api/admin/accounts/vendors/${vendorId}/password`, { password: 'Vendor456!', confirmPassword: 'Vendor456!' });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert.equal((await vendor.get('/api/vendor/kadiwa')).status, 401);
  assert.equal((await vendor.post('/api/auth/login', { usernameOrEmail: 'rosa.vendor', password: 'Vendor123!' })).status, 401);
  assert.equal((await vendor.post('/api/auth/login', { usernameOrEmail: 'rosa.vendor', password: 'Vendor456!' })).status, 200);
  const third = await vendor.post('/api/vendor/kadiwa/sales', sale);
  assert.equal(third.data.sale.seller, 'Rosa M. Vendor');
  const passwordAudit = (await admin.get('/api/admin/audit-logs?action=VENDOR_PASSWORD_CHANGED')).data.data[0];
  assert.equal(passwordAudit.entity_id, String(vendorId));
  assert.ok(!JSON.stringify(passwordAudit).includes('Vendor456!'));
  // Sent in parts at different times: one report for the day, confirmed or rejected together.
  const partOne = await vendor.post('/api/vendor/kadiwa/sales', sale);
  const partTwo = await vendor.post('/api/vendor/kadiwa/sales', { ...sale, goods: [] });
  const parts = (await admin.get('/api/kadiwa')).data.pendingSales.filter((row) => [partOne.data.sale.id, partTwo.data.sale.id].includes(row.id));
  assert.equal(parts.length, 2);
  assert.ok(parts.every((row) => row.createdBy === vendorId && row.saleDate === today));
  assert.equal((await admin.post('/api/kadiwa/sales/review', { ids: [partOne.data.sale.id, again.data.sale.id], decision: 'confirm' })).status, 409, 'all or none');
  assert.equal((await admin.get('/api/kadiwa')).data.pendingSales.filter((row) => parts.some((part) => part.id === row.id)).length, 2, 'nothing reviewed when one part cannot be');
  assert.equal((await admin.post('/api/kadiwa/sales/review', { ids: [], decision: 'confirm' })).status, 400);
  const both = await admin.post('/api/kadiwa/sales/review', { ids: [partOne.data.sale.id, partTwo.data.sale.id], decision: 'confirm' });
  assert.equal(both.status, 200, JSON.stringify(both.data));
  assert.deepEqual(both.data.sales.map((row) => row.status), ['completed', 'completed']);
  const partAudits = (await admin.get('/api/admin/audit-logs?action=KADIWA_SALE_CONFIRMED')).data.data.filter((row) => [partOne.data.sale.id, partTwo.data.sale.id].includes(row.entity_id));
  assert.equal(partAudits.length, 2, 'each part in the audit log');
  // Leave nothing pending for later tests.
  await admin.post(`/api/kadiwa/sales/${third.data.sale.id}/review`, { decision: 'reject', notes: 'Test' });
  await admin.post(`/api/kadiwa/sales/${storeOnly.data.sale.id}/review`, { decision: 'reject', notes: 'Test' });
  assert.equal(await stockOf(), startStock);
});

test('kadiwa branches: each branch has its own stock, sales and vendors; totals add up every branch', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();

  // The store there was is branch 1, Main Store; another branch is added by name.
  assert.equal((await admin.post('/api/kadiwa/branches', { name: '' })).status, 400);
  assert.equal((await member.post('/api/kadiwa/branches', { name: 'Nope' })).status, 403);
  const created = await admin.post('/api/kadiwa/branches', { name: 'Barahan Branch', address: 'Barahan, Sta. Cruz' });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const branchId = created.data.branch.id;
  assert.equal((await admin.post('/api/kadiwa/branches', { name: 'barahan branch' })).status, 409, 'names are unique');
  const listed = (await admin.get('/api/kadiwa/branches')).data.branches;
  assert.deepEqual(listed.map((branch) => branch.name).slice(0, 2), ['Main Store', 'Barahan Branch']);

  // Each branch keeps its own stock: the same product can be in both, but only once in each.
  const product = { name: 'Branch Rice', category: 'Groceries', unit: 'kg', stock: '20', price: '50', costPrice: '40', reorderLevel: '5' };
  const atBranch = await admin.post('/api/kadiwa/inventory', { branchId, items: [product] });
  assert.equal(atBranch.status, 201, JSON.stringify(atBranch.data));
  const branchItem = atBranch.data.item;
  assert.deepEqual([branchItem.branchId, branchItem.branchName], [branchId, 'Barahan Branch']);
  assert.equal((await admin.post('/api/kadiwa/inventory', { branchId, items: [product] })).status, 409);
  const atMain = await admin.post('/api/kadiwa/inventory', { items: [{ ...product, stock: '3' }] });
  assert.equal(atMain.status, 201, 'the same product at the main store');
  assert.equal(atMain.data.item.branchId, 1);
  const branchView = (await admin.get(`/api/kadiwa?branch=${branchId}`)).data;
  assert.deepEqual(branchView.inventory.map((item) => item.id), [branchItem.id]);
  assert.ok(!(await admin.get('/api/kadiwa?branch=1')).data.inventory.some((item) => item.id === branchItem.id));
  assert.ok((await admin.get('/api/kadiwa')).data.inventory.some((item) => item.id === branchItem.id), 'all branches');

  // A sale takes store items from its own branch's stock only.
  const wrongBranch = await admin.post('/api/kadiwa/sales', { encoderName: 'Tester', branchId: 1, items: [{ inventoryId: branchItem.id, quantity: '2' }], totalExpenses: '0' });
  assert.equal(wrongBranch.status, 404);
  const sale = await admin.post('/api/kadiwa/sales', { encoderName: 'Tester', branchId, items: [{ inventoryId: branchItem.id, quantity: '2' }], totalExpenses: '0' });
  assert.equal(sale.status, 201, JSON.stringify(sale.data));
  assert.deepEqual([sale.data.sale.branchId, sale.data.sale.branchName], [branchId, 'Barahan Branch']);
  assert.equal(Number((await pool.query('SELECT stock FROM kadiwa_inventory WHERE id = $1', [branchItem.id])).rows[0].stock), 18);
  const branchSales = (await admin.get(`/api/kadiwa/sales?from=${today}&to=${today}&branch=${branchId}`)).data.sales;
  assert.deepEqual(branchSales.map((row) => row.id), [sale.data.sale.id]);
  const allSales = (await admin.get(`/api/kadiwa/sales?from=${today}&to=${today}`)).data.sales;
  assert.ok(allSales.length > branchSales.length && allSales.some((row) => row.id === sale.data.sale.id));
  assert.equal(Number((await admin.get(`/api/kadiwa?branch=${branchId}`)).data.summary.todaySales), 1);
  // Each branch has its own chart and products in Analytics.
  const branchAnalytics = (await admin.get(`/api/kadiwa/analytics?from=${today}&to=${today}&branch=${branchId}`)).data;
  assert.equal(branchAnalytics.sales.reduce((sum, row) => sum + row.gross, 0), 100);
  assert.deepEqual(branchAnalytics.products.bestSellers.map((row) => row.name), ['Branch Rice']);
  const mainAnalytics = (await admin.get(`/api/kadiwa/analytics?from=${today}&to=${today}&branch=1`)).data;
  assert.ok(!mainAnalytics.products.bestSellers.some((row) => row.name === 'Branch Rice'));
  assert.equal((await admin.get('/api/kadiwa/analytics?from=2026-01-01&to=2028-01-01')).status, 400);

  // A vendor sells at one branch: they see its stock, and their sales are for it.
  const account = { fullName: 'Barahan Vendor', username: 'barahan.vendor', password: 'Vendor123!', confirmPassword: 'Vendor123!', branchId };
  const vendorAccount = await admin.post('/api/admin/accounts/vendors', account);
  assert.equal(vendorAccount.status, 201, JSON.stringify(vendorAccount.data));
  const row = (await admin.get('/api/admin/accounts')).data.accounts.find((entry) => entry.user_id === vendorAccount.data.user.id);
  assert.deepEqual([row.kadiwa_branch_id, row.kadiwa_branch_name], [branchId, 'Barahan Branch']);
  const vendor = new Client();
  assert.equal((await vendor.post('/api/auth/login', { usernameOrEmail: 'barahan.vendor', password: 'Vendor123!' })).status, 200);
  const page = (await vendor.get('/api/vendor/kadiwa')).data;
  assert.equal(page.branch.name, 'Barahan Branch');
  // The vendor's Analytics: their own branch only.
  const vendorAnalytics = await vendor.get(`/api/vendor/kadiwa/analytics?from=${today}&to=${today}`);
  assert.equal(vendorAnalytics.status, 200, JSON.stringify(vendorAnalytics.data));
  assert.equal(vendorAnalytics.data.branch.name, 'Barahan Branch');
  assert.equal(vendorAnalytics.data.sales.reduce((sum, row) => sum + row.gross, 0), 100);
  assert.equal((await vendor.get(`/api/kadiwa/analytics?from=${today}&to=${today}`)).status, 403, 'not the other branches');
  assert.deepEqual(page.inventory.map((item) => item.id), [branchItem.id]);
  const sent = await vendor.post('/api/vendor/kadiwa/sales', { saleDate: today, items: [{ inventoryId: branchItem.id, quantity: '1' }], expenses: [] });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  assert.equal(sent.data.sale.branchId, branchId);
  assert.ok((await admin.get(`/api/kadiwa?branch=${branchId}`)).data.pendingSales.some((pending) => pending.id === sent.data.sale.id));
  assert.ok(!(await admin.get('/api/kadiwa?branch=1')).data.pendingSales.some((pending) => pending.id === sent.data.sale.id));
  assert.equal((await admin.post(`/api/kadiwa/sales/${sent.data.sale.id}/review`, { decision: 'reject', notes: 'Test' })).status, 200);
  // The vendor's History: their own sales of the day with the office's decision.
  const history = await vendor.get(`/api/vendor/kadiwa/sales?from=${today}&to=${today}`);
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.deepEqual(history.data.sales.map((row) => [row.id, row.status, row.reviewNotes]), [[sent.data.sale.id, 'rejected', 'Test']]);
  // Their activity log: the sale sent, and the office rejecting it (no administrator name).
  const activity = await vendor.get('/api/vendor/activity?limit=50');
  assert.equal(activity.status, 200, JSON.stringify(activity.data));
  const actions = activity.data.data.map((entry) => entry.action);
  for (const action of ['LOGIN', 'KADIWA_SALE_SUBMITTED', 'KADIWA_SALE_REJECTED', 'VENDOR_ACCOUNT_CREATED']) assert.ok(actions.includes(action), action);
  const rejected = activity.data.data.find((entry) => entry.action === 'KADIWA_SALE_REJECTED');
  assert.deepEqual([rejected.actor, rejected.status, rejected.description], ['office', 'failed', `The office rejected your sale ${sent.data.sale.id}: Test`]);
  assert.ok(!JSON.stringify(activity.data).includes('testadmin'), 'administrator names are never shown');
  assert.ok((await vendor.get('/api/vendor/activity?category=sales')).data.data.every((entry) => entry.category === 'sales'));
  assert.equal((await member.get('/api/vendor/activity')).status, 403);
  // Moving the vendor to the main store.
  assert.equal((await admin.patch(`/api/admin/accounts/vendors/${vendorAccount.data.user.id}`, { fullName: 'Barahan Vendor', branchId: 1 })).status, 200);
  assert.equal((await vendor.get('/api/vendor/kadiwa')).data.branch.name, 'Main Store');
  await admin.patch(`/api/admin/accounts/vendors/${vendorAccount.data.user.id}`, { fullName: 'Barahan Vendor', branchId });

  // Stock sent from the main store to the branch joins the same product there, or adds it with the same prices.
  const mainRice = atMain.data.item;
  assert.equal((await admin.post(`/api/kadiwa/inventory/${mainRice.id}/transfer`, { branchId, quantity: '5' })).status, 409, 'only 3 in stock');
  assert.equal((await admin.post(`/api/kadiwa/inventory/${mainRice.id}/transfer`, { branchId: 1, quantity: '1' })).status, 400, 'same branch');
  const sentRice = await admin.post(`/api/kadiwa/inventory/${mainRice.id}/transfer`, { branchId, quantity: '2' });
  assert.equal(sentRice.status, 200, JSON.stringify(sentRice.data));
  assert.deepEqual([Number(sentRice.data.from.stock), sentRice.data.to.id, sentRice.data.addedToBranch], [1, branchItem.id, false]);
  assert.equal(Number((await pool.query('SELECT stock FROM kadiwa_inventory WHERE id = $1', [branchItem.id])).rows[0].stock), 20, '18 left after the sale, plus 2 sent');
  const mainOnly = (await admin.post('/api/kadiwa/inventory', { items: [{ ...product, name: 'Main Only Sugar', stock: '10' }] })).data.item;
  const sentSugar = await admin.post(`/api/kadiwa/inventory/${mainOnly.id}/transfer`, { branchId, quantity: '4' });
  assert.equal(sentSugar.status, 200, JSON.stringify(sentSugar.data));
  assert.deepEqual([sentSugar.data.addedToBranch, sentSugar.data.to.branchId, Number(sentSugar.data.to.stock), Number(sentSugar.data.to.costPrice)], [true, branchId, 4, 40]);
  assert.equal(Number(sentSugar.data.from.stock), 6);
  await pool.query('DELETE FROM kadiwa_inventory WHERE id = ANY($1::varchar[])', [[mainOnly.id, sentSugar.data.to.id]]);

  // A closed branch keeps its records but takes no new sales or products; the last open branch cannot close.
  assert.equal((await admin.patch(`/api/kadiwa/branches/${branchId}`, { name: 'Barahan Branch', status: 'closed' })).status, 200);
  assert.equal((await admin.post('/api/kadiwa/sales', { encoderName: 'Tester', branchId, items: [{ inventoryId: branchItem.id, quantity: '1' }], totalExpenses: '0' })).status, 409);
  assert.equal((await admin.post('/api/kadiwa/inventory', { branchId, items: [{ ...product, name: 'Other' }] })).status, 409);
  assert.equal((await vendor.post('/api/vendor/kadiwa/sales', { saleDate: today, items: [{ inventoryId: branchItem.id, quantity: '1' }], expenses: [] })).status, 409);
  assert.equal((await admin.patch('/api/kadiwa/branches/1', { name: 'Main Store', status: 'closed' })).status, 409);
  assert.equal((await admin.get(`/api/kadiwa/sales?from=${today}&to=${today}&branch=${branchId}`)).data.sales.length, 1, 'its sales stay');
  // Renamed and reopened.
  const reopened = await admin.patch(`/api/kadiwa/branches/${branchId}`, { name: 'Barahan Store', address: 'Barahan', status: 'active' });
  assert.deepEqual([reopened.status, reopened.data.branch.name, reopened.data.branch.status], [200, 'Barahan Store', 'active']);

  // Each branch's capital (puhunan), typed in by the office: 0 until entered; all branches add up.
  const capitalOf = async (branch) => Number((await admin.get(`/api/kadiwa?branch=${branch}`)).data.summary.capital);
  assert.equal(await capitalOf(branchId), 0);
  assert.equal((await member.patch(`/api/kadiwa/branches/${branchId}/capital`, { capital: '5000' })).status, 403);
  for (const bad of ['', '-5', 'abc', '50,000', '1.234', '100000000.01']) {
    assert.equal((await admin.patch(`/api/kadiwa/branches/${branchId}/capital`, { capital: bad })).status, 400, `refused: ${bad}`);
  }
  assert.equal((await admin.patch('/api/kadiwa/branches/999999/capital', { capital: '5' })).status, 404);
  const mainBefore = await capitalOf(1);
  const setCapital = await admin.patch(`/api/kadiwa/branches/${branchId}/capital`, { capital: '50000.50' });
  assert.deepEqual([setCapital.status, Number(setCapital.data.branch.capital)], [200, 50000.5], JSON.stringify(setCapital.data));
  assert.equal(await capitalOf(branchId), 50000.5);
  assert.equal(Number((await admin.get('/api/kadiwa?branch=all')).data.summary.capital), mainBefore + 50000.5, 'all branches add up');
  assert.equal(Number((await admin.get('/api/kadiwa/branches')).data.branches.find((branch) => branch.id === branchId).capital), 50000.5);
  const capitalLog = (await pool.query(`SELECT old_values, new_values FROM audit_logs WHERE action = 'KADIWA_CAPITAL_UPDATED' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(branchId)])).rows[0];
  assert.deepEqual([capitalLog.old_values.capital, capitalLog.new_values.capital], ['0.00', '50000.50']);
  // Saving the same amount again changes nothing; 0 clears it. Vendors never see it.
  await admin.patch(`/api/kadiwa/branches/${branchId}/capital`, { capital: 50000.5 });
  assert.equal(Number((await pool.query(`SELECT COUNT(*) FROM audit_logs WHERE action = 'KADIWA_CAPITAL_UPDATED' AND entity_id = $1`, [String(branchId)])).rows[0].count), 1);
  assert.ok(!('capital' in ((await vendor.get('/api/vendor/kadiwa')).data.branch || {})));
  assert.equal((await admin.patch(`/api/kadiwa/branches/${branchId}/capital`, { capital: '0' })).status, 200);
  assert.equal(await capitalOf(branchId), 0);

  // The puhunan runs the store: it leaves the dashboard's Capital, the card shows the running
  // balance (puhunan - the stock on hand at cost + net sales from the day it was given), and Return capital puts it back.
  const dashboardCapital = async () => (await admin.get('/api/admin/dashboard')).data.stats.capital;
  const capitalBefore = await dashboardCapital();
  const kadiwaPart = (capital) => capital.parts.find((part) => part.key === 'kadiwaCapital').amount;
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  for (const bad of ['2026-02-30', 'soon', '2999-01-01']) {
    assert.equal((await admin.patch(`/api/kadiwa/branches/${branchId}/capital`, { capital: '1000', givenOn: bad })).status, 400, `refused day: ${bad}`);
  }
  assert.equal((await admin.post(`/api/kadiwa/branches/${branchId}/capital/return`, {})).status, 409, 'nothing to return');
  const given = await admin.patch(`/api/kadiwa/branches/${branchId}/capital`, { capital: '100000' });
  assert.deepEqual([given.status, given.data.branch.capitalSince], [200, today], 'a new puhunan is given today');
  const netToday = (await admin.get(`/api/kadiwa/sales?from=${today}&to=${today}&branch=${branchId}`)).data.sales.reduce((sum, sale) => sum + Math.round(Number(sale.netSales) * 100), 0);
  const balanceOf = async (branch) => Number((await admin.get(`/api/kadiwa?branch=${branch}`)).data.summary.capitalBalance);
  // The overall cost: the branch's stock on hand at cost price (selling price where no cost is set).
  const stockCost = Math.round(Number((await pool.query(`SELECT COALESCE(SUM(ROUND(stock * COALESCE(cost_price, price), 2)), 0) AS cost FROM kadiwa_inventory WHERE branch_id = $1 AND deleted_at IS NULL`, [branchId])).rows[0].cost) * 100);
  assert.ok(stockCost > 0, 'the branch has stock');
  assert.equal(Math.round(Number(given.data.branch.inventoryCost) * 100), stockCost, 'the branch gives its overall cost');
  assert.equal(Math.round(Number((await admin.get(`/api/kadiwa?branch=${branchId}`)).data.summary.inventoryValue) * 100), stockCost, 'the Overall Cost card');
  assert.equal(Math.round(await balanceOf(branchId) * 100), 10000000 - stockCost + netToday, 'puhunan - overall cost + net sales since');
  assert.equal(Math.round(Number(given.data.branch.capitalBalance) * 100), 10000000 - stockCost + netToday);
  const capitalGiven = await dashboardCapital();
  assert.equal(Math.round((kadiwaPart(capitalGiven) - kadiwaPart(capitalBefore)) * 100), -10000000);
  assert.equal(Math.round((capitalGiven.total - capitalBefore.total) * 100), -10000000, 'the dashboard capital goes down by it');
  // The day it was given can be corrected; changing the amount keeps it.
  const earlier = await admin.patch(`/api/kadiwa/branches/${branchId}/capital`, { capital: '100000', givenOn: yesterday });
  assert.equal(earlier.data.branch.capitalSince, yesterday, 'the day can be corrected');
  assert.equal((await admin.patch(`/api/kadiwa/branches/${branchId}/capital`, { capital: '120000' })).data.branch.capitalSince, yesterday, 'a new amount keeps its day');
  const updatedLog = (await pool.query(`SELECT new_values FROM audit_logs WHERE action = 'KADIWA_CAPITAL_UPDATED' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(branchId)])).rows[0];
  assert.deepEqual([updatedLog.new_values.capital_change, updatedLog.new_values.given_on], ['-20000.00', yesterday]);
  const income = (await admin.get('/api/admin/dashboard')).data.stats.netIncome;
  const back = await admin.post(`/api/kadiwa/branches/${branchId}/capital/return`, {});
  assert.deepEqual([back.status, back.data.returned, Number(back.data.branch.capital), back.data.branch.capitalSince, Number(back.data.branch.capitalBalance)], [200, '120000.00', 0, null, 0]);
  const capitalBack = await dashboardCapital();
  assert.equal(Math.round(capitalBack.total * 100), Math.round(capitalBefore.total * 100), 'the dashboard capital is back');
  assert.equal((await admin.get('/api/admin/dashboard')).data.stats.netIncome, income, 'the net income does not change');
  const returnLog = (await pool.query(`SELECT new_values FROM audit_logs WHERE action = 'KADIWA_CAPITAL_RETURNED' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(branchId)])).rows[0];
  assert.deepEqual([returnLog.new_values.returned, returnLog.new_values.capital_change], ['120000.00', '+120000.00']);
  assert.equal((await member.post(`/api/kadiwa/branches/${branchId}/capital/return`, {})).status, 403);

  // Leave the main store's stock as it was for later tests.
  await pool.query('DELETE FROM kadiwa_inventory WHERE id = $1', [atMain.data.item.id]);
});

test('loans: applications typed into the app need the borrower and co-maker IDs with 3 signatures', { skip }, async () => {
  const paper = { loanType: 'agricultural', loanMode: 'cash', cashAmount: '5000', term: 12, farmArea: '2', borrowerPhone: '09171234567', borrowerAddress: 'Purok 1, Amnay', cropsPlanted: 'Palay', certified: true };
  const url = '/api/members/me/loan-requests';

  // No IDs, no co-maker, or one ID missing: refused.
  const json = await member.post(url, { ...paper, ...CO_MAKER });
  assert.equal(json.status, 422, JSON.stringify(json.data));
  assert.match(json.data.message, /Submit the borrower's valid ID/);
  const noCoMaker = await applyWithIds(member, url, { ...paper, coMakerName: '', coMakerAddress: '', coMakerContact: '', coMakerRelationship: '' });
  assert.equal(noCoMaker.status, 400);
  assert.match(noCoMaker.data.message, /co-maker's valid ID is required/);
  const borrowerOnly = await applyWithIds(member, url, paper, { coMaker: null });
  assert.equal(borrowerOnly.status, 422);
  assert.match(borrowerOnly.data.message, /Submit the co-maker's valid ID/);

  // The reading must be for the file submitted, and for the person it is submitted as.
  const swapped = await applyWithIds(member, url, paper, { swapFile: true });
  assert.equal(swapped.status, 400);
  assert.match(swapped.data.message, /not the one AI read/);
  const read = await readLoanId(member, 'coMaker', CO_MAKER_ID, idFile());
  const asBorrower = new FormData();
  asBorrower.append('application', JSON.stringify({ ...paper, ...CO_MAKER }));
  asBorrower.append('borrowerIdReading', String(read.data.readingId));
  assert.equal((await member.request('POST', url, { form: asBorrower })).status, 400);
  assert.equal((await readLoanId(member, 'spouse', BORROWER_ID, idFile())).status, 400);
  const pdf = new FormData();
  pdf.append('holder', 'borrower'); pdf.append('source', 'camera');
  pdf.append('idDocument', new Blob([Buffer.from('%PDF-1.4 id')], { type: 'application/pdf' }), 'id.pdf');
  assert.equal((await member.request('POST', '/api/loans/id-reading', { form: pdf })).status, 400);

  // Two signatures, someone else's ID, or the borrower's own ID for the co-maker: refused.
  const twoSigned = await applyWithIds(member, url, paper, { borrower: { ...BORROWER_ID, signatureCount: 2 } });
  assert.equal(twoSigned.status, 422);
  assert.match(twoSigned.data.message, /2 specimen signatures; 3 are required/);
  const stranger = await applyWithIds(member, url, paper, { borrower: { ...BORROWER_ID, name: 'MARIA SANTOS' } });
  assert.equal(stranger.status, 422);
  assert.match(stranger.data.message, /not the borrower/);
  const sameId = await applyWithIds(member, url, paper, { coMaker: BORROWER_ID });
  assert.equal(sameId.status, 422);
  assert.match(sameId.data.errors.join(' '), /borrower's name/);
  // The borrower signs on the form's Borrower Signature line, with a picture.
  const unsigned = await applyWithIds(member, url, paper, { signed: false });
  assert.equal(unsigned.status, 422);
  assert.match(unsigned.data.message, /has to sign the application/);
  const pdfSigned = new FormData();
  pdfSigned.append('application', JSON.stringify({ ...paper, ...CO_MAKER }));
  pdfSigned.append('borrowerSignature', new Blob([Buffer.from('%PDF-1.4 signature')], { type: 'application/pdf' }), 'signature.pdf');
  assert.equal((await member.request('POST', url, { form: pdfSigned })).status, 400);
  const pending = await admin.get('/api/admin/loan-requests?status=pending&limit=100');
  assert.equal(pending.data.requests.filter((r) => Number(r.memberDatabaseId) === state.memberId).length, 0, 'nothing was saved');

  // The form previews the checks before submitting.
  const borrowerRead = await readLoanId(member, 'borrower', BORROWER_ID, idFile());
  const coMakerRead = await readLoanId(member, 'coMaker', { ...CO_MAKER_ID, address: 'Poblacion, Sablayan' }, idFile());
  assert.equal(borrowerRead.data.reading.name, 'JUAN DELA CRUZ');
  const preview = await member.post('/api/loans/id-checks', { borrowerIdReading: borrowerRead.data.readingId, coMakerIdReading: coMakerRead.data.readingId, ...CO_MAKER, borrowerAddress: 'Purok 1, Amnay', borrowerAge: '46' });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  const previewed = Object.fromEntries(preview.data.checks.map((check) => [check.id, check.status]));
  assert.deepEqual(previewed, { idDocument: 'pass', idMatch: 'pass', coMakerId: 'pass', coMakerMatch: 'warn' });
  assert.equal((await admin.post('/api/loans/id-checks', { memberId: state.memberId, borrowerIdReading: borrowerRead.data.readingId })).status, 400, 'a reading belongs to whoever asked for it');

  // A member's application with an ID warning is sent for approval with the warning; the approver sees both IDs.
  const warned = await applyWithIds(member, url, paper, { coMaker: { ...CO_MAKER_ID, address: 'Poblacion, Sablayan' } });
  assert.equal(warned.status, 201, JSON.stringify(warned.data));
  const { idDocuments } = warned.data.request;
  assert.deepEqual(Object.keys(idDocuments).sort(), ['borrower', 'coMaker']);
  assert.equal(idDocuments.borrower.path, undefined, 'storage paths are not sent');
  assert.equal(idDocuments.borrower.reading.signatureCount, 3);
  assert.ok(idDocuments.coMaker.checks.some((check) => check.id === 'coMakerMatch' && check.status === 'warn'));
  const requestId = warned.data.request.id;
  const borrowerFile = await admin.request('GET', `/api/admin/loan-requests/${requestId}/id-documents/borrower`, { raw: true });
  assert.equal(borrowerFile.status, 200);
  assert.equal((await member.request('GET', `/api/admin/loan-requests/${requestId}/id-documents/borrower`, { raw: true })).status, 403);
  assert.equal((await admin.request('GET', `/api/admin/loan-requests/${requestId}/id-documents/spouse`, { raw: true })).status, 404);
  const { borrowerSignature } = warned.data.request;
  assert.equal(borrowerSignature.mimeType, 'image/png');
  assert.equal(borrowerSignature.path, undefined, 'storage paths are not sent');
  assert.match(borrowerSignature.signedOn, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal((await admin.request('GET', `/api/admin/loan-requests/${requestId}/borrower-signature`, { raw: true })).status, 200);
  assert.equal((await member.request('GET', `/api/admin/loan-requests/${requestId}/borrower-signature`, { raw: true })).status, 403);

  // Approval keeps the IDs with the loan.
  const approved = await admin.patch(`/api/admin/loan-requests/${requestId}`, { status: 'approved' });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  const loan = (await admin.get(`/api/admin/loans/${approved.data.loanId}`)).data.loan;
  assert.deepEqual(Object.keys(loan.idDocuments).sort(), ['borrower', 'coMaker']);
  const loanFile = await admin.request('GET', `/api/admin/loans/${approved.data.loanId}/id-documents/coMaker`, { raw: true });
  assert.equal(loanFile.status, 200);
  assert.equal(loan.borrowerSignature.signedOn, borrowerSignature.signedOn, 'the signature goes with the loan');
  assert.equal((await admin.request('GET', `/api/admin/loans/${approved.data.loanId}/borrower-signature`, { raw: true })).status, 200);

  // An admin releasing a loan at once must confirm ID warnings.
  await settleOpenLoans(state.memberId);
  const direct = { ...paper, memberId: state.memberId, cashAmount: '3000' };
  const unconfirmed = await applyWithIds(admin, '/api/admin/loans', direct, { coMaker: { ...CO_MAKER_ID, address: 'Poblacion, Sablayan' } });
  assert.equal(unconfirmed.status, 422);
  assert.match(unconfirmed.data.message, /Confirm that you compared the flagged ID details/);
  const released = await applyWithIds(admin, '/api/admin/loans', direct, { coMaker: { ...CO_MAKER_ID, address: 'Poblacion, Sablayan' }, acknowledgeIdWarnings: true });
  assert.equal(released.status, 201, JSON.stringify(released.data));
  assert.deepEqual(Object.keys(released.data.loan.idDocuments).sort(), ['borrower', 'coMaker']);
  const audit = await pool.query(`SELECT new_values FROM audit_logs WHERE action = 'LOAN_CREATED' AND entity_id = $1`, [String(released.data.loan.databaseId)]);
  assert.equal(audit.rows[0].new_values.ids.borrower.signatures, 3);
  assert.equal(audit.rows[0].new_values.signed, true);
  assert.ok(released.data.loan.borrowerSignature, 'a loan released at once keeps the signature');
  // These loans are not part of the analytics test that follows.
  await pool.query('DELETE FROM loans WHERE id = ANY($1::int[])', [[approved.data.loanId, released.data.loan.databaseId]]);
});

test('loans: payments are recorded any day and time; due dates skip closed days', { skip }, async () => {
  const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const isoDay = (date) => ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
  try {
    delete process.env.LOAN_PAYMENT_HOURS;
    const policy = await member.get('/api/loans/policy');
    assert.equal(policy.status, 200);
    assert.deepEqual({ days: policy.data.policy.paymentHours.days, open: policy.data.policy.paymentHours.open, close: policy.data.policy.paymentHours.close, label: policy.data.policy.paymentHours.label },
      { days: [1, 2, 3, 4, 5], open: 480, close: 1020, label: 'Monday to Friday, 8:00 AM to 5:00 PM' });

    // New loans: the one payment falls due on a day the office receives payments.
    process.env.LOAN_PAYMENT_HOURS = 'Mon-Fri 08:00-17:00';
    await settleOpenLoans(state.memberId);
    const released = await applyWithIds(admin, '/api/admin/loans', {
      loanType: 'agricultural', loanMode: 'cash', cashAmount: '2400', term: 12, farmArea: '2', borrowerPhone: '09171234567', borrowerAddress: 'Purok 1, Amnay', cropsPlanted: 'Palay', certified: true, memberId: state.memberId,
    }, { acknowledgeIdWarnings: true });
    assert.equal(released.status, 201, JSON.stringify(released.data));
    const loanId = released.data.loan.databaseId;
    const detail = await admin.get(`/api/admin/loans/${loanId}`);
    const dueDates = detail.data.installments.map((row) => row.dueDate);
    assert.equal(dueDates.length, 1);
    assert.ok(dueDates.every((date) => isoDay(date) <= 5), JSON.stringify(dueDates));
    assert.equal(detail.data.loan.dueDate, dueDates.at(-1), 'the loan is due with its last installment');

    // A payment is recorded whenever it is entered: on a day the office is closed, outside office hours.
    const other = (isoDay(today) % 7) + 1;
    process.env.LOAN_PAYMENT_HOURS = `${DAYS[other - 1]} 08:00-09:00`;
    const anyTime = await admin.post(`/api/admin/loans/${loanId}/payments`, { amount: '1', paymentDate: today });
    assert.equal(anyTime.status, 201, JSON.stringify(anyTime.data));
    await pool.query('DELETE FROM loans WHERE id = $1', [loanId]);
  } finally {
    process.env.LOAN_PAYMENT_HOURS = 'Mon-Sun 00:00-24:00';
  }
});

test('loans: one open loan per member; an application once 80% is paid restructures it on approval', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const { refreshLoanStatuses } = await import('../src/services/loanService.js');
  const today = todayDateOnly();
  const plus = (days) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  await settleOpenLoans(state.memberId);
  for (const request of (await admin.get('/api/admin/loan-requests?status=pending&limit=100')).data.requests.filter((row) => Number(row.memberDatabaseId) === state.memberId)) {
    await admin.patch(`/api/admin/loan-requests/${request.id}`, { status: 'declined', reason: 'test cleanup' });
  }
  // Juan's open loan: PHP 10,250 with interest, nothing paid yet.
  const oldId = (await pool.query(
    `INSERT INTO loans (loan_number, member_id, member_name, loan_type, amount, balance, interest_rate, term, status, date_approved, due_date, monthly_payment, calculated_interest, total_repayment, repayment)
     VALUES ('L-ONE-001', $1, 'Juan Dela Cruz', 'agricultural', 10000, 10250, 2.5, 6, 'active', $2, $3, 10250, 250, 10250, 'single') RETURNING id`,
    [state.memberId, plus(-10), plus(170)]
  )).rows[0].id;
  await refreshLoanStatuses({ force: true });

  // A second loan is refused, from the member's form and from the office's New Loan.
  const application = { loanType: 'agricultural', amount: '20000', term: 12, purpose: 'Next cropping', farmArea: '2' };
  const early = await applyWithIds(member, '/api/members/me/loan-requests', application);
  assert.equal(early.status, 409, JSON.stringify(early.data));
  assert.match(early.data.message, /You have an open loan \(L-ONE-001\).*at least 80%.*PHP 8,200\.00 more/);
  const direct = await applyWithIds(admin, '/api/admin/loans', { loanType: 'agricultural', loanMode: 'cash', cashAmount: '20000', farmArea: '2', borrowerPhone: '09171234567', borrowerAddress: 'Purok 1, Amnay', cropsPlanted: 'Palay', certified: true, memberId: state.memberId }, { acknowledgeIdWarnings: true });
  assert.equal(direct.status, 409, JSON.stringify(direct.data));
  assert.match(direct.data.message, /This member has an open loan \(L-ONE-001\)/);

  // With 80% paid the member may apply; the new loan must cover what is still owed.
  assert.equal((await admin.post(`/api/admin/loans/${oldId}/payments`, { amount: '8200', paymentDate: today })).status, 201);
  assert.equal((await applyWithIds(member, '/api/members/me/loan-requests', { ...application, amount: '2000' })).status, 400);
  const applied = await applyWithIds(member, '/api/members/me/loan-requests', application);
  assert.equal(applied.status, 201, JSON.stringify(applied.data));
  const request = (await admin.get('/api/admin/loan-requests?status=pending&limit=100')).data.requests.find((row) => row.id === applied.data.request.id);
  assert.deepEqual([request.openLoanNumber, request.openLoanBalance, request.openLoanTotal], ['L-ONE-001', '2050.00', '10250.00'], 'the office sees the loan it restructures');

  // Approving it restructures the open loan: the PHP 2,050 still owed is deducted.
  const approved = await admin.patch(`/api/admin/loan-requests/${applied.data.request.id}`, { status: 'approved' });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  const created = (await admin.get(`/api/admin/loans/${approved.data.loanId}`)).data.loan;
  assert.deepEqual([created.renewedFromLoan, created.renewalDeduction, created.netProceeds, created.amount], ['L-ONE-001', '2050.00', '17950.00', '20000.00']);
  const old = (await admin.get(`/api/admin/loans/${oldId}`)).data;
  assert.deepEqual([old.loan.status, old.loan.balance, old.restructurings[0].kind, old.restructurings[0].newLoanNumber], ['paid', '0.00', 'renewal', created.id]);
  assert.match(old.restructurings[0].reason, /approval of loan application/);
  const told = (await pool.query(`SELECT message FROM notifications WHERE user_id = $1 AND type = 'loan_approved' ORDER BY id DESC LIMIT 1`, [state.memberUserId])).rows[0].message;
  // The balance comes off first, then the loan policy's deductions (PHP 500 savings, 2% Capital Build-Up, PHP 50 PCIC).
  assert.match(told, /L-ONE-001 was restructured.*deducted from it, leaving PHP 17,950\.00\..*The loan policy deducts PHP 500\.00 savings, PHP 400\.00 Capital Build-Up \(2%\) and PHP 50\.00 PCIC insurance from the proceeds; you receive PHP 17,000\.00 in cash\.$/);
  assert.deepEqual([created.savingsDeducted, created.capitalBuildUp, created.pcicInsurance, created.cashReleased, created.paidAtRelease], ['500.00', '400.00', '50.00', '17000.00', '0.00']);
  // The audit log records how each step changed the capital: the payment in, the money released out.
  const capitalLog = async (action, entityId) => (await pool.query(`SELECT new_values ->> 'capital_change' AS change FROM audit_logs WHERE action = $1 AND entity_id = $2 ORDER BY id DESC LIMIT 1`, [action, String(entityId)])).rows[0]?.change;
  const paymentId = old.payments.find((row) => row.amount === '8200.00').id;
  assert.equal(await capitalLog('PAYMENT_CREATED', paymentId), '+8200.00');
  assert.equal(await capitalLog('LOAN_APPROVED', applied.data.request.id), '-17950.00', 'only what the member received leaves the cooperative');
  await settleOpenLoans(state.memberId);
});

test('ocr: upload, classify, duplicate, failure recorded and retried, review saved', { skip }, async () => {
  const form = new FormData();
  form.append('document', new Blob([PNG], { type: 'image/png' }), 'receipt.png');
  const ok = await admin.request('POST', '/api/ocr/analyze', { form });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.data.documentType, 'Payment Receipt');
  const dup = await admin.request('POST', '/api/ocr/analyze', { form });
  assert.equal(dup.status, 409);

  stubMode = 'fail';
  const other = Buffer.concat([PNG, Buffer.from([1, 2, 3])]);
  const failForm = () => { const f = new FormData(); f.append('document', new Blob([other], { type: 'image/png' }), 'blurry.png'); return f; };
  const failed = await admin.request('POST', '/api/ocr/analyze', { form: failForm() });
  assert.equal(failed.status, 201);
  assert.equal(failed.data.data.processingStatus, 'failed');
  stubMode = 'ok';
  const retried = await admin.request('POST', '/api/ocr/analyze', { form: failForm() });
  assert.equal(retried.status, 200);
  assert.equal(retried.data.data.processingStatus, 'completed');
  assert.equal(retried.data.data.id, failed.data.data.id);

  const review = await admin.patch(`/api/ocr/${ok.data.data.id}/review`, { documentType: 'Payment Receipt', extractedData: { 'Member Name': 'Juan Dela Cruz', 'Payment Amount': '500.00' } });
  assert.equal(review.status, 200, JSON.stringify(review.data));
  assert.equal(review.data.data.reviewStatus, 'reviewed');
  const badReview = await admin.patch(`/api/ocr/${ok.data.data.id}/review`, { documentType: 'Payment Receipt', extractedData: { 'Payment Amount': 'lots' } });
  assert.equal(badReview.status, 400);
  const file = await admin.request('GET', `/api/ocr/${ok.data.data.id}/file`, { raw: true });
  assert.equal(file.status, 200);
});

test('ocr: scanned forms are verified, posted to their module, and fakes are blocked', { skip }, async () => {
  const memberRecord = await admin.get(`/api/members/${state.memberId}`);
  const memberNumber = memberRecord.data.data.member_number;
  const genuine = { score: 95, verdict: 'genuine', physicalDocument: true, filledIn: true, signaturePresent: true, issues: [] };
  let counter = 10;
  const scan = async (analysis, source = 'camera') => {
    stubAnalysis = analysis;
    counter += 1;
    const form = new FormData();
    form.append('source', source);
    form.append('document', new Blob([Buffer.concat([PNG, Buffer.from([counter])])], { type: 'image/png' }), `form-${counter}.png`);
    const response = await admin.request('POST', '/api/ocr/analyze', { form });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data.data;
  };
  const savingsForm = (overrides = {}, authenticity = genuine) => ({
    documentType: 'Savings Form', confidence: 94, ocrText: 'ACIFAC SAVINGS DEPOSIT',
    extractedData: { memberNumber, memberName: 'Juan Dela Cruz', amount: '₱1,250.00', date: '2026-01-20', paymentMethod: 'cash', referenceNumber: 'SV-OCR-1', ...overrides },
    authenticity,
  });

  const forms = await admin.get('/api/ocr/forms');
  assert.deepEqual(forms.data.data.map((form) => form.type), ['Membership Form', 'Loan Form', 'Savings Form', 'Machinery Form', 'Add Inventory Form', 'Kadiwa Daily Sales Form', 'Kadiwa Sales Form']);

  // A genuine, complete savings form is verified and posted automatically.
  const posted = await scan(savingsForm());
  assert.equal(posted.captureSource, 'camera');
  assert.equal(posted.verification.status, 'passed', JSON.stringify(posted.verification));
  assert.equal(posted.reviewStatus, 'posted');
  assert.equal(posted.posted.module, 'savings');
  assert.equal(posted.posted.automatically, true);
  assert.equal(posted.extractedData.amount, '1250.00');
  const savings = await admin.get(`/api/members/savings?memberId=${state.memberId}`);
  assert.ok(savings.data.data.some((row) => row.reference === 'SV-OCR-1' && Number(row.amount) === 1250));

  // The same paper form photographed again is not posted twice.
  const twin = await scan(savingsForm());
  assert.equal(twin.verification.status, 'failed');
  assert.equal(twin.posted, null);
  assert.ok(twin.verification.checks.some((check) => check.id === 'duplicate' && check.status === 'fail'));

  // A form the AI judges fake cannot be posted, even by an admin.
  const fake = await scan(savingsForm({ referenceNumber: 'SV-OCR-2' }, { ...genuine, score: 20, verdict: 'fake', issues: ['Amount was overwritten'] }));
  assert.equal(fake.verification.status, 'failed');
  const blocked = await admin.post(`/api/ocr/${fake.id}/post`, { documentType: 'Savings Form', extractedData: fake.extractedData, acknowledgeWarnings: true });
  assert.equal(blocked.status, 422);

  // The name on the form must belong to the member ID on the form.
  const wrongName = await scan(savingsForm({ referenceNumber: 'SV-OCR-3', memberName: 'Pedro Penduko' }));
  assert.ok(wrongName.verification.checks.some((check) => check.id === 'member' && check.status === 'fail'));

  // Warnings (no signature) hold the form for review; the admin confirms and posts it.
  const unsigned = await scan(savingsForm({ referenceNumber: 'SV-OCR-4', amount: '300' }, { ...genuine, signaturePresent: false }));
  assert.equal(unsigned.verification.status, 'warning');
  assert.equal(unsigned.posted, null);
  const needsAck = await admin.post(`/api/ocr/${unsigned.id}/post`, { documentType: 'Savings Form', extractedData: unsigned.extractedData });
  assert.equal(needsAck.status, 422);
  const manual = await admin.post(`/api/ocr/${unsigned.id}/post`, { documentType: 'Savings Form', extractedData: unsigned.extractedData, acknowledgeWarnings: true });
  assert.equal(manual.status, 200, JSON.stringify(manual.data));
  assert.equal(manual.data.data.posted.automatically, false);
  const again = await admin.post(`/api/ocr/${unsigned.id}/post`, { documentType: 'Savings Form', extractedData: unsigned.extractedData, acknowledgeWarnings: true });
  assert.equal(again.status, 409);

  // A Kadiwa sales form whose written total does not add up is rejected.
  const badTotals = await scan({
    documentType: 'Kadiwa Sales Form', confidence: 93, ocrText: 'KADIWA SALES',
    extractedData: { encoderName: 'Maria', saleDate: '2026-01-20', groceriesPrice: '1000', vegetablesPrice: '500', meatPrice: '0', totalExpenses: '100', netSales: '1900' },
    authenticity: { ...genuine, signaturePresent: false },
  }, 'upload');
  assert.ok(badTotals.verification.checks.some((check) => check.id === 'totals' && check.status === 'fail'));

  // A scanned membership form waits for the applicant's valid ID, and for a 2x2 picture when the one on
  // the form cannot be recognized; the system gives the membership number.
  const membership = await scan({
    documentType: 'Membership Form', confidence: 96, ocrText: 'ACIFAC ASSOCIATE MEMBERSHIP FORM',
    extractedData: {
      lastName: 'Magsaysay', firstName: 'Rosa', email: 'rosa.ocr@example.com', phone: '09181234567', dateOfBirth: '03/15/1990', education: 'College',
      address: 'Purok 3', barangay: 'Barahan', municipality: 'Sta. Cruz', province: 'Occidental Mindoro', motherLastName: 'Reyes', motherFirstName: 'Carmen',
      child1Name: 'Ana Magsaysay', child1Age: '7', income1Source: 'Palay farming', income1Amount: '60,000', membershipFeeOrNo: 'OR-501',
      seminarOrNo: 'OR-500', seminarCertifiedBy: 'Lorna Cruz',
    },
    authenticity: { ...genuine, photoRecognized: false },
  });
  assert.equal(membership.requiresIdDocument, true);
  assert.equal(membership.idDocument, null);
  assert.equal(membership.posted, null);
  assert.ok(membership.verification.checks.some((check) => check.id === 'idDocument' && check.status === 'fail'), JSON.stringify(membership.verification));
  assert.ok(membership.verification.checks.some((check) => check.id === 'photo' && check.status === 'fail' && /cannot be recognized/.test(check.message)));
  assert.equal(membership.photoExpected, true);
  assert.equal(membership.photo, null);
  assert.match(membership.verification.target.memberNumber, /^ACIFAC-\d{4}-\d{3}$/);
  const withoutId = await admin.post(`/api/ocr/${membership.id}/post`, { documentType: 'Membership Form', extractedData: membership.extractedData, acknowledgeWarnings: true });
  assert.equal(withoutId.status, 422);

  const submitId = (scanId, source, reading, byte) => {
    stubIdReading = reading;
    const form = new FormData();
    form.append('source', source);
    form.append('idDocument', new Blob([Buffer.concat([PNG, Buffer.from([byte])])], { type: 'image/png' }), `id-${byte}.png`);
    return admin.request('POST', `/api/ocr/${scanId}/id-document`, { form });
  };
  const idCopy = {
    isId: true, idType: 'PhilSys National ID', idNumber: '1234-5678-9012', name: 'ROSA MAGSAYSAY', dateOfBirth: '1990-03-15',
    frontVisible: true, backVisible: true, photocopy: true, physicalCard: false, screen: false, signatureCount: 3, expired: false, issues: [],
  };
  const liveCard = { ...idCopy, photocopy: false, physicalCard: true, signatureCount: 0 };

  // A back-to-back copy needs three specimen signatures. The ID number comes from the ID when the form left it blank.
  const twoSigned = await submitId(membership.id, 'upload', { ...idCopy, signatureCount: 2 }, 1);
  assert.equal(twoSigned.status, 200, JSON.stringify(twoSigned.data));
  assert.equal(twoSigned.data.data.posted, null);
  assert.equal(twoSigned.data.data.idDocument.source, 'upload');
  assert.ok(twoSigned.data.data.verification.checks.some((check) => check.id === 'idDocument' && check.status === 'fail' && /2 specimen signatures/.test(check.message)));
  assert.equal(twoSigned.data.data.extractedData.idNumber, '1234-5678-9012');

  // Someone else's ID is refused, and a live camera capture must be a picture.
  const otherPerson = await submitId(membership.id, 'camera', { ...liveCard, name: 'Pedro Penduko' }, 2);
  assert.equal(otherPerson.data.data.posted, null);
  assert.ok(otherPerson.data.data.verification.checks.some((check) => check.id === 'idMatch' && check.status === 'fail'));
  const pdfForm = new FormData();
  pdfForm.append('source', 'camera');
  pdfForm.append('idDocument', new Blob([Buffer.from('%PDF-1.4 id')], { type: 'application/pdf' }), 'id.pdf');
  assert.equal((await admin.request('POST', `/api/ocr/${membership.id}/id-document`, { form: pdfForm })).status, 400);

  // The applicant's ID card captured with the live camera passes; the form still waits for the 2x2 picture.
  const captured = await submitId(membership.id, 'camera', liveCard, 3);
  assert.equal(captured.status, 200, JSON.stringify(captured.data));
  assert.equal(captured.data.data.posted, null);
  assert.ok(captured.data.data.verification.checks.some((check) => check.id === 'idDocument' && check.status === 'pass'));
  assert.match(captured.data.message, /2x2 picture/);

  const uploadPhoto = (reading, byte) => {
    stubPhotoReading = reading;
    const form = new FormData();
    form.append('photo', new Blob([Buffer.concat([PNG, Buffer.from([byte])])], { type: 'image/png' }), `photo-${byte}.png`);
    return admin.request('POST', `/api/ocr/${membership.id}/photo`, { form });
  };
  // A picture without a clear face is refused; a clear 2x2 picture completes the form, which is then saved automatically.
  const blurred = await uploadPhoto({ portrait: true, faceVisible: false, screen: false, issues: ['blurred'] }, 6);
  assert.equal(blurred.status, 200, JSON.stringify(blurred.data));
  assert.equal(blurred.data.data.posted, null);
  assert.ok(blurred.data.data.verification.checks.some((check) => check.id === 'photo' && check.status === 'fail'));
  const pictured = await uploadPhoto({ portrait: true, faceVisible: true, screen: false, issues: [] }, 7);
  assert.equal(pictured.status, 200, JSON.stringify(pictured.data));
  const saved = pictured.data.data;
  assert.equal(saved.posted?.module, 'members', JSON.stringify(saved.verification));
  assert.equal(saved.posted.recordId, membership.verification.target.memberNumber);
  assert.equal(saved.idDocument.source, 'camera');
  const created = await admin.get(`/api/members?search=${encodeURIComponent('rosa.ocr@example.com')}`);
  const rosa = created.data.data.find((row) => row.member_number === saved.posted.recordId);
  assert.ok(rosa, JSON.stringify(created.data));
  const { data: { data: detail } } = await admin.get(`/api/members/${rosa.id}`);
  assert.equal(detail.id_number, '1234-5678-9012');
  assert.equal(detail.id_type, 'PhilSys National ID');
  assert.equal(detail.education, 'College');
  assert.equal(detail.address, 'Purok 3, Barahan, Sta. Cruz, Occidental Mindoro');
  assert.equal(Number(detail.yearly_income), 60000);
  assert.equal(detail.livelihood, 'Palay farming');
  assert.equal(detail.additional_info.membershipType, 'Associate');
  assert.equal(detail.additional_info.motherMaidenName, 'Carmen Reyes');
  assert.equal(detail.additional_info.orNumber, 'OR-501');
  assert.equal(detail.additional_info.paymentOfMembershipFee, 'Yes');
  assert.equal(detail.additional_info.seminarOrNumber, 'OR-500');
  assert.equal(detail.additional_info.seminarCertifiedBy, 'Lorna Cruz');
  assert.equal(detail.additional_info.preMembershipSeminar, 'Yes');
  assert.deepEqual(detail.additional_info.children, [{ name: 'Ana Magsaysay', age: '7' }]);
  // The submitted ID, not the scanned form, is the member's ID document.
  assert.equal(detail.id_document_name, 'id-3.png');
  const idFile = await admin.request('GET', `/api/members/${rosa.id}/documents/id-document`, { raw: true });
  assert.deepEqual(Buffer.from(await idFile.arrayBuffer()), Buffer.concat([PNG, Buffer.from([3])]));
  const scanId = await admin.request('GET', `/api/ocr/${membership.id}/id-document`, { raw: true });
  assert.equal(scanId.status, 200);
  // The uploaded 2x2 picture is the member's photo.
  const photo = await admin.request('GET', `/api/members/${rosa.id}/documents/photo`, { raw: true });
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), Buffer.concat([PNG, Buffer.from([7])]));

  // Replacing the member's ID and photo later keeps the scan's copies.
  const replaceForm = new FormData();
  const newId = Buffer.concat([PNG, Buffer.from([9])]);
  replaceForm.append('id_document_reading', String((await readMemberId(admin, idCopy, newId)).data.readingId));
  replaceForm.append('idDocument', new Blob([newId], { type: 'image/png' }), 'new-id.png');
  replaceForm.append('profilePhoto', new Blob([Buffer.concat([PNG, Buffer.from([10])])], { type: 'image/png' }), 'new-photo.png');
  const replacedDocs = await admin.request('POST', `/api/members/${rosa.id}/documents`, { form: replaceForm });
  assert.equal(replacedDocs.status, 200, JSON.stringify(replacedDocs.data));
  assert.equal((await admin.request('GET', `/api/ocr/${membership.id}/id-document`, { raw: true })).status, 200);
  assert.equal((await admin.request('GET', `/api/ocr/${membership.id}/photo`, { raw: true })).status, 200);

  // Once saved the ID and picture cannot change, and only membership forms take them.
  assert.equal((await submitId(membership.id, 'upload', idCopy, 4)).status, 409);
  assert.equal((await uploadPhoto({ portrait: true, faceVisible: true }, 8)).status, 409);
  assert.equal((await submitId(fake.id, 'upload', idCopy, 5)).status, 400);

  stubAnalysis = DEFAULT_STUB_ANALYSIS;
});

test('ocr: the printed Kadiwa forms add products to the inventory and record a sale', { skip }, async () => {
  const genuine = { score: 95, verdict: 'genuine', physicalDocument: true, filledIn: true, signaturePresent: true, issues: [] };
  let counter = 200;
  const scan = async (analysis) => {
    stubAnalysis = analysis;
    counter += 1;
    const form = new FormData();
    form.append('source', 'camera');
    form.append('document', new Blob([Buffer.concat([PNG, Buffer.from([counter % 256, counter >> 8])])], { type: 'image/png' }), `kadiwa-${counter}.png`);
    const response = await admin.request('POST', '/api/ocr/analyze', { form });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data.data;
  };
  const check = (scanned, id) => scanned.verification.checks.find((item) => item.id === id);
  const inventoryForm = (extractedData) => ({
    documentType: 'Add Inventory Form', confidence: 95, ocrText: 'ADD INVENTORY FORM KADIWA-INV', authenticity: genuine,
    extractedData: { date: '2026-01-20', preparedBy: 'Maria', category: 'groceries', lowStockAt: '4', ...extractedData },
  });
  const inventory = async () => (await admin.get('/api/kadiwa')).data.inventory;

  // A form whose lines and total add up is saved to the inventory on its own.
  const added = await scan(inventoryForm({
    line1Product: 'OCR Corned Beef', line1Size: '150g', line1Quantity: '12', line1Unit: 'cans', line1SellingPrice: '45', line1CostPrice: '40', line1Total: '480',
    line2Product: 'OCR Coffee 3in1', line2Quantity: '50', line2Unit: 'sachet', line2SellingPrice: '8', line2CostPrice: '6.50', line2Total: '325', grandTotal: '805',
  }));
  assert.equal(added.posted?.module, 'kadiwa', JSON.stringify(added.verification));
  const beef = (await inventory()).find((item) => item.name === 'OCR Corned Beef');
  assert.equal(Number(beef.sizeValue), 150);
  assert.equal(beef.sizeUnit, 'g');
  assert.equal(beef.unit, 'can');
  assert.equal(Number(beef.stock), 12);
  assert.equal(Number(beef.costPrice), 40);
  assert.equal(Number(beef.reorderLevel), 4);
  assert.equal(beef.category, 'Groceries');
  assert.ok((await inventory()).some((item) => item.name === 'OCR Coffee 3in1' && item.unit === 'sachet' && Number(item.stock) === 50));

  // A total that does not add up holds the form for review; the admin can still save it.
  const held = await scan(inventoryForm({ line1Product: 'OCR Rice', line1Size: '1 kg', line1Quantity: '10', line1Unit: 'pack', line1SellingPrice: '60', line1CostPrice: '52', line1Total: '500' }));
  assert.equal(held.posted, null);
  assert.equal(check(held, 'totals').status, 'warn');
  assert.match(check(held, 'totals').message, /10 × PHP 52\.00 = PHP 520\.00, but the form says PHP 500\.00/);
  const saved = await admin.post(`/api/ocr/${held.id}/post`, { documentType: 'Add Inventory Form', extractedData: held.extractedData, acknowledgeWarnings: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.ok((await inventory()).some((item) => item.name === 'OCR Rice' && Number(item.stock) === 10));

  // A product already in the inventory is refused by the inventory's own rules.
  const again = await scan(inventoryForm({ date: '2026-01-21', line1Product: 'OCR Corned Beef', line1Size: '150 g', line1Quantity: '5', line1Unit: 'can', line1SellingPrice: '45', line1CostPrice: '40', line1Total: '200' }));
  assert.equal(again.posted, null);
  assert.equal(again.verification.status, 'failed');
  assert.match(check(again, 'rules').message, /already in the Main Store Groceries inventory/);

  // The daily sales form: goods, a store item by its printed code, and the expenses.
  const salesForm = (extractedData) => ({
    documentType: 'Kadiwa Daily Sales Form', confidence: 94, ocrText: 'DAILY SALES FORM KADIWA-SALES', authenticity: genuine,
    extractedData: { saleDate: '2026-01-21', preparedBy: 'Maria Santos', ...extractedData },
  });
  const sold = await scan(salesForm({
    good1Name: 'PORK', good1Unit: 'KILO', good1Price: '400', good1Quantity: '1.5', good1Amount: '600',
    store1Code: beef.id, store1Product: 'OCR Corned Beef 150 g (can)', store1Quantity: '2', store1Amount: '90',
    expense1Description: 'Ice', expense1Amount: '20', totalGoodsSold: '690', totalExpenses: '20', netIncome: '670',
  }));
  assert.equal(sold.posted?.module, 'kadiwa', JSON.stringify(sold.verification));
  const day = (await admin.get('/api/kadiwa/sales?from=2026-01-21&to=2026-01-21')).data.sales;
  const sale = day.find((entry) => entry.id === sold.posted.recordId);
  // Recorded under the account that posted the scan; the name on the paper is kept in the audit log.
  assert.equal(sale.seller, (await pool.query(`SELECT COALESCE(NULLIF(BTRIM(full_name), ''), username) AS name FROM users WHERE username = 'testadmin'`)).rows[0].name);
  const scannedAudit = (await pool.query(`SELECT description, new_values FROM audit_logs WHERE action = 'KADIWA_SALE_CREATED' AND entity_id = $1`, [sale.id])).rows[0];
  assert.equal(scannedAudit.new_values.prepared_on_paper, 'Maria Santos');
  assert.ok(scannedAudit.description.endsWith('(prepared by Maria Santos on the paper form)'), scannedAudit.description);
  assert.deepEqual(sale.goods.map((good) => [good.name, Number(good.amount)]), [['PORK', 600]]);
  assert.deepEqual(sale.items.map((item) => [item.inventoryId, Number(item.quantity)]), [[beef.id, 2]]);
  assert.deepEqual(sale.expenses.map((line) => [line.description, Number(line.amount)]), [['Ice', 20]]);
  assert.equal(Number(sale.netSales), 690 - 20 - 80);
  assert.equal(Number((await inventory()).find((item) => item.id === beef.id).stock), 10);

  // A store item that is not in the inventory cannot be saved.
  const unknown = await scan(salesForm({ saleDate: '2026-01-22', good1Name: 'TALONG', good1Amount: '100', store1Code: 'INV-9999', store1Product: 'Mystery Soap', store1Quantity: '1' }));
  assert.equal(unknown.posted, null);
  assert.equal(check(unknown, 'storeItems').status, 'fail');
  stubAnalysis = DEFAULT_STUB_ANALYSIS;
});

test('ocr: the paper Agri loan form becomes a pending loan application', { skip }, async () => {
  await settleOpenLoans(state.memberId);
  const detail = await admin.get(`/api/members/${state.memberId}`);
  const memberNumber = detail.data.data.member_number;
  const pending = await admin.get('/api/admin/loan-requests?status=pending&limit=100');
  for (const request of pending.data.requests.filter((r) => Number(r.memberDatabaseId) === state.memberId)) {
    await admin.patch(`/api/admin/loan-requests/${request.id}`, { status: 'declined', reason: 'test cleanup' });
  }
  const paperForm = (overrides = {}) => ({
    documentType: 'Loan Form', confidence: 93, ocrText: 'LOAN APPLICATION FORM (AGRI) ACIFAC',
    extractedData: {
      formNo: 'LF-0098', applicationDate: '2026-09-20', memberName: 'Juan Dela Cruz', memberNumber, occupation: 'Farmer', yearsFarming: '15',
      age: '46', civilStatus: 'Married', sex: 'Male', address: 'Purok 1, Amnay', contactNo: '09171234567', email: '',
      farmLocation: 'Sitio Maligaya, Barahan', farmArea: '2', cropsPlanted: 'Palay', cropSeason: 'Wet season 2026', irrigationType: 'Irrigated',
      loanMode: 'Combination',
      fertilizerDescription: 'Urea', fertilizerQuantity: '10', fertilizerUnit: 'bags', fertilizerUnitPrice: '1,500', fertilizerTotal: '15,000',
      seedsDescription: 'Certified seeds', seedsQuantity: '2', seedsUnit: 'bags', seedsUnitPrice: '2500', seedsTotal: '5000',
      grandTotal: '20000', cashAmount: '10,000',
      coMakerName: 'Pedro Cruz', coMakerAddress: 'Purok 2, Amnay', coMakerContact: '09181112222', coMakerRelationship: 'Brother',
      collateralType: 'Harvest', collateralDetails: 'Wet season palay harvest', ...overrides,
    },
    authenticity: { score: 94, verdict: 'genuine', physicalDocument: true, filledIn: true, signaturePresent: true, issues: [] },
  });
  const scan = async (analysis, byte) => {
    stubAnalysis = analysis;
    const form = new FormData();
    form.append('source', 'camera');
    form.append('document', new Blob([Buffer.concat([PNG, Buffer.from([byte])])], { type: 'image/png' }), `loan-${byte}.png`);
    const response = await admin.request('POST', '/api/ocr/analyze', { form });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data.data;
  };

  // A complete, genuine loan form waits for the borrower's and the co-maker's IDs.
  const read = await scan(paperForm(), 91);
  assert.equal(read.posted, null);
  assert.deepEqual(read.idRequirements.map((requirement) => requirement.slot), ['holder', 'coMaker']);
  assert.deepEqual(read.idDocuments, { holder: null, coMaker: null });
  for (const id of ['idDocument', 'coMakerId']) assert.ok(read.verification.checks.some((check) => check.id === id && check.status === 'fail'), id);
  assert.ok(read.verification.checks.some((check) => check.id === 'term'));
  assert.ok(!read.verification.checks.some((check) => check.id === 'amounts' && check.status === 'fail'));
  const withoutIds = await admin.post(`/api/ocr/${read.id}/post`, { documentType: 'Loan Form', extractedData: read.extractedData, acknowledgeWarnings: true });
  assert.equal(withoutIds.status, 422);

  const submitId = (path, source, reading, byte) => {
    stubIdReading = reading;
    const form = new FormData();
    form.append('source', source);
    form.append('idDocument', new Blob([Buffer.concat([PNG, Buffer.from([byte])])], { type: 'image/png' }), `loan-id-${byte}.png`);
    return admin.request('POST', `/api/ocr/${read.id}/${path}`, { form });
  };
  const signedCopy = {
    isId: true, idType: 'PhilSys National ID', idNumber: '1111-2222-3333', name: 'JUAN DELA CRUZ', dateOfBirth: '1980-05-20', address: 'Purok 1, Amnay, Sta. Cruz, Occidental Mindoro',
    frontVisible: true, backVisible: true, photocopy: true, physicalCard: false, screen: false, signatureCount: 3, expired: false, issues: [],
  };
  const coMakerCopy = { ...signedCopy, idType: 'Driver\'s License', idNumber: 'D01-23-456789', name: 'PEDRO CRUZ', dateOfBirth: '1984-02-11', address: 'Purok 2, Amnay, Sta. Cruz' };

  // The borrower's own ID cannot be the co-maker's ID.
  const borrowersAsCoMaker = await submitId('co-maker-id', 'upload', signedCopy, 101);
  assert.equal(borrowersAsCoMaker.status, 200, JSON.stringify(borrowersAsCoMaker.data));
  assert.equal(borrowersAsCoMaker.data.data.idDocuments.coMaker.source, 'upload');
  assert.ok(borrowersAsCoMaker.data.data.verification.checks.some((check) => check.id === 'coMakerMatch' && check.status === 'fail' && /borrower's name/.test(check.message)));

  // Without 3 specimen signatures the borrower's ID is refused, even taken with the camera.
  const twoSigned = await submitId('id-document', 'camera', { ...signedCopy, signatureCount: 2, photocopy: false, physicalCard: true }, 102);
  assert.equal(twoSigned.status, 200, JSON.stringify(twoSigned.data));
  assert.ok(twoSigned.data.data.verification.checks.some((check) => check.id === 'idDocument' && check.status === 'fail' && /2 specimen signatures/.test(check.message)));
  // Someone else's ID is not the borrower's.
  const stranger = await submitId('id-document', 'upload', { ...signedCopy, name: 'MARIA SANTOS', dateOfBirth: '1990-01-01' }, 103);
  const strangerMatch = stranger.data.data.verification.checks.find((check) => check.id === 'idMatch');
  assert.equal(strangerMatch.status, 'fail');
  assert.match(strangerMatch.message, /not the borrower on the form/);

  // The borrower's signed copy taken with the camera: name, birthday on record, age and address agree.
  const borrower = await submitId('id-document', 'camera', signedCopy, 104);
  assert.equal(borrower.data.data.posted, null);
  assert.equal(borrower.data.data.idDocuments.holder.source, 'camera');
  assert.equal(borrower.data.data.idDocuments.holder.reading.address, signedCopy.address);
  const borrowerChecks = Object.fromEntries(borrower.data.data.verification.checks.map((check) => [check.id, check]));
  assert.equal(borrowerChecks.idDocument.status, 'pass', JSON.stringify(borrowerChecks.idDocument));
  assert.equal(borrowerChecks.idMatch.status, 'pass', JSON.stringify(borrowerChecks.idMatch));
  assert.match(borrowerChecks.idMatch.message, /birthday and address match/);
  assert.equal(borrowerChecks.coMakerMatch.status, 'fail', 'the co-maker ID on file is still the borrower\'s');

  // A loan form takes no 2x2 picture.
  const photoForm = new FormData();
  photoForm.append('photo', new Blob([Buffer.concat([PNG, Buffer.from([105])])], { type: 'image/png' }), 'photo.png');
  assert.equal((await admin.request('POST', `/api/ocr/${read.id}/photo`, { form: photoForm })).status, 400);

  // The co-maker's own ID completes the form, which is then saved automatically.
  const completed = await submitId('co-maker-id', 'upload', coMakerCopy, 106);
  assert.equal(completed.status, 200, JSON.stringify(completed.data));
  const posted = completed.data.data;
  assert.equal(posted.posted?.module, 'loans', JSON.stringify(posted.verification));
  assert.ok(posted.verification.checks.some((check) => check.id === 'coMakerMatch' && check.status === 'pass'));
  assert.equal((await admin.request('GET', `/api/ocr/${read.id}/co-maker-id`, { raw: true })).status, 200);
  assert.equal((await admin.request('GET', `/api/ocr/${read.id}/id-document`, { raw: true })).status, 200);
  assert.equal((await submitId('co-maker-id', 'upload', coMakerCopy, 107)).status, 409);
  const requests = await admin.get('/api/admin/loan-requests?status=pending&limit=100');
  const request = requests.data.requests.find((r) => String(r.id) === posted.posted.recordId);
  assert.equal(Number(request.amount), 30000, 'cash 10,000 + in-kind 20,000');
  assert.equal(request.loanMode, 'combination');
  assert.equal(request.irrigationType, 'irrigated');
  assert.equal(request.collateralType, 'Harvest');
  assert.equal(request.inKindItems.length, 2);
  assert.equal(request.coMakerName, 'Pedro Cruz');
  assert.equal(request.idDocuments.borrower.scanId, read.id);
  assert.equal(request.idDocuments.coMaker.reading.name, 'PEDRO CRUZ');
  assert.equal((await admin.request('GET', `/api/admin/loan-requests/${request.id}/id-documents/coMaker`, { raw: true })).status, 200);

  const wrongTotals = await scan(paperForm({ formNo: 'LF-0099', fertilizerTotal: '14,000', grandTotal: '19000' }), 92);
  assert.equal(wrongTotals.posted, null);
  assert.ok(wrongTotals.verification.checks.some((check) => check.id === 'amounts' && check.status === 'fail'));

  // The borrower cannot be their own co-maker, and only a loan form takes a co-maker's ID.
  const selfCoMaker = await scan(paperForm({ formNo: 'LF-0100', coMakerName: 'Juan Dela Cruz' }), 93);
  assert.ok(selfCoMaker.verification.checks.some((check) => check.id === 'coMaker' && check.status === 'fail'));
  stubAnalysis = DEFAULT_STUB_ANALYSIS;
  const receipt = await scan({ ...DEFAULT_STUB_ANALYSIS }, 94);
  const receiptId = new FormData();
  receiptId.append('idDocument', new Blob([Buffer.concat([PNG, Buffer.from([108])])], { type: 'image/png' }), 'id.png');
  assert.equal((await admin.request('POST', `/api/ocr/${receipt.id}/co-maker-id`, { form: receiptId })).status, 400);
});

test('ocr: retired or busy Gemini models fall back, and failed readings can be retried', { skip }, async () => {
  const scanFile = (bytes, name) => { const form = new FormData(); form.append('document', new Blob([Buffer.concat([PNG, Buffer.from(bytes)])], { type: 'image/png' }), name); return form; };

  // A retired model (404) and a busy one (503) are skipped for the next model.
  Object.assign(process.env, { GEMINI_API_KEY: 'test-gemini', GEMINI_MODEL: 'gemini-2.5-flash', GEMINI_API_BASE: `http://127.0.0.1:${stubServer.address().port}/gemini` });
  try {
    const viaFallback = await admin.request('POST', '/api/ocr/analyze', { form: scanFile([201], 'fallback.png') });
    assert.equal(viaFallback.status, 201, JSON.stringify(viaFallback.data));
    assert.equal(viaFallback.data.data.processingStatus, 'completed');
    // The form is read twice at the same time; each reading falls back the same way.
    assert.deepEqual([...geminiCalls].sort(), ['gemini-2.5-flash', 'gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-flash-latest', 'gemini-flash-latest']);

    // The next scan goes straight to the model that answered; the failed ones are resting.
    const nextScan = await admin.request('POST', '/api/ocr/analyze', { form: scanFile([203], 'next.png') });
    assert.equal(nextScan.status, 201, JSON.stringify(nextScan.data));
    assert.deepEqual(geminiCalls.slice(6), ['gemini-flash-latest', 'gemini-flash-latest']);
  } finally {
    Object.assign(process.env, { GEMINI_API_KEY: '', GEMINI_MODEL: '', GEMINI_API_BASE: '' });
  }

  // When the AI is down the scan is kept, and Retry reads the stored file again.
  stubMode = 'fail';
  const failed = await admin.request('POST', '/api/ocr/analyze', { form: scanFile([202], 'busy.png') });
  assert.equal(failed.data.data.processingStatus, 'failed');
  assert.match(failed.data.data.processingError, /busy/i);
  const stillDown = await admin.post(`/api/ocr/${failed.data.data.id}/retry`);
  assert.equal(stillDown.status, 503);
  stubMode = 'ok';
  const retried = await admin.post(`/api/ocr/${failed.data.data.id}/retry`);
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  assert.equal(retried.data.data.processingStatus, 'completed');
  assert.equal(retried.data.data.documentType, 'Payment Receipt');
  const again = await admin.post(`/api/ocr/${failed.data.data.id}/retry`);
  assert.equal(again.status, 409);
});

test('ocr automation: two readings must agree, busy scans are read again by the queue, automatic saves can be undone', { skip }, async () => {
  const memberNumber = (await admin.get(`/api/members/${state.memberId}`)).data.data.member_number;
  const genuine = { score: 95, verdict: 'genuine', physicalDocument: true, filledIn: true, signaturePresent: true, photoRecognized: true, issues: [] };
  const savings = (reference, overrides = {}) => ({
    documentType: 'Savings Form', confidence: 94, ocrText: 'ACIFAC SAVINGS DEPOSIT', authenticity: genuine,
    extractedData: { memberNumber, memberName: 'Juan Dela Cruz', amount: '200.00', date: '2026-01-21', paymentMethod: 'cash', referenceNumber: reference, ...overrides },
  });
  const upload = async (byte) => {
    const form = new FormData();
    form.append('source', 'camera');
    form.append('document', new Blob([Buffer.concat([PNG, Buffer.from([0xa0, byte])])], { type: 'image/png' }), `auto-${byte}.png`);
    const response = await admin.request('POST', '/api/ocr/analyze', { form });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data.data;
  };
  const makeDue = (id) => pool.query('UPDATE document_scans SET next_retry_at = NOW() - INTERVAL \'1 second\' WHERE id = $1', [id]);
  const notifications = async (type, id) => (await pool.query('SELECT title FROM notifications WHERE type = $1 AND entity_id = $2', [type, String(id)])).rows;

  try {
    // The two readings disagree on the amount: the form is held and the amount is flagged.
    stubAnalysis = savings('SV-AUTO-1');
    stubSecondReading = savings('SV-AUTO-1', { amount: '2000.00' });
    const held = await upload(1);
    assert.equal(held.posted, null);
    assert.equal(held.verification.status, 'warning');
    const agreement = held.verification.checks.find((check) => check.id === 'agreement');
    assert.equal(agreement.status, 'warn', JSON.stringify(held.verification));
    assert.deepEqual(agreement.fields, ['amount']);
    // The confidence shown is the share of checks passed, not the AI's 94.
    assert.ok(held.confidence < 100 && held.confidence > 50, String(held.confidence));
    assert.equal(held.aiConfidence, 94);
    // The admin corrects the amount from the paper form: the corrected value counts as checked.
    const corrected = await admin.patch(`/api/ocr/${held.id}/review`, { documentType: 'Savings Form', extractedData: { ...held.extractedData, amount: '2000.00' } });
    assert.equal(corrected.data.data.verification.checks.find((check) => check.id === 'agreement').status, 'pass');
    stubSecondReading = null;

    // Only the second reading failed: the scan is queued, then the queue reads it again and saves it.
    secondMode = 'fail';
    stubAnalysis = savings('SV-AUTO-2');
    const once = await upload(3);
    assert.equal(once.posted, null);
    assert.ok(once.retry.nextAt, JSON.stringify(once.retry));
    assert.equal(once.verification.checks.find((check) => check.id === 'agreement').status, 'warn');
    secondMode = 'ok';
    assert.deepEqual((await admin.post('/api/ocr/retry-due')).data.data, []);
    await makeDue(once.id);
    const second = await admin.post('/api/ocr/retry-due');
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal(second.data.data[0].id, once.id);
    assert.equal(second.data.data[0].posted?.automatically, true, JSON.stringify(second.data.data[0].verification));
    assert.equal(second.data.data[0].retry.nextAt, null);

    // The AI is busy for the whole reading: the scan is kept and read again by the queue, then saved and announced.
    stubMode = 'fail';
    stubAnalysis = savings('SV-AUTO-3');
    const failed = await upload(4);
    assert.equal(failed.processingStatus, 'failed');
    assert.equal(failed.retry.count, 1);
    assert.ok(new Date(failed.retry.nextAt) > new Date());
    await makeDue(failed.id);
    const stillBusy = await admin.post('/api/ocr/retry-due');
    assert.equal(stillBusy.data.data[0].retry.count, 2);
    assert.ok(stillBusy.data.data[0].retry.nextAt);
    stubMode = 'ok';
    await makeDue(failed.id);
    const reread = (await admin.post('/api/ocr/retry-due')).data.data[0];
    assert.equal(reread.processingStatus, 'completed');
    assert.equal(reread.posted?.automatically, true, JSON.stringify(reread.verification));
    assert.match((await notifications('ocr_auto_posted', failed.id))[0]?.title || '', /Savings deposit auto-recorded/);
    // A savings deposit is corrected in Savings, not undone here.
    assert.equal((await admin.post(`/api/ocr/${failed.id}/undo`)).status, 409);

    // After the last automatic try the admins are told and the scan waits for Retry.
    stubMode = 'fail';
    stubAnalysis = savings('SV-AUTO-4');
    const stuck = await upload(5);
    await pool.query('UPDATE document_scans SET retry_count = 6 WHERE id = $1', [stuck.id]);
    await makeDue(stuck.id);
    const gaveUp = (await admin.post('/api/ocr/retry-due')).data.data[0];
    assert.equal(gaveUp.retry.nextAt, null);
    assert.equal((await notifications('ocr_failed', stuck.id)).length, 1);
    stubMode = 'ok';

    // A membership form that passes every check registers the member automatically; the admin can undo it.
    const applicant = {
      lastName: 'Villanueva', firstName: 'Lorna', email: 'lorna.auto@example.com', phone: '+63 917 555 0101', dateOfBirth: '1988-06-02',
      address: 'Purok 1', barangay: 'Barahan', municipality: 'Sta. Cruz', province: 'Occidental Mindoro',
    };
    stubAnalysis = { documentType: 'Membership Form', confidence: 96, ocrText: 'ACIFAC ASSOCIATE MEMBERSHIP FORM', extractedData: applicant, authenticity: genuine };
    const membership = await upload(6);
    assert.equal(membership.extractedData.phone, '09175550101');
    stubIdReading = {
      isId: true, idType: 'PhilSys National ID', idNumber: '5555-0101-2026', name: 'LORNA VILLANUEVA', dateOfBirth: '1988-06-02',
      frontVisible: true, backVisible: true, photocopy: false, physicalCard: true, screen: false, signatureCount: 0, expired: false, issues: [],
    };
    const idForm = new FormData();
    idForm.append('source', 'camera');
    idForm.append('idDocument', new Blob([Buffer.concat([PNG, Buffer.from([0xa1, 1])])], { type: 'image/png' }), 'lorna-id.png');
    const withId = (await admin.request('POST', `/api/ocr/${membership.id}/id-document`, { form: idForm })).data.data;
    // Barahan, Sta. Cruz is in the service area: Rosa Magsaysay, scanned earlier, lives there.
    assert.equal(withId.posted?.module, 'members', JSON.stringify(withId.verification.checks.filter((check) => check.status !== 'pass')));
    assert.ok(withId.verification.checks.some((check) => check.id === 'area' && check.status === 'pass'));
    assert.ok(withId.posted.undoUntil);
    assert.match((await notifications('ocr_auto_posted', membership.id))[0]?.title || '', /^New member auto-registered: Lorna Villanueva/);
    const undone = await admin.post(`/api/ocr/${membership.id}/undo`);
    assert.equal(undone.status, 200, JSON.stringify(undone.data));
    assert.equal(undone.data.data.posted, null);
    assert.equal(undone.data.data.reviewStatus, 'needs_review');
    assert.equal(undone.data.data.undone.recordId, withId.posted.recordId);
    assert.equal((await pool.query('SELECT 1 FROM members WHERE member_number = $1', [withId.posted.recordId])).rowCount, 0);
    assert.equal((await admin.post(`/api/ocr/${membership.id}/undo`)).status, 409);
    // Checked again it is not saved by itself a second time.
    const rechecked = await admin.post(`/api/ocr/${membership.id}/verify`);
    assert.equal(rechecked.data.data.posted, null);

    // A barangay where no member lives yet is flagged, with the closest known one suggested.
    stubAnalysis = { ...stubAnalysis, extractedData: { ...applicant, firstName: 'Nena', email: 'nena.auto@example.com', barangay: 'Barahn' } };
    const typo = await upload(8);
    const area = typo.verification.checks.find((check) => check.id === 'area');
    assert.equal(area.status, 'warn');
    assert.match(area.message, /did the form say Barahan/);
    assert.deepEqual(area.fields, ['barangay']);

    // An applicant under 18 fails, with the birthday highlighted; a CP No. that is not a mobile number fails too.
    stubAnalysis = { ...stubAnalysis, extractedData: { ...applicant, firstName: 'Mika', email: 'mika.auto@example.com', dateOfBirth: '2015-01-01', phone: '288-1234' } };
    const child = await upload(7);
    const adult = child.verification.checks.find((check) => check.id === 'adult');
    assert.equal(adult.status, 'fail');
    assert.deepEqual(adult.fields, ['dateOfBirth']);
    const format = child.verification.checks.find((check) => check.id === 'format');
    assert.equal(format.status, 'fail');
    assert.deepEqual(format.fields, ['phone']);

    // Every flagged scan is rejected at once; saved, held-for-warnings and queued scans are left alone.
    stubMode = 'fail';
    stubAnalysis = savings('SV-AUTO-5');
    const queuedScan = await upload(9);
    stubMode = 'ok';
    const bulk = await admin.post('/api/ocr/reject-flagged');
    assert.equal(bulk.status, 200, JSON.stringify(bulk.data));
    const rejectedIds = bulk.data.data.map((scan) => scan.id);
    assert.ok(rejectedIds.includes(child.id));
    assert.ok(bulk.data.data.every((scan) => scan.reviewStatus === 'rejected' && !scan.posted));
    for (const kept of [held.id, once.id, queuedScan.id, membership.id]) assert.ok(!rejectedIds.includes(kept), String(kept));
    assert.deepEqual((await admin.post('/api/ocr/reject-flagged')).data.data, []);

    // A scan that is not needed can be deleted with its file; one saved to records cannot.
    const removed = await admin.request('DELETE', `/api/ocr/${child.id}`);
    assert.equal(removed.status, 200, JSON.stringify(removed.data));
    assert.equal((await pool.query('SELECT 1 FROM document_scans WHERE id = $1', [child.id])).rowCount, 0);
    assert.equal((await admin.request('GET', `/api/ocr/${child.id}/file`, { raw: true })).status, 404);
    assert.equal((await admin.request('DELETE', `/api/ocr/${once.id}`)).status, 409);
    assert.equal((await admin.request('DELETE', `/api/ocr/${child.id}`)).status, 404);
  } finally {
    stubMode = 'ok';
    secondMode = 'ok';
    stubSecondReading = null;
    stubAnalysis = DEFAULT_STUB_ANALYSIS;
  }
});

test('member emails: savings, share capital, loan application, scanned forms, opt-out', { skip }, async () => {
  await settleOpenLoans(state.memberId);
  // One pending application at a time (agricultural loans only).
  for (const request of (await admin.get('/api/admin/loan-requests?status=pending&limit=100')).data.requests.filter((row) => Number(row.memberDatabaseId) === state.memberId)) {
    await admin.patch(`/api/admin/loan-requests/${request.id}`, { status: 'declined', reason: 'test cleanup' });
  }
  const address = (await pool.query(
    `SELECT COALESCE(NULLIF(u.email, ''), m.email) AS email FROM members m LEFT JOIN users u ON u.member_id = m.id WHERE m.id = $1`, [state.memberId]
  )).rows[0].email;
  const mailsFor = (pattern) => sentEmails.filter((mail) => mail.to === address && pattern.test(mail.subject));
  // Emails go out after the response; wait briefly for them.
  const waitForMail = async (pattern, count) => {
    for (let i = 0; i < 60 && mailsFor(pattern).length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    return mailsFor(pattern);
  };

  const savingsBefore = mailsFor(/savings deposit recorded/i).length;
  const saved = await admin.post('/api/members/savings', { memberId: state.memberId, amount: '123.45', date: '2026-09-01', paymentMethod: 'Cash', reference: 'EMAIL-1' });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  const savingsMail = await waitForMail(/savings deposit recorded/i, savingsBefore + 1);
  assert.equal(savingsMail.length, savingsBefore + 1);
  assert.match(savingsMail.at(-1).text, /PHP 123\.45/);
  assert.match(savingsMail.at(-1).text, /Juan/);

  const share = await admin.post(`/api/members/${state.memberId}/share-contributions`, { amount: '100', contributionDate: '2026-09-01' });
  assert.equal(share.status, 201, JSON.stringify(share.data));
  assert.equal((await waitForMail(/share capital contribution recorded/i, 1)).length >= 1, true);

  const applicationsBefore = mailsFor(/received your loan application/i).length;
  const applied = await applyWithIds(member, '/api/members/me/loan-requests', { loanType: 'agricultural', loanMode: 'cash', purpose: 'Seeds', amount: '5000', term: '6', farmArea: '2', borrowerPhone: '09171234567', borrowerAddress: 'Purok 1, Amnay' });
  assert.equal(applied.status, 201, JSON.stringify(applied.data));
  const applicationMail = await waitForMail(/received your loan application/i, applicationsBefore + 1);
  assert.ok(applicationMail.some((mail) => mail.text.includes(`#${applied.data.request.id}`)));

  // Records the OCR scanner saved earlier told the member they came from a paper form.
  assert.ok(sentEmails.some((mail) => mail.to === address && /paper form/.test(mail.text)));

  // Turning off Email notifications stops activity emails.
  await member.patch('/api/auth/notification-preferences', { emailNotifications: false, loanReminders: true });
  const quietBefore = mailsFor(/savings deposit recorded/i).length;
  await admin.post('/api/members/savings', { memberId: state.memberId, amount: '10', date: '2026-09-01', paymentMethod: 'Cash', reference: 'EMAIL-2' });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(mailsFor(/savings deposit recorded/i).length, quietBefore, 'no email after opting out');
  await member.patch('/api/auth/notification-preferences', { emailNotifications: true, loanReminders: true });
});

test('notifications, announcements and live updates', { skip }, async () => {
  const events = [];
  const controller = new AbortController();
  const stream = await fetch(`${baseUrl}/api/events`, { headers: { Cookie: member.cookie }, signal: controller.signal });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const match of decoder.decode(value).matchAll(/event: change\ndata: (.*)\n/g)) events.push(JSON.parse(match[1]));
      }
    } catch { /* aborted */ }
  })();
  await new Promise((resolve) => setTimeout(resolve, 200));

  const announcement = await admin.post('/api/announcements', { title: 'General Assembly', message: 'Meeting on Saturday', audience: 'All Members' });
  assert.equal(announcement.status, 201);
  await admin.post('/api/members/savings', { memberId: state.memberId, amount: '100', date: '2026-02-03' });
  await admin.post(`/api/members/${state.memberId}/share-contributions`, { amount: '100', contributionDate: '2026-02-03' });
  await admin.post('/api/kadiwa/sales', { encoderName: 'Tester', groceriesPrice: '50' });
  await new Promise((resolve) => setTimeout(resolve, 500));
  controller.abort();
  await pump;

  const tables = new Set(events.map((event) => event.table));
  assert.ok(tables.has('announcements'), 'announcement event delivered');
  assert.ok(tables.has('savings_transactions'), 'own savings event delivered');
  assert.ok(tables.has('share_contributions'), 'own share contribution event delivered');
  assert.ok(tables.has('notifications'), 'own notification event delivered');
  assert.ok(!tables.has('kadiwa_sales'), 'admin-only table not delivered to members');
  assert.ok(events.every((event) => Object.keys(event).sort().join() === 'op,table'), 'no record data in events');

  const list = await member.get('/api/announcements');
  assert.equal(list.data.data[0].title, 'General Assembly');
  assert.equal((await member.post('/api/announcements', { title: 'x', message: 'y' })).status, 403);

  // Done: off the list, kept on record, the members' notification stays in their history.
  const doneId = announcement.data.data.id;
  const memberHas = async (id) => (await member.get('/api/notifications?limit=100')).data.data.some((note) => note.entityType === 'announcement' && String(note.entityId) === String(id));
  assert.ok(await memberHas(doneId), 'the member was notified of the announcement');
  assert.equal((await member.patch(`/api/announcements/${doneId}/done`)).status, 403);
  assert.equal((await admin.patch(`/api/announcements/${doneId}/done`)).status, 200);
  assert.ok(!(await admin.get('/api/announcements')).data.data.some((row) => row.id === doneId), 'a done announcement leaves the list');
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM announcements WHERE id = $1 AND archived_at IS NOT NULL', [doneId])).rows[0].n, 1, 'and stays on record');
  assert.ok(await memberHas(doneId), 'the notification already sent stays');
  assert.equal((await admin.patch(`/api/announcements/${doneId}/done`)).status, 404, 'already done');

  // Delete: gone for everyone, notifications included; the audit log keeps its text.
  const mistake = (await admin.post('/api/announcements', { title: 'Wrong date', message: 'Posted by mistake', audience: 'All Members' })).data.data;
  assert.ok(await memberHas(mistake.id));
  assert.equal((await member.delete(`/api/announcements/${mistake.id}`)).status, 403);
  const deleted = await admin.delete(`/api/announcements/${mistake.id}`);
  assert.equal(deleted.status, 200);
  assert.ok(deleted.data.data.notificationsRemoved >= 1);
  assert.ok(!(await member.get('/api/announcements')).data.data.some((row) => row.id === mistake.id));
  assert.ok(!(await memberHas(mistake.id)), 'the member\'s notification is removed too');
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM announcements WHERE id = $1', [mistake.id])).rows[0].n, 0);
  const audit = (await pool.query(`SELECT old_values FROM audit_logs WHERE action = 'ANNOUNCEMENT_DELETED' AND entity_id = $1`, [String(mistake.id)])).rows[0];
  assert.equal(audit.old_values.title, 'Wrong date');
  assert.equal((await admin.delete(`/api/announcements/${mistake.id}`)).status, 404);

  const notes = await member.get('/api/notifications');
  assert.ok(notes.data.unreadCount > 0);
  const first = notes.data.data[0];
  assert.equal((await member.patch(`/api/notifications/${first.id}/read`)).status, 200);
  const adminNote = (await admin.get('/api/notifications')).data.data[0];
  assert.equal((await member.patch(`/api/notifications/${adminNote.id}/read`)).status, 404, 'cannot touch another user\'s notification');
  await member.patch('/api/notifications/read-all');
  assert.equal((await member.get('/api/notifications')).data.unreadCount, 0);

  // Audiences: All, Members Only, Admins Only, Vendors Only; each is listed and notified only to its own accounts.
  assert.equal((await admin.post('/api/announcements', { title: 'x', message: 'y', audience: 'Nobody' })).status, 400);
  assert.equal((await admin.post('/api/admin/accounts/vendors', { fullName: 'Ann Vendor', username: 'ann.vendor', password: 'Vendor123!', confirmPassword: 'Vendor123!' })).status, 201);
  const vendor = new Client();
  assert.equal((await vendor.post('/api/auth/login', { usernameOrEmail: 'ann.vendor', password: 'Vendor123!' })).status, 200);
  const posted = {};
  // Announcements for all and for members are also emailed to the members, every
  // address as BCC; sample addresses (@example.com, like this member's) are skipped,
  // so the member's login has a real-looking address while these are posted.
  const loginEmail = (await pool.query('SELECT email FROM users WHERE id = $1', [state.memberUserId])).rows[0].email;
  await pool.query(`UPDATE users SET email = 'juan.delacruz@acifac.ph' WHERE id = $1`, [state.memberUserId]);
  const emailedMembers = {};
  for (const audience of ['All', 'Members Only', 'Admins Only', 'Vendors Only']) {
    const response = await admin.post('/api/announcements', { title: `For ${audience}`, message: 'Hello', audience });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    assert.equal(response.data.data.audience, audience);
    posted[audience] = response.data.data.id;
    emailedMembers[audience] = response.data.emailedMembers;
  }
  await pool.query('UPDATE users SET email = $2 WHERE id = $1', [state.memberUserId, loginEmail]);
  assert.equal(emailedMembers['Admins Only'], 0);
  assert.equal(emailedMembers['Vendors Only'], 0);
  for (const audience of ['All', 'Members Only']) {
    const mail = await waitForMail((sent) => sent.subject === `ACIFAC announcement: For ${audience}`);
    assert.equal(mail.to, 'undisclosed-recipients:;');
    assert.ok(mail.bcc.includes('juan.delacruz@acifac.ph'), JSON.stringify(mail.bcc));
    assert.ok(!mail.bcc.some((address) => /@example\.(com|net|org)$/i.test(address)), 'sample addresses are skipped');
    assert.equal(mail.bcc.length, emailedMembers[audience]);
  }
  assert.ok(!sentEmails.some((sent) => /^ACIFAC announcement: For (Admins|Vendors) Only$/.test(sent.subject)), 'not emailed to members');
  const sees = async (client) => {
    const ids = (await client.get('/api/announcements?limit=100')).data.data.map((row) => row.id);
    return Object.keys(posted).filter((audience) => ids.includes(posted[audience]));
  };
  assert.deepEqual(await sees(member), ['All', 'Members Only']);
  assert.deepEqual(await sees(vendor), ['All', 'Vendors Only']);
  assert.deepEqual(await sees(admin), ['All', 'Members Only', 'Admins Only', 'Vendors Only']);
  const notified = async (client) => {
    const ids = (await client.get('/api/notifications?limit=100')).data.data.filter((note) => note.entityType === 'announcement').map((note) => String(note.entityId));
    return Object.keys(posted).filter((audience) => ids.includes(String(posted[audience])));
  };
  assert.deepEqual(await notified(member), ['All', 'Members Only']);
  assert.deepEqual(await notified(vendor), ['All', 'Vendors Only']);
  for (const id of Object.values(posted)) await admin.patch(`/api/announcements/${id}/done`);
});

test('dashboard and analytics use real data', { skip }, async () => {
  const dashboard = await admin.get('/api/admin/dashboard');
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.data.stats.totalMembers, 3); // two registered directly, one from a scanned membership form
  assert.ok(dashboard.data.recentActivities.length > 0);
  // Collectible: the unpaid fees of the tractor/rotavator services only; a harvester's are left out.
  const collectible = async () => (await admin.get('/api/admin/dashboard')).data.stats.machineryCollectible;
  const dueBefore = await collectible();
  const addDue = (type, fee, paid) => pool.query(
    `WITH machine AS (SELECT id FROM machinery WHERE lower(type) LIKE $1 ORDER BY id LIMIT 1),
          service AS (INSERT INTO machinery_services (machinery_id, service_type, service_date, cropping_period, year, client_category, client_name, unit, area_ha, rate_used, fee_amount)
                      SELECT id, 'Collectible test', '2025-06-01', '1st', 2025, 'non_member', 'Collectible Test', 'per_ha', 1, $2, $2 FROM machine RETURNING id)
     INSERT INTO machinery_service_payments (service_id, amount, payment_date) SELECT id, $3, '2025-06-01' FROM service RETURNING service_id`, [type, fee, paid]);
  assert.equal((await addDue('%rotavator%', 4000, 1500)).rowCount, 1);
  assert.equal((await addDue('%harvester%', 900, 100)).rowCount, 1);
  const dueAfter = await collectible();
  assert.deepEqual([dueAfter.balance - dueBefore.balance, dueAfter.collected - dueBefore.collected, dueAfter.unpaidServices - dueBefore.unpaidServices], [2500, 1500, 1]);
  await pool.query(`DELETE FROM machinery_services WHERE service_type = 'Collectible test'`);
  assert.deepEqual(await collectible(), dueBefore);
  const analytics = await admin.get('/api/admin/analytics?from=2000-01-01&to=2999-12-31');
  assert.equal(analytics.status, 200, JSON.stringify(analytics.data));
  // The loans paid off so far (tests that lend again settle the member's open loan).
  assert.equal(analytics.data.summary.completedLoans, (await pool.query(`SELECT COUNT(*)::int AS count FROM loans WHERE status = 'paid'`)).rows[0].count);
  assert.equal(analytics.data.summary.totalLoanPayments, Number((await pool.query('SELECT COALESCE(SUM(amount), 0) AS total FROM loan_payments')).rows[0].total));
  const juan = analytics.data.memberAnalytics.find((row) => row.databaseId === state.memberId);
  assert.equal(juan.totalPaid, Number((await pool.query('SELECT COALESCE(SUM(p.amount), 0) AS total FROM loan_payments p JOIN loans l ON l.id = p.loan_id WHERE l.member_id = $1', [state.memberId])).rows[0].total));
  assert.ok(analytics.data.methodology.onTimePaymentRate);

  // Loan disbursement: every month (0 without a loan), each with its change from the month before.
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const thisMonth = todayDateOnly().slice(0, 7);
  const year = thisMonth.slice(0, 4);
  const monthAfter = (month) => { const [y, m] = month.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };
  const checkMonths = (rows) => rows.forEach((row, index) => {
    if (index > 0) assert.equal(row.month, monthAfter(rows[index - 1].month), 'consecutive months');
    if (index > 0) assert.equal(row.previous, rows[index - 1].amount);
    assert.equal(Math.round(row.change * 100), Math.round((row.amount - row.previous) * 100));
    if (row.previous > 0) assert.ok(Math.abs(row.changePercent - ((row.amount - row.previous) / row.previous) * 100) <= 0.05, `${row.month} percent`);
    else assert.equal(row.changePercent, null, 'no percentage of a month without loans');
  });
  const yearRows = (await admin.get(`/api/admin/analytics?from=${year}-01-01&to=${year}-12-31`)).data.loans;
  assert.equal(yearRows[0].month, `${year}-01`, 'a year shows its own months');
  assert.equal(yearRows.at(-1).month, thisMonth, 'never past the current month');
  checkMonths(yearRows);
  const disbursed = (await pool.query(`SELECT COALESCE(SUM(amount), 0) AS total FROM loans WHERE date_approved BETWEEN $1 AND $2`, [`${year}-01-01`, `${year}-12-31`])).rows[0].total;
  assert.equal(Math.round(yearRows.reduce((sum, row) => sum + row.amount, 0) * 100), Math.round(Number(disbursed) * 100));
  assert.ok(yearRows.some((row) => row.amount > 0), 'the loans in these tests were approved this year');
  const monthRows = (await admin.get(`/api/admin/analytics?from=${thisMonth}-01&to=${thisMonth}-28`)).data.loans;
  assert.equal(monthRows.length, 12, 'a month shows the 12 months up to it');
  assert.equal(monthRows.at(-1).month, thisMonth);
  checkMonths(monthRows);
  assert.deepEqual((await admin.get(`/api/admin/analytics?from=${Number(year) + 1}-01-01&to=${Number(year) + 1}-12-31`)).data.loans, [], 'nothing for a year still to come');

  // Revenue over time: 30 days, 12 months or 5 years, each source adding up to the Operating revenue figures.
  const todayDate = todayDateOnly();
  const trend = {};
  for (const granularity of ['day', 'month', 'year']) {
    const response = await admin.get(`/api/admin/analytics/revenue?granularity=${granularity}`);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    trend[granularity] = response.data;
    assert.equal(response.data.rows.length, { day: 30, month: 12, year: 5 }[granularity], `${granularity}: every ${granularity} of the window`);
    assert.equal(response.data.to, todayDate);
    for (const row of response.data.rows) assert.equal(Math.round(row.total * 100), Math.round((row.kadiwa + row.machinery + row.loanInterest) * 100));
  }
  assert.equal(trend.day.rows.at(-1).start, todayDate);
  assert.equal(trend.month.rows.at(-1).start, `${thisMonth}-01`);
  assert.equal(trend.year.rows.at(-1).start, `${year}-01-01`);
  assert.equal(trend.year.rows[0].start, `${Number(year) - 4}-01-01`);
  // Net income as the Dashboard counts it (machinery: rentals + service fees + other income
  // - expenses), over the same days as the chart.
  const sameWindow = (await admin.get(`/api/admin/analytics?from=${trend.year.from}&to=${todayDate}`)).data.summary;
  assert.equal(Math.round(trend.year.totals.kadiwa * 100), Math.round(sameWindow.kadiwaNetSales * 100));
  assert.equal(Math.round(trend.year.totals.machinery * 100), Math.round(sameWindow.machineryNetIncome * 100));
  assert.equal(Math.round(trend.year.totals.loanInterest * 100), Math.round(sameWindow.interestCollected * 100));
  assert.equal(Math.round(trend.year.totals.total * 100), Math.round(sameWindow.netIncome * 100));
  assert.ok(trend.year.totals.total > 0, 'these tests recorded income this year');
  assert.notEqual(Math.round(sameWindow.machineryNetIncome * 100), Math.round(sameWindow.machineryRevenue * 100), 'service fees and expenses count, not only rentals');
  // Over all time, the Analytics net income is the Dashboard's.
  const allTime = (await admin.get('/api/admin/analytics?from=2000-01-01&to=2999-12-31')).data.summary;
  assert.equal(Math.round(allTime.netIncome * 100), Math.round((await admin.get('/api/admin/dashboard')).data.stats.netIncome * 100));
  // An earlier end date moves the window; a later one stops at today.
  const march = (await admin.get(`/api/admin/analytics/revenue?granularity=month&to=${year}-03-15`)).data;
  assert.deepEqual([march.rows[0].start, march.rows.at(-1).start, march.rows.at(-1).label], [`${Number(year) - 1}-04-01`, `${year}-03-01`, `Mar ${year}`]);
  assert.equal((await admin.get(`/api/admin/analytics/revenue?granularity=day&to=${Number(year) + 1}-01-01`)).data.to, todayDate);
  assert.equal((await admin.get('/api/admin/analytics/revenue?granularity=week')).status, 400);
  assert.equal((await member.get('/api/admin/analytics/revenue')).status, 403);

  // What needs the admin's attention: counts the dashboard turns into links.
  for (const key of ['overdueLoans', 'loansDueThisWeek', 'pendingLoanRequests', 'pendingRentalRequests', 'pendingOnlinePayments', 'scheduledOperations', 'lowStockItems']) {
    assert.ok(Number.isInteger(dashboard.data.stats[key]), key);
  }
  assert.equal(dashboard.data.alerts, undefined, 'the dashboard shows the counts, not alert sentences');
  // The member cards are on the dashboard, no longer in Analytics.
  assert.equal(analytics.data.shareCapitalLevels, undefined);
  assert.equal(analytics.data.summary.registeredMembers, undefined);

  // Members (terminated ones left out) by share capital, in bands (the top one PHP 20,000 and up).
  const levels = dashboard.data.shareCapitalLevels;
  assert.deepEqual(levels.map((level) => [level.key, level.min, level.max]), [['below1k', 0, 1000], ['from1kTo5k', 1000, 5000], ['from5kTo15k', 5000, 15000], ['from15kTo20k', 15000, 20000], ['maximum', 20000, null]]);
  const memberShares = (await pool.query(`SELECT COALESCE(SUM(sc.amount), 0) AS total FROM members m LEFT JOIN share_contributions sc ON sc.member_id = m.id WHERE m.status <> 'archived' GROUP BY m.id`)).rows.map((row) => Number(row.total));
  const bandOf = (total) => levels.findIndex((level) => total >= level.min && (level.max === null || total < level.max));
  assert.deepEqual(levels.map((level) => level.members), levels.map((_, index) => memberShares.filter((total) => bandOf(total) === index).length));
  // Every member not terminated, inactive ones too (such as the test's capital pool).
  assert.equal(levels.reduce((sum, level) => sum + level.members, 0), memberShares.length);
  assert.ok(levels[1].members >= 1, 'Juan is in PHP 1,000 to 4,999');

  // Members (terminated ones left out) with and without a login account.
  const accounts = (await pool.query(`SELECT COUNT(u.id)::int AS registered, (COUNT(*) - COUNT(u.id))::int AS unregistered
    FROM members m LEFT JOIN users u ON u.member_id = m.id WHERE m.status <> 'archived'`)).rows[0];
  const { registeredMembers, unregisteredMembers } = dashboard.data.stats;
  assert.deepEqual([registeredMembers, unregisteredMembers], [accounts.registered, accounts.unregistered]);
  assert.ok(registeredMembers >= 1, 'Juan has an account');
  assert.equal(registeredMembers + unregisteredMembers, levels.reduce((sum, level) => sum + level.members, 0), 'the same members as the share capital chart');
  // A bar clicked: the members in that band, most share capital first.
  for (const level of levels) {
    const list = await admin.get(`/api/admin/dashboard/share-capital/${level.key}`);
    assert.equal(list.status, 200, JSON.stringify(list.data));
    assert.equal(list.data.members.length, level.members, level.key);
    assert.ok(list.data.members.every((row) => row.shareCapital >= level.min && (level.max === null || row.shareCapital < level.max) && row.status !== 'archived'), level.key);
    assert.deepEqual(list.data.members.map((row) => row.shareCapital), list.data.members.map((row) => row.shareCapital).sort((a, b) => b - a));
  }
  // The same share capital as on the member record.
  const juanShare = (await admin.get(`/api/members/${state.memberId}`)).data.data.shareDetails.total;
  const juanBand = (await admin.get('/api/admin/dashboard/share-capital/from1kTo5k')).data.members.find((row) => row.id === state.memberId);
  assert.deepEqual([juanBand.memberName, juanBand.shareCapital], ['Juan Dela Cruz', juanShare]);
  assert.equal((await admin.get('/api/admin/dashboard/share-capital/nonsense')).status, 404);
  assert.equal((await member.get('/api/admin/dashboard/share-capital/below1k')).status, 403);

  // Net income: Kadiwa net sales + machinery (rentals started, service fees collected,
  // other income, less expenses) + loan interest collected.
  const { netIncome, netIncomeBreakdown: parts } = dashboard.data.stats;
  assert.equal(dashboard.data.stats.kadiwaRevenue, undefined);
  assert.equal(dashboard.data.stats.machineryOperations, undefined);
  assert.equal(Math.round((parts.kadiwa + parts.machinery + parts.trucking + parts.loans + parts.others) * 100), Math.round(netIncome * 100));
  assert.equal(parts.kadiwa, analytics.data.summary.kadiwaNetSales);
  assert.equal(parts.loans, analytics.data.summary.interestCollected);
  assert.ok(parts.loans > 0, 'the loan payments in these tests include interest');
  const machinery = (await pool.query(`SELECT
      (SELECT COALESCE(SUM(rental_fee), 0) FROM machinery_operations mo WHERE start_date <= (NOW() AT TIME ZONE 'Asia/Manila')::date
        AND NOT EXISTS (SELECT 1 FROM machinery_services s WHERE s.rental_request_id = mo.rental_request_id))
    + (SELECT COALESCE(SUM(amount_paid), 0) FROM machinery_services)
    + (SELECT COALESCE(SUM(other_income), 0) FROM machinery_period_balances)
    + (SELECT COALESCE(SUM(amount), 0) FROM machinery_bag_sales)
    - (SELECT COALESCE(SUM(amount), 0) FROM machinery_expenses) AS net`)).rows[0].net;
  assert.equal(parts.machinery, Number(machinery));
  // The card lists the statutory funds set aside from that net income.
  assert.deepEqual(dashboard.data.stats.statutoryFunds.map(({ key, percent, amount }) => [key, percent, amount]), [
    ['reserve', 10, Math.round(Math.max(0, netIncome) * 10) / 100],
    ['education', 10, Math.round(Math.max(0, netIncome) * 10) / 100],
    ['community', 3, Math.round(Math.max(0, netIncome) * 3) / 100],
    ['optional', 7, Math.round(Math.max(0, netIncome) * 7) / 100],
  ]);
  // And what is shared out to the members: 35% each for dividends and patronage refunds.
  const incomeShares = dashboard.data.stats.netIncomeShares;
  assert.deepEqual(incomeShares.map(({ key, percent }) => [key, percent]), [['dividends', 35], ['patronage', 35]]);
  const netCents = Math.round(Math.max(0, netIncome) * 100);
  const fundCents = dashboard.data.stats.statutoryFunds.reduce((sum, fund) => sum + Math.round(fund.amount * 100), 0);
  assert.equal(incomeShares.reduce((sum, share) => sum + Math.round(share.amount * 100), 0) + fundCents, netCents, 'the funds and the two shares add up to the net income');
  assert.ok(Math.abs(Math.round(incomeShares[0].amount * 100) - Math.round(netCents * 0.35)) <= 1);
  // The Capital card: where the cooperative's money is, by module, and their total.
  const capital = dashboard.data.stats.capital;
  assert.deepEqual(capital.parts.map((part) => part.key), ['shareCapital', 'savings', 'loans', 'machinery', 'kadiwa', 'trucking', 'pcic', 'kadiwaCapital', 'others']);
  const byKey = Object.fromEntries(capital.parts.map((part) => [part.key, part.amount]));
  const sql = (await pool.query(`SELECT
      (SELECT COALESCE(SUM(sc.amount), 0) FROM share_contributions sc JOIN members m ON m.id = sc.member_id
        WHERE m.status <> 'archived' AND EXTRACT(YEAR FROM sc.contribution_date) = $1) AS shares,
      (SELECT COALESCE(SUM(CASE WHEN transaction_type = 'withdrawal' THEN -amount ELSE amount END), 0) FROM savings_transactions) AS savings,
      (SELECT COALESCE(SUM(amount), 0) FROM loan_payments) - (SELECT COALESCE(SUM(amount), 0) FROM loans) AS loans`, [dashboard.data.stats.year])).rows[0];
  assert.deepEqual([byKey.shareCapital, byKey.savings, byKey.loans], [Number(sql.shares), Number(sql.savings), Number(sql.loans)]);
  assert.deepEqual([byKey.kadiwa, byKey.trucking], [parts.kadiwa, parts.trucking], 'the same cash as in the net income');
  const bagSales = (await pool.query('SELECT COALESCE(SUM(amount), 0) AS total FROM machinery_bag_sales')).rows[0].total;
  assert.equal(byKey.machinery, Number(bagSales), 'Machinery in the capital is the bag sales alone, no expenses');
  assert.equal(Math.round(capital.total * 100), capital.parts.reduce((sum, part) => sum + Math.round(part.amount * 100), 0));

  // Others: membership fees, absence fines and transfer fees collected, and other income the office records.
  const c = (amount) => Math.round(amount * 100);
  const others = dashboard.data.stats.othersBreakdown;
  assert.equal(c(others.membershipFees + others.duesFines + others.recorded), c(parts.others));
  assert.equal(byKey.others, parts.others, 'the same money as in the net income');
  const fees = (await pool.query(`SELECT COALESCE(SUM((additional_info ->> 'membershipFee')::numeric), 0) AS total FROM members
                                  WHERE additional_info ->> 'membershipFee' ~ '^[0-9]+(\\.[0-9]{1,2})?$' AND COALESCE(additional_info ->> 'paymentOfMembershipFee', '') <> 'No'`)).rows[0].total;
  assert.equal(others.membershipFees, Number(fees));
  assert.equal((await member.get('/api/other-income')).status, 403, 'the office only');
  assert.equal((await admin.post('/api/other-income', { receivedOn: '2999-01-01', source: 'Donation', amount: '100' })).status, 400, 'not in the future');
  assert.equal((await admin.post('/api/other-income', { receivedOn: '2026-01-05', source: '  ', amount: '100' })).status, 400, 'a source is needed');
  assert.equal((await admin.post('/api/other-income', { receivedOn: '2026-01-05', source: 'Donation', amount: '0' })).status, 400);
  const donation = await admin.post('/api/other-income', { receivedOn: '2026-01-05', source: 'Donation from the municipality', amount: '15000.50', reference: 'OR-77', notes: 'For the drying pavement' });
  assert.equal(donation.status, 201, JSON.stringify(donation.data));
  const withDonation = (await admin.get('/api/admin/dashboard')).data.stats;
  assert.deepEqual([c(withDonation.netIncome - netIncome), c(withDonation.othersBreakdown.recorded - others.recorded), c(withDonation.capital.total - capital.total)], [1500050, 1500050, 1500050]);
  const listed = (await admin.get('/api/other-income')).data;
  assert.deepEqual([listed.data[0].source, listed.data[0].amount, listed.data[0].reference, listed.data[0].receivedOn, listed.data[0].notes], ['Donation from the municipality', '15000.50', 'OR-77', '2026-01-05', 'For the drying pavement']);
  assert.equal((await pool.query(`SELECT new_values ->> 'capital_change' AS change FROM audit_logs WHERE action = 'OTHER_INCOME_RECORDED' AND entity_id = $1`, [String(donation.data.data.id)])).rows[0].change, '+15000.50');
  assert.equal((await admin.delete(`/api/other-income/${donation.data.data.id}`)).status, 200);
  assert.equal(c((await admin.get('/api/admin/dashboard')).data.stats.netIncome), c(netIncome), 'deleting it takes it out again');
  assert.equal((await admin.delete(`/api/other-income/${donation.data.data.id}`)).status, 404);
  assert.equal((await pool.query(`SELECT old_values ->> 'source' AS source FROM audit_logs WHERE action = 'OTHER_INCOME_DELETED' AND entity_id = $1`, [String(donation.data.data.id)])).rows[0].source, 'Donation from the municipality', 'the audit log keeps it');

  // PCIC income: one amount an administrator types in, a line of the Capital only.
  const pcicBefore = (await admin.get('/api/admin/dashboard')).data.stats;
  const pcicPart = (stats) => stats.capital.parts.find((part) => part.key === 'pcic').amount;
  assert.equal((await member.put('/api/pcic-income', { amount: '100' })).status, 403, 'the office only');
  assert.equal((await admin.put('/api/pcic-income', { amount: '-5' })).status, 400);
  assert.equal((await admin.put('/api/pcic-income', { amount: '1.234' })).status, 400);
  const pcicSet = await admin.put('/api/pcic-income', { amount: ((c(pcicPart(pcicBefore)) + 2500075) / 100).toFixed(2) });
  assert.equal(pcicSet.status, 200, JSON.stringify(pcicSet.data));
  const withPcic = (await admin.get('/api/admin/dashboard')).data.stats;
  assert.deepEqual([c(pcicPart(withPcic) - pcicPart(pcicBefore)), c(withPcic.capital.total - pcicBefore.capital.total), c(withPcic.netIncome - pcicBefore.netIncome)], [2500075, 2500075, 0], 'in the Capital, not in the net income');
  assert.equal(withPcic.pcicIncome.amount, pcicPart(withPcic));
  assert.ok(withPcic.pcicIncome.updatedBy, 'who set it');
  assert.equal((await pool.query(`SELECT new_values ->> 'capital_change' AS change FROM audit_logs WHERE action = 'PCIC_INCOME_SET' ORDER BY id DESC LIMIT 1`)).rows[0].change, '+25000.75');
  assert.equal((await admin.put('/api/pcic-income', { amount: (c(pcicPart(pcicBefore)) / 100).toFixed(2) })).status, 200, 'changed back');
  assert.equal(c(pcicPart((await admin.get('/api/admin/dashboard')).data.stats)), c(pcicPart(pcicBefore)));

  // The source choices the office keeps: the six first ones, added and removed by the office only.
  assert.equal((await member.get('/api/other-income/sources')).status, 403, 'the office only');
  const sourceNames = async () => (await admin.get('/api/other-income/sources')).data.data.map((row) => row.name);
  assert.deepEqual(await sourceNames(), ['Bank interest', 'Donation', 'Grant / subsidy', 'Refund', 'Rent of hall or equipment', 'Sale of old assets']);
  assert.equal((await admin.post('/api/other-income/sources', { name: '   ' })).status, 400, 'a name is needed');
  const added = await admin.post('/api/other-income/sources', { name: '  Sale of  rice straw ' });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.equal(added.data.data.name, 'Sale of rice straw', 'spaces tidied');
  assert.equal((await admin.post('/api/other-income/sources', { name: 'sale of RICE straw' })).status, 409, 'once, whatever the case');
  assert.ok((await sourceNames()).includes('Sale of rice straw'));
  const straw = await admin.post('/api/other-income', { receivedOn: '2026-01-06', source: 'Sale of rice straw', amount: '500' });
  assert.equal(straw.status, 201);
  assert.equal((await admin.delete(`/api/other-income/sources/${added.data.data.id}`)).status, 200);
  assert.equal((await admin.delete(`/api/other-income/sources/${added.data.data.id}`)).status, 404);
  assert.ok(!(await sourceNames()).includes('Sale of rice straw'));
  assert.equal((await admin.get('/api/other-income')).data.data.find((row) => row.id === straw.data.data.id)?.source, 'Sale of rice straw', 'entries keep their source');
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM audit_logs WHERE action IN ('OTHER_INCOME_SOURCE_ADDED', 'OTHER_INCOME_SOURCE_REMOVED') AND entity_id = $1`, [String(added.data.data.id)])).rows[0].n, 2);
  assert.equal((await admin.delete(`/api/other-income/${straw.data.data.id}`)).status, 200);

  // A member's dividend: this year's net income, less 30% statutory funds, half
  // of the surplus shared by share capital. Confidential: only the office sees it.
  const cents = (amount) => Math.round(amount * 100);
  const dividend = await admin.get(`/api/members/${state.memberId}/dividend`);
  assert.equal(dividend.status, 200, JSON.stringify(dividend.data));
  const d = dividend.data.data;
  assert.equal(d.year, Number(d.asOf.slice(0, 4)));
  assert.equal(d.yearComplete, false);
  assert.deepEqual(d.rates, { statutory: 30, dividendPool: 50, patronageRefundPool: 50 });
  assert.equal(cents(d.netIncomeParts.kadiwa + d.netIncomeParts.machinery + d.netIncomeParts.loans + d.netIncomeParts.others), cents(d.netIncome));
  assert.equal(cents(d.statutoryTotal + d.netSurplus), cents(Math.max(0, d.netIncome)));
  assert.equal(cents(d.dividendPool + d.patronageRefundPool), cents(d.netSurplus));
  const shares = (await pool.query(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE member_id = $1), 0) AS member, COALESCE(SUM(amount), 0) AS total
     FROM share_contributions WHERE contribution_date <= $2 AND member_id IN (SELECT id FROM members WHERE status <> 'archived')`,
    [state.memberId, d.asOf]
  )).rows[0];
  assert.equal(d.memberShareCapital, Number(shares.member));
  assert.equal(d.totalShareCapital, Number(shares.total));
  assert.ok(d.memberShareCapital > 0 && d.shareRatio > 0 && d.shareRatio <= 1);
  assert.equal(d.dividend, Math.round(d.dividendPool * d.shareRatio * 100) / 100);

  // The patronage refund: the pool shared 70/30 by business points (1 per PHP
  // 100 of machinery fees and loan interest) and attendance points.
  const p = d.patronage;
  assert.deepEqual(p.rules, { pesosPerBusinessPoint: 100, activityPoints: { meeting: 10, community_development: 5, education_training: 5 } });
  const interest = (await pool.query(
    `SELECT COALESCE(SUM(lp.interest_paid) FILTER (WHERE l.member_id = $1), 0) AS member, COALESCE(SUM(lp.interest_paid), 0) AS total
     FROM loan_payments lp JOIN loans l ON l.id = lp.loan_id JOIN members m ON m.id = l.member_id
     WHERE m.status <> 'archived' AND lp.payment_date BETWEEN $2 AND $3`,
    [state.memberId, d.from, d.asOf]
  )).rows[0];
  assert.equal(p.business.loans, Number(interest.member));
  assert.ok(p.business.loans > 0, 'the member paid loan interest this year');
  // Kadiwa Store purchases are not business: the member bought there this year (the member purchases
  // test), and they earn Kadiwa points instead.
  assert.equal(p.business.kadiwa, undefined);
  assert.equal(cents(p.business.machinery + p.business.loans), cents(p.business.total));
  assert.ok(Math.abs(p.businessPoints - p.business.total / 100) < 1e-9);
  assert.ok(p.totalBusiness >= Number(interest.total) && p.totalBusiness >= p.business.total);
  assert.equal(p.businessShare, p.business.total / p.totalBusiness);
  if (d.patronageRefundPool > 0) {
    assert.ok([70, 100].includes(p.weights.business), JSON.stringify(p.weights));
    assert.equal(p.weights.business + p.weights.participation, 100);
    assert.equal(cents(p.businessPool + p.participationPool), cents(d.patronageRefundPool));
  }
  assert.equal(p.businessRefund, Math.round(p.businessPool * p.businessShare * 100) / 100);
  assert.equal(cents(p.refund), cents(p.businessRefund) + cents(p.participationRefund));
  const lastYear = await admin.get(`/api/members/${state.memberId}/dividend?year=${d.year - 1}`);
  assert.equal(lastYear.status, 200);
  assert.equal(lastYear.data.data.asOf, `${d.year - 1}-12-31`);
  assert.equal(lastYear.data.data.yearComplete, true);
  for (const year of ['1999', String(d.year + 1), 'abc']) assert.equal((await admin.get(`/api/members/${state.memberId}/dividend?year=${year}`)).status, 400, year);
  assert.equal((await admin.get('/api/members/999999/dividend')).status, 404);
  assert.equal((await member.get('/api/members/me/dividend')).status, 403, 'members do not see dividends');
  assert.equal((await member.get(`/api/members/${state.memberId}/dividend`)).status, 403, 'not even their own');

  // The loan summary and history: the member sees in their account what the admin opens from Loans & Payments.
  const mine = await member.get('/api/members/me/loan-history');
  assert.equal(mine.status, 200, JSON.stringify(mine.data));
  const theirs = (await admin.get(`/api/admin/members/${state.memberId}/loan-history`)).data;
  assert.deepEqual(mine.data.summary, theirs.summary);
  assert.deepEqual(mine.data.loans.map((loan) => loan.id), theirs.loans.map((loan) => loan.id));
  assert.ok(mine.data.loans.length > 0 && mine.data.payments.length > 0);
  assert.equal(mine.data.summary.totalPaid, (mine.data.payments.reduce((total, payment) => total + Math.round(Number(payment.amount) * 100), 0) / 100).toFixed(2));
  assert.equal((await admin.get('/api/members/me/loan-history')).status, 403, 'an admin has no member record of their own');
  assert.ok([401, 403].includes((await member.get(`/api/admin/members/${state.memberId}/loan-history`)).status), 'a member sees only their own');
});

test('loans: the office keeps a farm input price list the in-kind table offers', { skip }, async () => {
  const url = '/api/admin/farm-inputs';
  const urea = { category: 'fertilizer', name: 'Urea 46-0-0', unit: 'bag', unitPrice: '1650' };
  assert.ok([401, 403].includes((await member.post(url, urea)).status), 'only the office edits the list');
  for (const bad of [{ ...urea, category: 'tools' }, { ...urea, name: ' ' }, { ...urea, unit: '' }, { ...urea, unitPrice: '0' }, { ...urea, unitPrice: '1.234' }]) {
    assert.equal((await admin.post(url, bad)).status, 400, JSON.stringify(bad));
  }
  const created = await admin.post(url, urea);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.deepEqual([created.data.item.category, created.data.item.name, created.data.item.unit, created.data.item.unitPrice, created.data.item.active], ['fertilizer', 'Urea 46-0-0', 'bag', '1650.00', true]);
  assert.equal((await admin.post(url, { ...urea, name: 'urea 46-0-0 ', unit: 'BAG' })).status, 409, 'the same product and unit once');
  const seeds = await admin.post(url, { category: 'seeds', name: 'Hybrid rice seeds', unit: 'bag', unitPrice: '5200.50' });
  assert.equal(seeds.status, 201);

  // A new price; then the product is hidden from the form.
  const id = created.data.item.id;
  const repriced = await admin.put(`${url}/${id}`, { unitPrice: '1725.75' });
  assert.equal(repriced.status, 200, JSON.stringify(repriced.data));
  assert.equal(repriced.data.item.unitPrice, '1725.75');
  assert.equal((await admin.put(`${url}/${id}`, {})).status, 400);
  assert.equal((await admin.put(`${url}/999999`, { unitPrice: '1' })).status, 404);
  const listed = (await member.get('/api/loans/farm-inputs')).data.items;
  assert.deepEqual(listed.map((item) => [item.category, item.name, item.unitPrice]), [['fertilizer', 'Urea 46-0-0', '1725.75'], ['seeds', 'Hybrid rice seeds', '5200.50']], 'in the order of the form');
  assert.equal((await admin.put(`${url}/${id}`, { active: false })).status, 200);
  assert.deepEqual((await member.get('/api/loans/farm-inputs?all=true')).data.items.map((item) => item.name), ['Hybrid rice seeds'], 'a member sees only what is offered');
  assert.deepEqual((await admin.get('/api/loans/farm-inputs?all=true')).data.items.map((item) => [item.name, item.active]), [['Urea 46-0-0', false], ['Hybrid rice seeds', true]]);
  const audit = (await pool.query(`SELECT action FROM audit_logs WHERE entity_type = 'farm_input_price' ORDER BY id`)).rows.map((row) => row.action);
  assert.deepEqual(audit, ['FARM_INPUT_CREATED', 'FARM_INPUT_CREATED', 'FARM_INPUT_UPDATED', 'FARM_INPUT_UPDATED']);
});

test('settings: profile, preferences, legal documents', { skip }, async () => {
  const profile = await admin.patch('/api/auth/profile', { name: 'Coop Admin', phone: '09170000000', position: 'Manager' });
  assert.equal(profile.status, 200);
  assert.equal((await admin.get('/api/auth/me')).data.user.display_name, 'Coop Admin');
  const prefs = await member.patch('/api/auth/notification-preferences', { emailNotifications: false, loanReminders: true });
  assert.equal(prefs.data.preferences.emailNotifications, false);

  const form = new FormData();
  form.append('document', new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), 'bylaws.pdf');
  form.append('category', 'Governance');
  const uploaded = await admin.request('POST', '/api/legal-documents', { form });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
  assert.equal((await admin.request('GET', `/api/legal-documents/${uploaded.data.data.id}/file`, { raw: true })).status, 200);
  assert.equal((await admin.request('DELETE', `/api/legal-documents/${uploaded.data.data.id}`)).status, 200);
  assert.equal((await admin.get('/api/legal-documents')).data.data.length, 0);

  // The audit log names whoever did each action by full name: an administrator's
  // profile name, a member's name from their member record; the username stays too.
  const adminId = (await admin.get('/api/auth/me')).data.user.id;
  const logs = (await admin.get('/api/admin/audit-logs?limit=100')).data.data;
  const byAdmin = logs.find((row) => row.user_id === adminId);
  assert.equal(byAdmin.user_full_name, 'Coop Admin');
  assert.ok(byAdmin.user_name_snapshot);
  const byMember = (await admin.get(`/api/admin/audit-logs?userId=${state.memberUserId}&limit=5`)).data.data[0];
  assert.equal(byMember.user_full_name, 'Juan Dela Cruz');
  const found = (await admin.get('/api/admin/audit-logs?search=Coop%20Admin&limit=5')).data.data;
  assert.ok(found.length > 0 && found.every((row) => row.user_full_name === 'Coop Admin' || /Coop Admin/.test(row.description)), 'searchable by full name');
  // Entries from before the name was kept with them show the person's current name.
  await pool.query('UPDATE audit_logs SET user_full_name_snapshot = NULL WHERE id = $1', [byAdmin.id]);
  assert.equal((await admin.get('/api/admin/audit-logs?limit=100')).data.data.find((row) => row.id === byAdmin.id).user_full_name, 'Coop Admin');
  const system = logs.find((row) => row.user_id === null);
  if (system) assert.equal(system.user_full_name, null, 'system actions have no person');
});

test('administrator accounts: name and position required, email verified, email and mobile unique, audit log by position', { skip }, async () => {
  const codeIn = (text) => /(\d{6})/.exec(text)?.[1];
  const memberEmail = (await pool.query('SELECT email FROM members WHERE id = $1', [state.memberId])).rows[0].email;

  // Conflicts show as the form is filled in: a taken username. A member's email
  // is allowed (the new administrator may be that member) and the member is named.
  const check = await admin.get(`/api/admin/accounts/admin-check?email=${encodeURIComponent(memberEmail)}&username=testadmin&phone=09171239876`);
  assert.equal(check.status, 200, JSON.stringify(check.data));
  assert.equal(check.data.email.problem, null);
  assert.match(check.data.email.member, /Juan Dela Cruz/);
  assert.match(check.data.username.problem, /taken/);
  assert.equal(check.data.phone.problem, null);
  assert.equal(check.data.smsAvailable, false, 'the mobile number is not verified by text');
  // Offered: the three officers; any other position (like Treasurer below) is typed in.
  assert.deepEqual(check.data.positions, ['Chairperson', 'Vice Chairperson', 'Secretary']);
  // An administrator's email is refused.
  const adminEmail = (await admin.get('/api/auth/me')).data.user.email;
  if (adminEmail) assert.equal((await admin.post('/api/admin/accounts/admin-verifications', { channel: 'email', value: adminEmail })).status, 409);

  // The email: a code is sent, a wrong one is refused, the right one verifies it.
  const emailCode = await admin.post('/api/admin/accounts/admin-verifications', { channel: 'email', value: 'Treasurer.Officer@acifac.ph', name: 'Liza Ramos' });
  assert.equal(emailCode.status, 201, JSON.stringify(emailCode.data));
  const mail = await waitForMail((sent) => sent.to === 'treasurer.officer@acifac.ph' && /verify your email/i.test(sent.subject));
  assert.equal((await admin.post('/api/admin/accounts/admin-verifications', { channel: 'email', value: 'treasurer.officer@acifac.ph' })).status, 429, 'resend waits');
  const wrong = await admin.post(`/api/admin/accounts/admin-verifications/${emailCode.data.verificationId}/confirm`, { code: codeIn(mail.text) === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 400);
  assert.equal((await admin.post(`/api/admin/accounts/admin-verifications/${emailCode.data.verificationId}/confirm`, { code: codeIn(mail.text) })).status, 200);

  const account = {
    fullName: 'Liza Ramos', position: 'Treasurer', username: 'liza.ramos', email: 'treasurer.officer@acifac.ph', phone: '0917 123 9876',
    password: 'Treasurer1!', confirmPassword: 'Treasurer1!', emailVerificationId: emailCode.data.verificationId,
  };
  // The position is required; the mobile number needs no text code.
  assert.equal((await admin.post('/api/admin/accounts/admins', { ...account, position: '' })).status, 400);
  const textsBefore = sentTexts.length;
  const created = await admin.post('/api/admin/accounts/admins', account);
  assert.equal(sentTexts.length, textsBefore, 'no text is sent');
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.user.role, 'ADMIN');
  await waitForMail((sent) => sent.to === 'treasurer.officer@acifac.ph' && /administrator account is ready/i.test(sent.subject) && !sent.text.includes('Treasurer1!'));
  // A verification is used once; the same email or number cannot make a second administrator.
  assert.equal((await admin.post('/api/admin/accounts/admins', { ...account, username: 'liza2' })).status, 409);
  assert.match((await admin.get('/api/admin/accounts/admin-check?phone=09171239876')).data.phone.problem, /Liza Ramos/);

  // Listed with the name, position and who made the account.
  const listed = (await admin.get('/api/admin/accounts')).data.accounts.find((row) => row.username === 'liza.ramos');
  assert.equal(listed.position, 'Treasurer');
  assert.equal(listed.full_name, 'Liza Ramos');
  assert.equal(listed.created_by_name, 'Coop Admin');
  assert.equal(listed.must_change_password, true);

  // The new administrator signs in with the username, the email or the mobile number.
  for (const identifier of ['liza.ramos', 'treasurer.officer@acifac.ph', '09171239876']) {
    const officer = new Client();
    const login = await officer.post('/api/auth/login', { usernameOrEmail: identifier, password: 'Treasurer1!' });
    assert.equal(login.status, 200, `${identifier}: ${JSON.stringify(login.data)}`);
    assert.equal(login.data.user.role, 'ADMIN');
  }

  // The audit log names each administrator with the position they held.
  const logs = (await admin.get('/api/admin/audit-logs?action=ADMIN_ACCOUNT_CREATED')).data.data;
  assert.equal(logs[0].user_position, 'Manager');
  assert.equal(logs[0].user_full_name, 'Coop Admin');
  assert.equal((await admin.get('/api/admin/audit-logs?search=Manager')).data.data.length > 0, true);
  // An administrator's own profile keeps a position, and their email stays their own.
  assert.equal((await admin.patch('/api/auth/profile', { position: '' })).status, 400);
  assert.equal((await admin.patch('/api/auth/profile', { email: 'treasurer.officer@acifac.ph' })).status, 409);

  // Another administrator can be switched off, and then cannot sign in.
  assert.equal((await admin.patch(`/api/admin/accounts/${created.data.user.id}/status`, { status: 'INACTIVE' })).status, 200);
  assert.notEqual((await new Client().post('/api/auth/login', { usernameOrEmail: 'liza.ramos', password: 'Treasurer1!' })).status, 200);
});

test('an administrator who is also a member: same email and number, the password picks the account', { skip }, async () => {
  const codeIn = (text) => /(\d{6})/.exec(text)?.[1];
  const { hashPassword } = await import('../src/utils/password.js');
  // A member with a login account (the email on the account and on the member record).
  const pedro = (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status, farm_area_ha, date_of_birth)
     VALUES ('ACIFAC-2026-950', 'Pedro', 'Officer', 'pedro.officer@example.com', '0917 555 0950', 'Purok 5', '2026-01-15', 0, 'active', 1, '1980-02-02') RETURNING id`
  )).rows[0];
  await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'pedro.member', 'pedro.officer@example.com', $2, 'MEMBER', 'ACTIVE')`, [pedro.id, await hashPassword('PedroMember1!')]);

  const check = await admin.get('/api/admin/accounts/admin-check?email=pedro.officer%40example.com&phone=09175550950');
  assert.equal(check.status, 200, JSON.stringify(check.data));
  assert.deepEqual([check.data.email.problem, check.data.phone.problem], [null, null]);
  assert.equal(check.data.email.member, 'Pedro Officer (ACIFAC-2026-950)');
  assert.equal(check.data.phone.member, 'Pedro Officer (ACIFAC-2026-950)');
  // Pedro's email with another member's number is refused: they are not one person.
  const juanPhone = (await pool.query('SELECT phone FROM members WHERE id = $1', [state.memberId])).rows[0].phone;
  if (juanPhone) {
    const mixed = await admin.get(`/api/admin/accounts/admin-check?email=pedro.officer%40example.com&phone=${encodeURIComponent(juanPhone)}`);
    assert.match(mixed.data.phone.problem, /record of member Pedro Officer .* and the mobile number in that of Juan Dela Cruz/);
  }

  const sent = await admin.post('/api/admin/accounts/admin-verifications', { channel: 'email', value: 'pedro.officer@example.com', name: 'Pedro Officer' });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  const mail = await waitForMail((entry) => entry.to === 'pedro.officer@example.com' && /verify your email/i.test(entry.subject));
  assert.equal((await admin.post(`/api/admin/accounts/admin-verifications/${sent.data.verificationId}/confirm`, { code: codeIn(mail.text) })).status, 200);
  const created = await admin.post('/api/admin/accounts/admins', {
    fullName: 'Pedro Officer', position: 'Secretary', username: 'pedro.admin', email: 'pedro.officer@example.com', phone: '0917 555 0950',
    password: 'PedroAdmin1!', confirmPassword: 'PedroAdmin1!', emailVerificationId: sent.data.verificationId,
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));

  // The email or the number opens the account whose password is typed.
  for (const [identifier, password, role] of [
    ['pedro.officer@example.com', 'PedroAdmin1!', 'ADMIN'], ['pedro.officer@example.com', 'PedroMember1!', 'MEMBER'],
    ['09175550950', 'PedroAdmin1!', 'ADMIN'], ['09175550950', 'PedroMember1!', 'MEMBER'],
  ]) {
    const login = await new Client('10.0.9.1').post('/api/auth/login', { usernameOrEmail: identifier, password });
    assert.equal(login.status, 200, `${identifier} ${role}: ${JSON.stringify(login.data)}`);
    assert.equal(login.data.user.role, role);
  }
  assert.equal((await new Client('10.0.9.2').post('/api/auth/login', { usernameOrEmail: 'pedro.officer@example.com', password: 'Wrong-pass-1!' })).status, 401);

  // A forgotten password by the email resets the administrator account.
  const forgot = await new Client('10.0.9.3').post('/api/auth/forgot-password', { email: 'pedro.officer@example.com' });
  assert.equal(forgot.status, 200, JSON.stringify(forgot.data));
  const code = (await pool.query('SELECT user_id FROM password_reset_codes WHERE user_id IS NOT NULL ORDER BY id DESC LIMIT 1')).rows[0];
  assert.equal(Number(code.user_id), Number(created.data.user.id));

  // Pedro cannot be made an administrator twice.
  assert.match((await admin.get('/api/admin/accounts/admin-check?email=pedro.officer%40example.com')).data.email.problem, /administrator Pedro Officer/);
  // Switched off so the tests after this one count the administrators they made.
  assert.equal((await admin.patch(`/api/admin/accounts/${created.data.user.id}/status`, { status: 'INACTIVE' })).status, 200);
});

test('member activity log: own actions, office actions, filters, privacy', { skip }, async () => {
  const before = await member.get('/api/auth/me');
  assert.equal((await member.request('PATCH', '/api/auth/profile', { body: { phone: '09175550000' } })).status, 200);
  assert.equal((await member.patch('/api/auth/notification-preferences', { emailNotifications: true, loanReminders: false })).status, 200);
  await member.patch('/api/auth/notification-preferences', { emailNotifications: true, loanReminders: true });
  assert.equal((await new Client().post('/api/auth/login', { usernameOrEmail: 'juan@example.com', password: 'Wrong-password-1' })).status, 401);
  // Another member's savings must never show up in Juan's log.
  const second = await admin.get(`/api/members/${state.secondMemberId}`);
  assert.equal((await admin.post('/api/members/savings', { memberId: state.secondMemberId, amount: '77', date: '2026-09-01', paymentMethod: 'Cash', reference: 'OTHER-1' })).status, 201);

  const all = await member.get('/api/members/me/activity?limit=50');
  assert.equal(all.status, 200, JSON.stringify(all.data));
  // Each loan also adds the office's savings and share capital entries (its deductions), which can push
  // the member's older sign-in off the newest 50: their own entries are read as well.
  const mine = (await member.get('/api/members/me/activity?actor=me&limit=50')).data.data;
  const entries = [...all.data.data, ...mine.filter((entry) => !all.data.data.some((seen) => seen.id === entry.id))];
  const actions = entries.map((entry) => entry.action);
  for (const action of ['LOGIN', 'PROFILE_UPDATED', 'NOTIFICATION_PREFERENCES_UPDATED', 'LOGIN_FAILURE', 'SAVINGS_DEPOSIT_CREATED', 'LOAN_APPLICATION_SUBMITTED']) assert.ok(actions.includes(action), action);
  const profile = all.data.data.find((entry) => entry.action === 'PROFILE_UPDATED');
  assert.equal(profile.actor, 'you');
  assert.ok(profile.changes.includes('phone number'));
  assert.equal(all.data.data.find((entry) => entry.action === 'LOGIN_FAILURE').status, 'failed');
  const office = all.data.data.find((entry) => entry.action === 'SAVINGS_DEPOSIT_CREATED');
  assert.equal(office.actor, 'office');
  assert.equal(office.device, null);
  assert.equal(office.ipAddress, null);
  // Plain words for the member, and the amount beside money entries.
  assert.equal(office.description, 'The office recorded a deposit to your savings.');
  assert.equal(typeof office.amount, 'number');
  assert.equal(all.data.data.find((entry) => entry.action === 'PROFILE_UPDATED').amount, null);
  assert.match(entries.find((entry) => entry.action === 'LOGIN').description, /^You signed in/);
  assert.ok('lastSignInDevice' in all.data.summary);
  assert.ok(!JSON.stringify(all.data).includes('testadmin'), 'administrator names are never shown');
  assert.ok(!JSON.stringify(all.data).includes(second.data.data.member_number), 'no entries about other members');
  assert.ok(all.data.summary.lastSignIn);
  assert.ok(all.data.summary.failedSignIns30Days >= 1);

  const onlySavings = await member.get('/api/members/me/activity?category=savings&limit=50');
  assert.ok(onlySavings.data.data.length > 0 && onlySavings.data.data.every((entry) => entry.category === 'savings'));
  const onlyOffice = await member.get('/api/members/me/activity?actor=office&limit=50');
  assert.ok(onlyOffice.data.data.every((entry) => entry.actor === 'office'));
  const onlyMine = await member.get('/api/members/me/activity?actor=me&limit=50');
  assert.ok(onlyMine.data.data.length > 0 && onlyMine.data.data.every((entry) => entry.actor === 'you'));
  const failed = await member.get('/api/members/me/activity?status=FAILED');
  assert.ok(failed.data.data.length > 0 && failed.data.data.every((entry) => entry.status === 'failed'));
  const future = await member.get('/api/members/me/activity?fromDate=2999-01-01');
  assert.equal(future.data.pagination.total, 0);
  const searched = await member.get('/api/members/me/activity?search=signed%20in');
  assert.ok(searched.data.data.length > 0 && searched.data.data.every((entry) => entry.action === 'LOGIN'));
  const paged = await member.get('/api/members/me/activity?limit=2&page=2');
  assert.equal(paged.data.data.length, 2);
  assert.equal((await member.get('/api/members/me/activity?category=nope')).status, 400);
  assert.equal((await admin.get('/api/members/me/activity')).status, 403, 'members only');

  await member.request('PATCH', '/api/auth/profile', { body: { phone: before.data.user.phone } });
});

test('profile pictures: own only, admins see members, members never see admins', { skip }, async () => {
  const photoForm = (bytes) => { const form = new FormData(); form.append('photo', new Blob([bytes], { type: 'image/png' }), 'me.png'); return form; };
  const adminPicture = Buffer.concat([PNG, Buffer.from('admin')]);
  const memberPicture = Buffer.concat([PNG, Buffer.from('member')]);

  assert.equal((await admin.request('GET', '/api/auth/profile-photo', { raw: true })).status, 204, 'no picture yet is No Content, not an error');
  const notImage = await admin.request('POST', '/api/auth/profile-photo', { form: (() => { const f = new FormData(); f.append('photo', new Blob([Buffer.from('not an image')], { type: 'image/png' }), 'x.png'); return f; })() });
  assert.equal(notImage.status, 400);
  assert.equal((await admin.request('POST', '/api/auth/profile-photo', { form: photoForm(adminPicture) })).status, 200);
  const adminOwn = await admin.request('GET', '/api/auth/profile-photo', { raw: true });
  assert.equal(adminOwn.status, 200);
  assert.equal(adminOwn.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await adminOwn.arrayBuffer()), adminPicture);

  // The member only ever receives their own picture, never the admin's.
  assert.equal((await member.request('POST', '/api/auth/profile-photo', { form: photoForm(memberPicture) })).status, 200);
  const memberOwn = await member.request('GET', '/api/auth/profile-photo', { raw: true });
  assert.deepEqual(Buffer.from(await memberOwn.arrayBuffer()), memberPicture);
  assert.equal((await member.request('GET', `/api/members/${state.secondMemberId}/documents/avatar`, { raw: true })).status, 403, 'members cannot reach other members pictures');

  // Admins see a member's picture in Associates.
  const seenByAdmin = await admin.request('GET', `/api/members/${state.memberId}/documents/avatar`, { raw: true });
  assert.equal(seenByAdmin.status, 200);
  assert.deepEqual(Buffer.from(await seenByAdmin.arrayBuffer()), memberPicture);

  assert.equal((await member.request('DELETE', '/api/auth/profile-photo')).status, 200);
  // A 2x2 registration photo on the member record is not used as the member's picture.
  await pool.query(`UPDATE members SET profile_photo = 'local://member-photos/test/registration.png' WHERE id = $1`, [state.memberId]);
  assert.equal((await member.request('GET', '/api/auth/profile-photo', { raw: true })).status, 204);
  await pool.query('UPDATE members SET profile_photo = NULL WHERE id = $1', [state.memberId]);
  assert.equal((await admin.request('DELETE', '/api/auth/profile-photo')).status, 200);
});

test('sessions: forgot password, change password, deactivation, logout', { skip }, async () => {
  // Members reset with the email on their account, like administrators.
  const resetter = new Client('10.0.1.1');
  const forgot = await resetter.post('/api/auth/forgot-password', { email: 'JUAN@example.com' });
  assert.equal(forgot.status, 200);
  const unknown = await new Client('10.0.1.2').post('/api/auth/forgot-password', { email: 'nobody@example.com' });
  assert.equal(unknown.status, 404, 'an email on no account gets no code');
  const { code } = await nextResetCode('juan@example.com');
  assert.equal((await resetter.post('/api/auth/verify-reset-code', { email: 'juan@example.com', code })).status, 200);
  assert.equal((await resetter.post('/api/auth/reset-password', { newPassword: 'weak', confirmPassword: 'weak' })).status, 400);
  assert.equal((await resetter.post('/api/auth/reset-password', { newPassword: 'ResetPass1!', confirmPassword: 'ResetPass1!' })).status, 200);
  assert.equal((await member.post('/api/auth/login', { usernameOrEmail: 'juan@example.com', password: 'ResetPass1!' })).status, 200);

  const change = await member.post('/api/auth/change-password', { currentPassword: 'ResetPass1!', newPassword: 'ChangedPass1!', confirmPassword: 'ChangedPass1!' });
  assert.equal(change.status, 200);
  assert.equal((await member.get('/api/auth/me')).data.user, null, 'change password ends the session');
  await member.post('/api/auth/login', { usernameOrEmail: 'juan@example.com', password: 'ChangedPass1!' });
  assert.equal((await member.get('/api/members/me')).status, 200);

  assert.equal((await admin.patch(`/api/admin/accounts/${state.memberUserId}/status`, { status: 'LOCKED' })).status, 200);
  const afterLock = await member.get('/api/members/me');
  assert.equal(afterLock.status, 401);
  assert.equal((await member.post('/api/auth/login', { usernameOrEmail: 'juan@example.com', password: 'ChangedPass1!' })).status, 403);
  await admin.patch(`/api/admin/accounts/${state.memberUserId}/status`, { status: 'ACTIVE' });
  assert.equal((await member.post('/api/auth/login', { usernameOrEmail: 'juan@example.com', password: 'ChangedPass1!' })).status, 200);
  const statusAudit = (await admin.get('/api/admin/audit-logs?action=ACCOUNT_STATUS_UPDATED')).data.data.filter((row) => row.entity_id === String(state.memberUserId));
  assert.equal(statusAudit.at(-1).old_values.account_status, 'ACTIVE');
  assert.equal(statusAudit.at(-1).new_values.account_status, 'LOCKED');

  assert.equal((await member.post('/api/auth/logout')).status, 200);
  assert.equal((await member.get('/api/auth/me')).data.user, null);
  const leaked = await pool.query(`SELECT COUNT(*)::int AS n FROM audit_logs WHERE details::text ILIKE '%password_hash%' OR old_values::text ILIKE '%password_hash%' OR new_values::text ILIKE '%$2b$%'`);
  assert.equal(leaked.rows[0].n, 0, 'no password hashes in audit logs');
});

// ----- Login security ------------------------------------------------------------

test('login lockout: third wrong password locks the account for 20 minutes everywhere', { skip }, async () => {
  const userId = await createLoginUser('lockme', 'lockme@acifac.local', 'LockPass1!');
  const accountKey = `user:${userId}`;
  const browser = new Client('10.0.2.1');

  // Attempts 1 and 2: the usual error, counted on the account.
  const first = await browser.post('/api/auth/login', { usernameOrEmail: 'lockme', password: 'Wrong-pass-1' });
  assert.equal(first.status, 401);
  assert.equal(first.data.code, 'INVALID_CREDENTIALS');
  assert.equal(first.data.message, 'Invalid email, mobile number or password.');
  assert.equal(first.data.attemptsRemaining, 2);
  // The same account under another sign-in name shares the count.
  const second = await new Client('10.0.2.2').post('/api/auth/login', { usernameOrEmail: 'LOCKME@acifac.local', password: 'Wrong-pass-2' });
  assert.equal(second.status, 401);
  assert.equal(second.data.attemptsRemaining, 1);
  assert.equal((await pool.query('SELECT failed_attempts FROM login_throttles WHERE throttle_key = $1', [accountKey])).rows[0].failed_attempts, 2);

  // Attempt 3: locked for 20 minutes.
  const third = await browser.post('/api/auth/login', { usernameOrEmail: 'lockme', password: 'Wrong-pass-3' });
  assert.equal(third.status, 429);
  assert.equal(third.data.code, 'LOGIN_LOCKED');
  assert.equal(third.data.message, 'Too many failed login attempts. Please try again in 20 minutes.');
  assert.ok(third.data.retryAfterSeconds > 1190 && third.data.retryAfterSeconds <= 1200, String(third.data.retryAfterSeconds));
  assert.equal(third.headers.get('retry-after'), String(third.data.retryAfterSeconds));
  const stored = await pool.query(`SELECT locked_until > NOW() + INTERVAL '19 minutes' AS locked FROM login_throttles WHERE throttle_key = $1`, [accountKey]);
  assert.equal(stored.rows[0].locked, true);

  // During the lock the correct password is refused: same browser, a fresh
  // browser (refresh / other tab / other browser) and a bare API call alike.
  for (const client of [browser, new Client('10.0.2.3'), new Client('10.0.2.4')]) {
    const blocked = await client.post('/api/auth/login', { usernameOrEmail: 'lockme', password: 'LockPass1!' });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.data.code, 'LOGIN_LOCKED');
    assert.ok(blocked.data.retryAfterSeconds <= third.data.retryAfterSeconds);
    assert.equal(client.cookies.has('session_token'), false, 'no session while locked');
  }
  const bare = await fetch(`${baseUrl}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-Forwarded-For': '10.0.2.5' }, body: JSON.stringify({ usernameOrEmail: 'lockme', password: 'LockPass1!' }) });
  assert.equal(bare.status, 429);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM sessions WHERE user_id = $1', [userId])).rows[0].n, 0);

  // The lock ends after 20 minutes (simulated): sign-in works and the count resets.
  await pool.query(`UPDATE login_throttles SET locked_until = NOW() - INTERVAL '1 second' WHERE throttle_key = $1`, [accountKey]);
  const after = await browser.post('/api/auth/login', { usernameOrEmail: 'lockme', password: 'LockPass1!' });
  assert.equal(after.status, 200, JSON.stringify(after.data));
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM login_throttles WHERE throttle_key = $1', [accountKey])).rows[0].n, 0, 'success clears the count');
  const fresh = await new Client('10.0.2.6').post('/api/auth/login', { usernameOrEmail: 'lockme', password: 'Wrong-pass-4' });
  assert.equal(fresh.data.attemptsRemaining, 2, 'full allowance after a successful sign-in');

  const audit = await pool.query(`SELECT action FROM audit_logs WHERE user_id = $1 OR entity_id = $2`, [userId, String(userId)]);
  const actions = audit.rows.map((row) => row.action);
  for (const action of ['LOGIN_FAILURE', 'LOGIN_LOCKED', 'LOGIN_BLOCKED', 'LOGIN']) assert.ok(actions.includes(action), action);
  const leaked = await pool.query(`SELECT COUNT(*)::int AS n FROM audit_logs WHERE details::text LIKE '%LockPass1!%' OR details::text LIKE '%Wrong-pass%'`);
  assert.equal(leaked.rows[0].n, 0, 'passwords are never logged');
});

test('login lockout: unknown names lock the same way, and each address has a limit', { skip }, async () => {
  const guesser = new Client('10.0.3.1');
  const replies = [];
  for (let attempt = 0; attempt < 3; attempt += 1) replies.push(await guesser.post('/api/auth/login', { usernameOrEmail: 'no-such-user', password: 'Wrong-pass-1' }));
  assert.deepEqual(replies.map((reply) => reply.status), [401, 401, 429], 'identical to a real account');
  assert.deepEqual(replies.slice(0, 2).map((reply) => reply.data.attemptsRemaining), [2, 1]);
  assert.equal(replies[2].data.code, 'LOGIN_LOCKED');

  // Password spraying: many names from one address (LOGIN_IP_MAX_FAILURES=6 here).
  const sprayer = new Client('10.0.3.2');
  const statuses = [];
  for (let attempt = 0; attempt < 6; attempt += 1) statuses.push((await sprayer.post('/api/auth/login', { usernameOrEmail: `spray-${attempt}`, password: 'Wrong-pass-1' })).status);
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
  const lockedAddress = await sprayer.post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'AdminPass1!' });
  assert.equal(lockedAddress.status, 429, 'even a correct password from the locked address');
  assert.equal((await new Client('10.0.3.3').post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'AdminPass1!' })).status, 200, 'other addresses are unaffected');
});

test('password reset: emailed 6-digit code, limits, single use, sessions ended', { skip }, async () => {
  const userId = await createLoginUser('resetme', 'resetme@acifac.local', 'OldPass1!');
  const email = 'resetme@acifac.local';
  const seen = new Set();
  const browser = new Client('10.0.4.1');
  const signedIn = new Client('10.0.4.9');
  assert.equal((await signedIn.post('/api/auth/login', { usernameOrEmail: 'resetme', password: 'OldPass1!' })).status, 200);
  const allowRequest = () => pool.query(`UPDATE password_reset_codes SET created_at = created_at - INTERVAL '61 seconds'`);

  assert.equal((await browser.post('/api/auth/forgot-password', { email: 'not-an-email' })).status, 400);

  // Only an account's own email gets a code; any other address is told it is not registered.
  const known = await browser.post('/api/auth/forgot-password', { email: 'ResetMe@acifac.local' });
  const unknown = await new Client('10.0.4.2').post('/api/auth/forgot-password', { email: 'ghost@acifac.local' });
  assert.equal(known.status, 200);
  assert.equal(known.data.message, 'A verification code was sent to r•••@acifac.local.');
  assert.equal(known.data.resendAvailableInSeconds, 60);
  assert.deepEqual([unknown.status, unknown.data.code], [404, 'RESET_ADDRESS_NOT_FOUND']);
  assert.equal(unknown.data.message, 'This email is not registered to any ACIFAC account. Use the email on your account or in your member information.');
  const { code: firstCode, mail } = await nextResetCode(email, seen);
  assert.match(firstCode, /^\d{6}$/);
  assert.match(mail.text, /Your verification code is:/);
  assert.match(mail.text, /This code expires in 10 minutes\./);
  assert.ok(!/https?:\/\//.test(mail.text) && !mail.html.includes('href'), 'no link, code only');
  assert.ok(!sentEmails.some((entry) => entry.to === 'ghost@acifac.local'), 'nothing is sent to unknown addresses');
  const rows = await pool.query('SELECT code_hash FROM password_reset_codes WHERE user_id = $1', [userId]);
  assert.ok(rows.rows[0].code_hash.startsWith('$2') && !rows.rows[0].code_hash.includes(firstCode), 'only a bcrypt hash is stored');

  // Resend cooldown for a code that was sent; a refused address has none to wait for.
  const tooSoon = await browser.post('/api/auth/forgot-password', { email });
  assert.equal(tooSoon.status, 429);
  assert.equal(tooSoon.data.code, 'RESET_CODE_COOLDOWN');
  assert.ok(tooSoon.data.retryAfterSeconds > 0 && tooSoon.data.retryAfterSeconds <= 60);
  assert.equal((await new Client('10.0.4.2').post('/api/auth/forgot-password', { email: 'ghost@acifac.local' })).data.code, 'RESET_ADDRESS_NOT_FOUND');

  // Wrong, malformed and unknown-address codes.
  const wrongCode = firstCode === '000000' ? '000001' : '000000';
  const wrong = await browser.post('/api/auth/verify-reset-code', { email, code: wrongCode });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.data.message, 'Invalid verification code.');
  assert.equal((await browser.post('/api/auth/verify-reset-code', { email, code: '12ab56' })).data.code, 'RESET_CODE_INVALID');
  assert.equal((await browser.post('/api/auth/verify-reset-code', { email: 'ghost@acifac.local', code: firstCode })).data.code, 'RESET_CODE_INVALID');

  // Expired code.
  await pool.query(`UPDATE password_reset_codes SET expires_at = NOW() - INTERVAL '1 second' WHERE user_id = $1`, [userId]);
  const expired = await browser.post('/api/auth/verify-reset-code', { email, code: firstCode });
  assert.equal(expired.status, 400);
  assert.equal(expired.data.code, 'RESET_CODE_EXPIRED');
  assert.equal(expired.data.message, 'This verification code has expired. Please request a new code.');

  // A new code replaces the old one; five wrong guesses cancel it.
  await allowRequest();
  assert.equal((await browser.post('/api/auth/forgot-password', { email })).status, 200);
  const { code: secondCode } = await nextResetCode(email, seen);
  assert.equal((await browser.post('/api/auth/verify-reset-code', { email, code: firstCode === secondCode ? wrongCode : firstCode })).data.code, 'RESET_CODE_INVALID', 'old code no longer works');
  const guesses = [];
  const badGuess = secondCode === '999999' ? '999998' : '999999';
  for (let attempt = 0; attempt < 4; attempt += 1) guesses.push(await browser.post('/api/auth/verify-reset-code', { email, code: badGuess }));
  assert.deepEqual(guesses.map((guess) => guess.status), [400, 400, 400, 429]);
  assert.equal(guesses.at(-1).data.code, 'RESET_CODE_LOCKED');
  assert.equal((await browser.post('/api/auth/verify-reset-code', { email, code: secondCode })).data.code, 'RESET_CODE_LOCKED', 'the right code is refused after too many attempts');

  // Correct code: an httpOnly grant cookie for the auth routes, nothing in the body.
  await allowRequest();
  assert.equal((await browser.post('/api/auth/forgot-password', { email })).status, 200);
  const { code } = await nextResetCode(email, seen);
  const verified = await browser.post('/api/auth/verify-reset-code', { email, code });
  assert.equal(verified.status, 200, JSON.stringify(verified.data));
  const grantCookie = verified.headers.getSetCookie().find((header) => header.startsWith('password_reset_grant='));
  assert.match(grantCookie, /HttpOnly/i);
  assert.match(grantCookie, /Path=\/api\/auth/);
  const grant = browser.cookies.get('password_reset_grant');
  assert.ok(grant && !JSON.stringify(verified.data).includes(grant));
  assert.equal((await browser.post('/api/auth/verify-reset-code', { email, code })).data.code, 'RESET_CODE_USED');

  // New password rules.
  const mismatch = await browser.post('/api/auth/reset-password', { newPassword: 'NewPass1!', confirmPassword: 'NewPass2!' });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.data.message, 'Passwords do not match.');
  assert.match((await browser.post('/api/auth/reset-password', { newPassword: 'short', confirmPassword: 'short' })).data.message, /at least 8 characters/);
  assert.match((await browser.post('/api/auth/reset-password', { newPassword: 'OldPass1!', confirmPassword: 'OldPass1!' })).data.message, /different from your current password/);
  const noGrant = await new Client('10.0.4.3').post('/api/auth/reset-password', { newPassword: 'NewPass1!', confirmPassword: 'NewPass1!' });
  assert.equal(noGrant.data.code, 'RESET_SESSION_EXPIRED');

  // Lock the account first: a completed reset also lifts the lockout.
  for (let attempt = 0; attempt < 3; attempt += 1) await new Client('10.0.4.4').post('/api/auth/login', { usernameOrEmail: 'resetme', password: 'Wrong-pass-1' });
  const reset = await browser.post('/api/auth/reset-password', { newPassword: 'NewPass1!', confirmPassword: 'NewPass1!' });
  assert.equal(reset.status, 200, JSON.stringify(reset.data));
  assert.equal(reset.data.message, 'Password reset successful.');
  assert.equal(browser.cookies.has('password_reset_grant'), false, 'grant cookie cleared');

  // Single use: neither the code nor the grant works again.
  assert.equal((await browser.post('/api/auth/verify-reset-code', { email, code })).data.code, 'RESET_CODE_USED');
  const replay = await fetch(`${baseUrl}/api/auth/reset-password`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', Cookie: `password_reset_grant=${grant}` }, body: JSON.stringify({ newPassword: 'Other1pass!', confirmPassword: 'Other1pass!' }) });
  assert.equal((await replay.json()).code, 'RESET_SESSION_EXPIRED');

  // Old sessions are ended; the new password works, the old one does not.
  assert.equal((await signedIn.get('/api/auth/me')).data.user, null);
  assert.equal((await new Client('10.0.4.5').post('/api/auth/login', { usernameOrEmail: 'resetme', password: 'OldPass1!' })).status, 401);
  assert.equal((await new Client('10.0.4.6').post('/api/auth/login', { usernameOrEmail: 'resetme', password: 'NewPass1!' })).status, 200);

  const audit = await pool.query('SELECT action, description, details, old_values, new_values FROM audit_logs WHERE user_id = $1 ORDER BY id', [userId]);
  const actions = audit.rows.map((row) => row.action);
  for (const action of ['PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_CODE_SENT', 'PASSWORD_RESET_CODE_FAILED', 'PASSWORD_RESET_CODE_VERIFIED', 'PASSWORD_RESET_COMPLETED']) assert.ok(actions.includes(action), action);
  const logged = JSON.stringify(audit.rows);
  for (const secret of [...seen, grant, 'NewPass1!']) assert.ok(!logged.includes(secret), 'codes, grants and passwords are never logged');
});

test('password reset: hourly limits per address and per device', { skip }, async () => {
  await createLoginUser('flood', 'flood@acifac.local', 'FloodPass1!');
  const client = new Client('10.0.5.1');
  const statuses = [];
  let last;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await pool.query(`UPDATE password_reset_codes SET created_at = created_at - INTERVAL '61 seconds' WHERE ip_address = '10.0.5.1'`);
    last = await client.post('/api/auth/forgot-password', { email: 'flood@acifac.local' });
    statuses.push(last.status);
  }
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
  // The refusal says when a code can be asked for again: when the oldest of
  // the 5 (now 5 x 61 s old) is an hour old.
  assert.equal(last.data.code, 'RESET_RATE_LIMITED');
  assert.ok(last.data.retryAfterSeconds > 3285 && last.data.retryAfterSeconds <= 3295, String(last.data.retryAfterSeconds));
  assert.equal(last.headers.get('retry-after'), String(last.data.retryAfterSeconds));
  assert.match(last.data.message, /Please try again in 55 minutes\.$/);
  assert.ok(Math.abs(Date.parse(last.data.retryAt) - (Date.now() + last.data.retryAfterSeconds * 1000)) < 5000);
  // Asking while refused does not use up anything: the wait stays the same.
  const again = await client.post('/api/auth/forgot-password', { email: 'flood@acifac.local' });
  assert.equal(again.status, 429);
  assert.ok(Math.abs(again.data.retryAfterSeconds - last.data.retryAfterSeconds) <= 2);

  // Refused addresses use up the device's allowance too (15 an hour), so the
  // form cannot be used to find out which addresses have accounts in bulk.
  const prober = new Client('10.0.5.2');
  const probes = [];
  let lastProbe;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    lastProbe = await prober.post('/api/auth/forgot-password', { email: `probe${attempt}@acifac.local` });
    probes.push(lastProbe.status);
  }
  assert.deepEqual(probes, [...Array(15).fill(404), 429]);
  // The device limit frees up when its oldest request is an hour old.
  assert.ok(lastProbe.data.retryAfterSeconds > 3500 && lastProbe.data.retryAfterSeconds <= 3600, String(lastProbe.data.retryAfterSeconds));
});

test('sessions: 20 minutes without activity locks the session until the password is entered again', { skip }, async () => {
  const userId = await createLoginUser('idleuser', 'idle@acifac.local', 'IdlePass1!');
  const browser = new Client('10.0.6.1');
  assert.equal((await browser.post('/api/auth/login', { usernameOrEmail: 'idleuser', password: 'IdlePass1!' })).status, 200);
  const token = browser.cookies.get('session_token');
  const { createHash } = await import('node:crypto');
  const digest = createHash('sha256').update(token).digest('hex');
  const setIdle = (minutes) => pool.query(`UPDATE sessions SET last_activity_at = NOW() - make_interval(mins => $2) WHERE token_digest = $1`, [digest, minutes]);
  const idleSeconds = async () => (await pool.query(`SELECT EXTRACT(EPOCH FROM NOW() - last_activity_at)::int AS s FROM sessions WHERE token_digest = $1`, [digest])).rows[0].s;
  const sessionRow = async () => (await pool.query('SELECT revoked_at, locked_at FROM sessions WHERE token_digest = $1', [digest])).rows[0];
  const audits = async (action) => (await pool.query(`SELECT COUNT(*)::int AS n FROM audit_logs WHERE action = $1 AND user_name_snapshot = 'idleuser'`, [action])).rows[0].n;

  const status = await browser.get('/api/auth/session');
  assert.equal(status.status, 200);
  assert.equal(status.data.idleTimeoutSeconds, 1200);
  assert.ok(status.data.idleExpiresInSeconds > 1190);

  // Background checks (passive) and the live-update stream do not count as activity.
  await setIdle(10);
  const passive = await browser.get('/api/auth/session', { headers: { 'X-Session-Activity': 'passive' } });
  assert.ok(passive.data.idleExpiresInSeconds <= 600 && passive.data.idleExpiresInSeconds > 590, String(passive.data.idleExpiresInSeconds));
  const stream = new AbortController();
  const events = await fetch(`${baseUrl}/api/events`, { headers: { Cookie: browser.cookie }, signal: stream.signal });
  assert.ok([200, 204].includes(events.status), String(events.status));
  stream.abort();
  assert.ok(await idleSeconds() >= 599, 'still idle');

  // Real requests do count, even at 19 minutes.
  await setIdle(19);
  assert.equal((await browser.get('/api/auth/me')).status, 200);
  assert.ok(await idleSeconds() < 5, 'activity recorded');

  // 20 minutes idle: every request is refused as locked, but the session and
  // its cookie stay, so the person can go on after entering the password.
  await setIdle(21);
  const locked = await browser.get('/api/notifications');
  assert.equal(locked.status, 401);
  assert.equal(locked.data.code, 'SESSION_LOCKED');
  assert.equal(locked.data.message, 'Your session was locked after 20 minutes without activity. Enter your password to continue.');
  assert.equal(browser.cookies.get('session_token'), token, 'cookie kept');
  assert.equal((await sessionRow()).revoked_at, null, 'not ended');
  assert.ok((await sessionRow()).locked_at, 'lock recorded');
  assert.equal(await audits('SESSION_LOCKED'), 1);

  // Nothing gets through while locked (the status check and changes included), and it is recorded once.
  for (const url of ['/api/auth/session', '/api/notifications', '/api/members']) assert.equal((await browser.get(url)).data.code, 'SESSION_LOCKED', url);
  assert.equal((await browser.patch('/api/auth/notification-preferences', { emailNotifications: false })).status, 401);
  assert.equal(await audits('SESSION_LOCKED'), 1, 'recorded once');

  // The page's sign-in check after a reload: 200, no user, and whose session it is (for the lock screen).
  const lockedMe = await browser.get('/api/auth/me');
  assert.equal(lockedMe.status, 200, 'locked is not an error on /me');
  assert.equal(lockedMe.data.user, null);
  assert.equal(lockedMe.data.code, 'SESSION_LOCKED');
  assert.deepEqual(lockedMe.data.locked, { username: 'idleuser', display_name: 'idleuser', idleTimeoutSeconds: 1200 });
  assert.equal(browser.cookies.get('session_token'), token, 'cookie kept on /me');

  // A wrong password keeps it locked and counts as a failed attempt, as at sign-in.
  const wrong = await browser.post('/api/auth/unlock', { password: 'WrongPass1!' });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.data.code, 'INVALID_PASSWORD');
  assert.equal(wrong.data.attemptsRemaining, 2);
  assert.equal((await browser.get('/api/notifications')).status, 401, 'still locked');

  // "Stay logged in" with the right password: the same session goes on, with a fresh 20 minutes.
  const unlocked = await browser.post('/api/auth/unlock', { password: 'IdlePass1!' });
  assert.equal(unlocked.status, 200);
  assert.equal(unlocked.data.idleExpiresInSeconds, 1200);
  assert.equal(browser.cookies.get('session_token'), token, 'same session');
  assert.equal((await sessionRow()).locked_at, null);
  assert.ok(await idleSeconds() < 5, 'activity recorded');
  assert.equal((await browser.get('/api/notifications')).status, 200);
  assert.equal((await browser.get('/api/auth/me')).data.user.username, 'idleuser');
  assert.equal(await audits('SESSION_UNLOCKED'), 1);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM login_throttles WHERE throttle_key = $1', [`user:${userId}`])).rows[0].n, 0, 'failed attempts cleared');

  // Three wrong passwords in a row lock sign-in for 20 minutes: here, and on the login page.
  await setIdle(21);
  assert.equal((await browser.get('/api/notifications')).data.code, 'SESSION_LOCKED');
  assert.equal((await browser.post('/api/auth/unlock', { password: 'WrongPass1!' })).data.attemptsRemaining, 2);
  assert.equal((await browser.post('/api/auth/unlock', { password: 'WrongPass1!' })).data.attemptsRemaining, 1);
  const third = await browser.post('/api/auth/unlock', { password: 'WrongPass1!' });
  assert.equal(third.status, 429);
  assert.equal(third.data.code, 'LOGIN_LOCKED');
  assert.ok(third.data.retryAfterSeconds > 1190, String(third.data.retryAfterSeconds));
  assert.equal((await browser.post('/api/auth/unlock', { password: 'IdlePass1!' })).status, 429, 'the right password waits for the lock too');
  assert.equal((await new Client('10.0.6.4').post('/api/auth/login', { usernameOrEmail: 'idleuser', password: 'IdlePass1!' })).status, 429, 'login page locked as well');
  assert.equal((await sessionRow()).revoked_at, null, 'still only locked');

  // Log out works on a locked session, and an ended session cannot be unlocked.
  assert.equal((await browser.post('/api/auth/logout')).status, 200);
  assert.ok((await sessionRow()).revoked_at, 'ended');
  assert.equal(browser.cookies.has('session_token'), false, 'cookie cleared');
  await pool.query('DELETE FROM login_throttles WHERE throttle_key = $1', [`user:${userId}`]);
  const stale = new Client('10.0.6.1');
  stale.cookies.set('session_token', token);
  const afterLogout = await stale.post('/api/auth/unlock', { password: 'IdlePass1!' });
  assert.equal(afterLogout.status, 401);
  assert.equal(afterLogout.data.code, 'SESSION_INVALID');
  assert.equal((await stale.get('/api/auth/me')).data.user, null);

  // A visit with no session at all is not an error either.
  const visitor = await new Client('10.0.6.3').get('/api/auth/me');
  assert.equal(visitor.status, 200);
  assert.equal(visitor.data.user, null);
  assert.equal(visitor.data.code, 'SESSION_INVALID');
});

test('password reset: members without a login email use the email on their member record', { skip }, async () => {
  const { hashPassword } = await import('../src/utils/password.js');
  const member = await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status, farm_area_ha, date_of_birth)
     VALUES ('ACIFAC-2026-900', 'Rosa', 'Reyes', 'rosa@example.com', '09170000900', 'Purok 9', '2026-01-15', 0, 'active', 1, '1990-01-01') RETURNING id`
  );
  await pool.query(
    `INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'rosa', NULL, $2, 'MEMBER', 'ACTIVE')`,
    [member.rows[0].id, await hashPassword('RosaPass1!')]
  );
  const browser = new Client('10.0.7.1');
  const textsBefore = sentTexts.length;
  assert.equal((await browser.post('/api/auth/forgot-password', { email: 'rosa@example.com' })).status, 200);
  const { code } = await nextResetCode('rosa@example.com');
  assert.equal((await browser.post('/api/auth/verify-reset-code', { email: 'rosa@example.com', code })).status, 200);
  assert.equal((await browser.post('/api/auth/reset-password', { newPassword: 'RosaNew1!', confirmPassword: 'RosaNew1!' })).status, 200);
  assert.equal((await new Client('10.0.7.2').post('/api/auth/login', { usernameOrEmail: 'ACIFAC-2026-900', password: 'RosaNew1!' })).status, 200, 'member number sign-in with the new password');
  assert.equal((await new Client('10.0.7.3').post('/api/auth/login', { usernameOrEmail: 'rosa@example.com', password: 'RosaNew1!' })).status, 200, 'the member information\'s email signs in');
  assert.equal((await new Client('10.0.7.4').post('/api/auth/login', { usernameOrEmail: '0917 000 0900', password: 'RosaNew1!' })).status, 200, 'and so does its mobile number');
  assert.equal(sentTexts.length, textsBefore, 'a code asked for by email is only emailed');
});

test('password reset: by mobile number, texted to the number on the member record', { skip }, async () => {
  const phoneBrowser = new Client('10.0.8.1');
  assert.equal((await phoneBrowser.post('/api/auth/forgot-password', { phone: '0917-000' })).status, 400);

  // Any format of the number works; a number on no account is told so.
  const known = await phoneBrowser.post('/api/auth/forgot-password', { phone: '+63 917 000 0900' });
  const unknown = await new Client('10.0.8.2').post('/api/auth/forgot-password', { phone: '09170000999' });
  assert.equal(known.status, 200, JSON.stringify(known.data));
  assert.equal(known.data.message, 'A verification code was texted to 0917 ••• 0900.');
  assert.deepEqual([unknown.status, unknown.data.code], [404, 'RESET_ADDRESS_NOT_FOUND']);
  assert.match(unknown.data.message, /This mobile number is not registered to any ACIFAC account/);
  const text = await waitForText((entry) => entry.recipients[0] === '+639170000900');
  const code = /code: (\d{6})\./.exec(text.message)[1];
  assert.equal(text.message, `ACIFAC password reset code: ${code}. It expires in 10 minutes. Do not share it. If you did not ask for it, ignore this text.\n- ACIFAC Administrator`);
  assert.ok(!sentTexts.some((entry) => entry.recipients[0] === '+639170000999'), 'nothing is texted to unknown numbers');
  assert.ok(!sentEmails.some((mail) => mail.to === 'rosa@example.com' && mail.text.includes(code)), 'a code asked for by number is only texted');

  assert.equal((await phoneBrowser.post('/api/auth/verify-reset-code', { email: 'rosa@example.com', code })).status, 400, 'the code belongs to the number, not the email');
  assert.equal((await phoneBrowser.post('/api/auth/verify-reset-code', { phone: '09170000900', code })).status, 200);
  assert.equal((await phoneBrowser.post('/api/auth/reset-password', { newPassword: 'RosaText1!', confirmPassword: 'RosaText1!' })).status, 200);
  assert.equal((await new Client('10.0.8.3').post('/api/auth/login', { usernameOrEmail: 'rosa', password: 'RosaText1!' })).status, 200);

  // A number shared by two accounts resets and signs in to neither: it could not say which.
  const { hashPassword } = await import('../src/utils/password.js');
  const sibling = await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status, farm_area_ha, date_of_birth)
     VALUES ('ACIFAC-2026-901', 'Ramon', 'Reyes', 'ramon@example.com', '0917 000 0900', 'Purok 9', '2026-01-15', 0, 'active', 1, '1988-01-01') RETURNING id`
  );
  await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'ramon', NULL, $2, 'MEMBER', 'ACTIVE')`, [sibling.rows[0].id, await hashPassword('RamonPass1!')]);
  await pool.query(`UPDATE password_reset_codes SET created_at = created_at - INTERVAL '61 seconds'`);
  const shared = await new Client('10.0.8.4').post('/api/auth/forgot-password', { phone: '09170000900' });
  const textsAfter = sentTexts.length;
  assert.deepEqual([shared.status, shared.data.code, shared.data.message], [409, 'RESET_ADDRESS_SHARED', 'This mobile number is on more than one account. Please use your email instead.']);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(sentTexts.length, textsAfter, 'nothing is texted to a shared number');
  assert.equal((await new Client('10.0.8.5').post('/api/auth/login', { usernameOrEmail: '09170000900', password: 'RosaText1!' })).status, 401);
  assert.equal((await new Client('10.0.8.6').post('/api/auth/login', { usernameOrEmail: 'ramon@example.com', password: 'RamonPass1!' })).status, 200, 'each still signs in with their email');

  // An account that is switched off gets no code either.
  await pool.query(`UPDATE users SET account_status = 'INACTIVE' WHERE username = 'ramon'`);
  const inactive = await new Client('10.0.8.7').post('/api/auth/forgot-password', { email: 'ramon@example.com' });
  assert.deepEqual([inactive.status, inactive.data.code], [403, 'RESET_ACCOUNT_INACTIVE']);
  await pool.query(`UPDATE users SET account_status = 'ACTIVE' WHERE username = 'ramon'`);
});

test('change password in settings: a code by text or email instead of the current password', { skip }, async () => {
  const { hashPassword } = await import('../src/utils/password.js');
  const created = await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status, farm_area_ha, date_of_birth)
     VALUES ('ACIFAC-2026-902', 'Lito', 'Cruz', 'lito@example.com', '0918-555-0902', 'Purok 2', '2026-01-15', 0, 'active', 1, '1985-01-01') RETURNING id`
  );
  await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'lito', NULL, $2, 'MEMBER', 'ACTIVE')`, [created.rows[0].id, await hashPassword('LitoPass1!')]);
  const lito = new Client('10.0.9.1');
  assert.equal((await lito.post('/api/auth/login', { usernameOrEmail: 'lito', password: 'LitoPass1!' })).status, 200);
  const me = (await lito.get('/api/auth/me')).data.user;
  assert.deepEqual([me.phone, me.sms_available, me.notification_email], ['0918-555-0902', true, 'lito@example.com']);

  // By text: the code goes to the number on the account, never one sent in the request.
  const texted = await lito.post('/api/auth/change-password/code', { channel: 'sms', phone: '09170000999' });
  assert.equal(texted.status, 200, JSON.stringify(texted.data));
  assert.equal(texted.data.sentTo, '0918 ••• 0902');
  const text = await waitForText((entry) => entry.recipients[0] === '+639185550902');
  const code = /code: (\d{6})\./.exec(text.message)[1];
  assert.equal((await lito.post('/api/auth/change-password/code', { channel: 'sms' })).data.code, 'RESET_CODE_COOLDOWN');

  assert.equal((await lito.post('/api/auth/change-password', { newPassword: 'LitoNew1!', confirmPassword: 'LitoNew1!' })).status, 400, 'a code or the current password is required');
  const wrong = await lito.post('/api/auth/change-password', { code: code === '000000' ? '111111' : '000000', newPassword: 'LitoNew1!', confirmPassword: 'LitoNew1!' });
  assert.deepEqual([wrong.status, wrong.data.code], [400, 'RESET_CODE_INVALID']);
  const same = await lito.post('/api/auth/change-password', { code, newPassword: 'LitoPass1!', confirmPassword: 'LitoPass1!' });
  assert.equal(same.status, 400, 'the new password must differ');
  const changed = await lito.post('/api/auth/change-password', { code, newPassword: 'LitoNew1!', confirmPassword: 'LitoNew1!' });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert.equal((await lito.get('/api/auth/me')).data.user, null, 'every session ends');
  assert.equal((await lito.post('/api/auth/login', { usernameOrEmail: 'lito', password: 'LitoNew1!' })).status, 200);

  // By email, to the member record's address. A used code does not work twice.
  await pool.query(`UPDATE password_reset_codes SET created_at = created_at - INTERVAL '61 seconds'`);
  const emailed = await lito.post('/api/auth/change-password/code', { channel: 'email' });
  assert.deepEqual([emailed.status, emailed.data.sentTo], [200, 'l•••@example.com']);
  const { code: emailCode } = await nextResetCode('lito@example.com');
  assert.equal((await lito.post('/api/auth/change-password', { code, newPassword: 'LitoNew2!', confirmPassword: 'LitoNew2!' })).data.code, 'RESET_CODE_INVALID', 'the texted code was replaced');
  assert.equal((await lito.post('/api/auth/change-password', { code: emailCode, newPassword: 'LitoNew2!', confirmPassword: 'LitoNew2!' })).status, 200);
  assert.equal((await new Client('10.0.9.2').post('/api/auth/login', { usernameOrEmail: 'lito', password: 'LitoNew2!' })).status, 200);

  const actions = (await pool.query(`SELECT action, details FROM audit_logs WHERE user_id = (SELECT id FROM users WHERE username = 'lito') ORDER BY id`)).rows;
  assert.deepEqual(actions.filter((row) => row.action === 'PASSWORD_CHANGED').map((row) => row.details.method), ['code', 'code']);
  assert.ok(actions.some((row) => row.action === 'PASSWORD_CHANGE_CODE_SENT' && row.details.channel === 'sms'));
});

test('attendance: activities, recording, duplicates, finalization, rates, cancellation and privacy', { skip }, async () => {
  const { hashPassword } = await import('../src/utils/password.js');
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const { canReceiveEvent } = await import('../src/services/events.js');
  const shift = (days) => new Date(Date.parse(`${todayDateOnly()}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
  const [today, yesterday, lastWeek, nextWeek] = [todayDateOnly(), shift(-1), shift(-7), shift(7)];

  // Ana and Ben are active members, Carla is inactive, Dan joined today.
  const addMember = async (number, first, last, status, since) => (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status)
     VALUES ($1, $2, $3, $4, '09170000000', 'Purok 3', $5, 0, $6) RETURNING id`,
    [number, first, last, `${first.toLowerCase()}.att@example.com`, since, status]
  )).rows[0].id;
  const ana = await addMember('ATT-001', 'Ana', 'Reyes', 'active', '2020-01-01');
  const ben = await addMember('ATT-002', 'Ben', 'Cruz', 'active', '2020-01-01');
  const carla = await addMember('ATT-003', 'Carla', 'Diaz', 'inactive', '2020-01-01');
  const dan = await addMember('ATT-004', 'Dan', 'Lim', 'active', today);
  await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'ana.att', NULL, $2, 'MEMBER', 'ACTIVE')`, [ana, await hashPassword('AnaPass1!')]);
  const office = new Client('10.0.10.1');
  const anaClient = new Client('10.0.10.2');
  assert.equal((await office.post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'AdminPass1!' })).status, 200);
  assert.equal((await anaClient.post('/api/auth/login', { usernameOrEmail: 'ana.att', password: 'AnaPass1!' })).status, 200);

  // Creating activities: required fields, the end after the start, nothing completed in the future.
  const meeting = { title: 'Monthly Meeting', category: 'meeting', activityDate: lastWeek, startTime: '08:00', endTime: '10:00', venue: 'ACIFAC Hall', organizer: 'Board of Directors' };
  const badTime = await office.post('/api/attendance/activities', { ...meeting, endTime: '07:30' });
  assert.deepEqual([badTime.status, badTime.data.message], [400, 'The end time must be later than the start time.']);
  assert.equal((await office.post('/api/attendance/activities', { ...meeting, title: '' })).status, 400);
  assert.equal((await office.post('/api/attendance/activities', { ...meeting, category: 'party' })).status, 400);
  assert.equal((await office.post('/api/attendance/activities', { ...meeting, activityDate: nextWeek, status: 'completed' })).status, 400);
  const created = await office.post('/api/attendance/activities', meeting);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const m1 = created.data.data.id;
  assert.deepEqual([created.data.data.status, created.data.data.final, created.data.data.categoryLabel], ['scheduled', false, 'Meeting']);
  // An upcoming activity is emailed to the members who must attend, those without a
  // login (Ben) included; sample addresses (@example.com) are skipped.
  await pool.query(`UPDATE members SET email = 'ben.cruz@acifac.ph' WHERE id = $1`, [ben]);
  const seminar = { ...meeting, title: 'Organic Farming Seminar', category: 'education_training', activityDate: nextWeek };
  const training = (await office.post('/api/attendance/activities', seminar)).data.data;
  const seminarMail = await waitForMail((sent) => sent.subject === 'ACIFAC activity: Organic Farming Seminar');
  assert.ok(seminarMail.bcc.includes('ben.cruz@acifac.ph'), JSON.stringify(seminarMail.bcc));
  assert.ok(!seminarMail.bcc.some((address) => /@example\.(com|net|org)$/i.test(address)), 'sample addresses are skipped');
  assert.match(seminarMail.text, /When: .+, 8:00 AM to 10:00 AM\nWhere: ACIFAC Hall\nOrganized by: Board of Directors/);
  assert.ok(!sentEmails.some((sent) => sent.subject === 'ACIFAC meeting: Monthly Meeting'), 'an activity recorded after its day is not emailed');

  // Recording: future activities wait for their day; only members on the activity date are listed.
  assert.equal((await office.request('PUT', `/api/attendance/activities/${training.id}/attendance`, { body: { records: [{ memberId: ana, status: 'present' }] } })).status, 400);
  const listed = await office.get(`/api/attendance/activities/${m1}/members?search=ATT-00`);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.data.map((row) => row.memberNumber).sort(), ['ATT-001', 'ATT-002', 'ATT-003']);
  assert.equal((await office.get(`/api/attendance/activities/${m1}/members?search=ana%20reyes`)).data.data.length, 1);

  const save = (id, records, reason) => office.request('PUT', `/api/attendance/activities/${id}/attendance`, { body: { records, reason } });
  const first = await save(m1, [{ memberId: ana, status: 'present', checkInTime: '08:05', remarks: 'Brought the minutes' }, { memberId: ben, status: 'late', checkInTime: '08:40' }]);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.deepEqual([first.data.data.added, first.data.data.updated], [2, 0]);

  // No duplicates: saving again changes nothing, the database refuses a second row, a payload cannot list a member twice.
  const again = await save(m1, [{ memberId: ana, status: 'present', checkInTime: '08:05', remarks: 'Brought the minutes' }, { memberId: ben, status: 'late', checkInTime: '08:40' }]);
  assert.deepEqual([again.data.data.added, again.data.data.updated, again.data.data.unchanged], [0, 0, 2]);
  const rowsFor = async (id) => (await pool.query('SELECT member_id, attendance_status, source FROM activity_attendance WHERE activity_id = $1', [id])).rows;
  assert.equal((await rowsFor(m1)).length, 2);
  await assert.rejects(pool.query(`INSERT INTO activity_attendance (activity_id, member_id, attendance_status) VALUES ($1, $2, 'absent')`, [m1, ana]), (error) => error.code === '23505');
  assert.equal((await save(m1, [{ memberId: ana, status: 'present' }, { memberId: ana, status: 'late' }])).status, 400);
  const notMember = await save(m1, [{ memberId: dan, status: 'present' }]);
  assert.deepEqual([notMember.status, notMember.data.message], [400, 'Dan Lim was not a member on the activity date.']);

  // Before finalization nobody is counted absent and nothing counts in the rate.
  let mine = (await anaClient.get('/api/members/me/attendance')).data.data;
  assert.deepEqual([mine.summary.eligible, mine.summary.rate, mine.pending, mine.history[0].final], [0, null, 1, false]);
  assert.equal((await office.get('/api/attendance/reports/participation?member=ATT-00')).data.data.length, 0);
  const changed = await save(m1, [{ memberId: ben, status: 'excused', remarks: 'Sick' }]);
  assert.equal(changed.data.data.updated, 1);

  // Finalizing records every unmarked active member absent; inactive members and later members are left out.
  const expectedAbsent = Number((await pool.query(
    `SELECT COUNT(*) FROM members m WHERE m.status = 'active' AND m.membership_date <= $2::date
       AND NOT EXISTS (SELECT 1 FROM activity_attendance r WHERE r.activity_id = $1 AND r.member_id = m.id)`, [m1, lastWeek])).rows[0].count);
  const details = (await office.get(`/api/attendance/activities/${m1}`)).data.data;
  assert.deepEqual([details.toMarkAbsent, details.canFinalize, details.recordable], [expectedAbsent, true, true]);
  const finalized = await office.post(`/api/attendance/activities/${m1}/finalize`);
  assert.equal(finalized.status, 200, JSON.stringify(finalized.data));
  assert.equal(finalized.data.data.markedAbsent, expectedAbsent);
  assert.deepEqual([finalized.data.data.activity.status, finalized.data.data.activity.final], ['completed', true]);
  const m1Rows = await rowsFor(m1);
  assert.equal(m1Rows.find((row) => row.member_id === ana).attendance_status, 'present');
  assert.equal(m1Rows.find((row) => row.member_id === ben).attendance_status, 'excused');
  assert.ok(!m1Rows.some((row) => row.member_id === carla || row.member_id === dan));
  assert.ok(m1Rows.filter((row) => row.source === 'finalization').every((row) => row.attendance_status === 'absent'));
  assert.equal((await office.post(`/api/attendance/activities/${m1}/finalize`)).status, 409);

  // Corrections after finalizing need a reason and keep the old value in the audit log.
  const noReason = await save(m1, [{ memberId: ben, status: 'present' }]);
  assert.equal(noReason.status, 400);
  assert.equal((await save(m1, [{ memberId: ben, status: 'present', remarks: 'Signed the logbook late' }], 'Logbook checked')).status, 200);
  const corrected = (await pool.query(`SELECT old_values, new_values, details FROM audit_logs WHERE action = 'ATTENDANCE_CORRECTED' ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.deepEqual([corrected.old_values.attendance_status, corrected.new_values.attendance_status, corrected.details.reason], ['excused', 'present', 'Logbook checked']);
  const history = (await office.get(`/api/attendance/activities/${m1}/history`)).data.data;
  assert.deepEqual(history.map((entry) => entry.action).slice(0, 2), ['ATTENDANCE_CORRECTED', 'ATTENDANCE_FINALIZED']);
  assert.deepEqual([history[0].from, history[0].to, history[0].reason], ['excused', 'present', 'Logbook checked']);
  assert.ok(history.some((entry) => entry.action === 'ATTENDANCE_UPDATED') && history.some((entry) => entry.action === 'ACTIVITY_CREATED'));
  // A finalized activity took place: it keeps its date and cannot be cancelled.
  assert.equal((await office.put(`/api/attendance/activities/${m1}`, { ...meeting, activityDate: shift(-8), status: 'completed' })).status, 400);
  assert.equal((await office.put(`/api/attendance/activities/${m1}`, { ...meeting, venue: 'Barangay Hall', status: 'completed' })).status, 200);
  assert.equal((await office.patch(`/api/attendance/activities/${m1}/cancel`, { reason: 'Mistake' })).status, 409);

  // A second meeting where Ana is excused, and a cancelled clean-up drive that never counts.
  const m2 = (await office.post('/api/attendance/activities', { ...meeting, title: 'Special Meeting', activityDate: yesterday })).data.data.id;
  assert.equal((await save(m2, [{ memberId: ana, status: 'excused', remarks: 'Out of town' }])).status, 200);
  assert.equal((await office.post(`/api/attendance/activities/${m2}/finalize`)).status, 200);
  const drive = (await office.post('/api/attendance/activities', { ...meeting, title: 'Canal Clean-up', category: 'community_development', activityDate: lastWeek })).data.data.id;
  assert.equal((await save(drive, [{ memberId: ana, status: 'present' }])).status, 200);
  assert.equal((await office.patch(`/api/attendance/activities/${drive}/cancel`, { reason: '' })).status, 400);
  const cancelled = await office.patch(`/api/attendance/activities/${drive}/cancel`, { reason: 'Heavy rain' });
  assert.deepEqual([cancelled.status, cancelled.data.data.status, cancelled.data.data.cancellationReason], [200, 'cancelled', 'Heavy rain']);
  assert.equal((await save(drive, [{ memberId: ben, status: 'present' }])).status, 409);
  assert.equal((await office.post(`/api/attendance/activities/${drive}/finalize`)).status, 409);

  // Ana: 2 eligible completed activities (the cancelled one is left out), 1 attended, 1 excused: 50%.
  mine = (await anaClient.get(`/api/members/me/attendance?memberId=${ben}`)).data.data;
  assert.equal(mine.member.id, ana, 'members only ever get their own records');
  assert.deepEqual([mine.summary.eligible, mine.summary.attended, mine.summary.present, mine.summary.excused, mine.summary.absent, mine.summary.rate], [2, 1, 1, 1, 0, 50]);
  assert.deepEqual(mine.byCategory.find((row) => row.category === 'meeting'), { category: 'meeting', label: 'Meeting', eligible: 2, attended: 1, present: 1, late: 0, absent: 0, excused: 1, rate: 50 });
  assert.equal(mine.byCategory.find((row) => row.category === 'community_development').rate, null, 'N/A without eligible activities');
  assert.equal(mine.mostRecent.title, 'Monthly Meeting');
  assert.deepEqual(mine.history.map((row) => row.title), ['Special Meeting', 'Monthly Meeting']);
  assert.deepEqual(mine.upcoming.map((row) => row.title), ['Organic Farming Seminar']);
  assert.equal(mine.history[0].recordedBy, undefined, 'members do not see who recorded it');
  assert.deepEqual((await office.get(`/api/attendance/members/${ana}`)).data.data.summary, mine.summary);
  assert.equal((await office.get(`/api/attendance/members/${dan}`)).data.data.summary.rate, null);

  // Reports: participation per member, history with filters, and the dashboard from the saved records.
  const report = (await office.get('/api/attendance/reports/participation?member=ATT-00')).data;
  assert.deepEqual(report.data.map((row) => [row.memberNumber, row.eligible, row.attended, row.excused, row.absent, row.rate]), [
    ['ATT-002', 2, 1, 0, 1, 50],
    ['ATT-001', 2, 1, 1, 0, 50],
  ]);
  assert.deepEqual((await office.get('/api/attendance/reports/participation?member=ATT-00&status=excused')).data.data.map((row) => row.memberNumber), ['ATT-001']);
  assert.deepEqual((await office.get(`/api/attendance/reports/participation?member=ATT-00&category=education_training`)).data.data, []);
  const records = (await office.get('/api/attendance/records?member=ATT-001')).data;
  assert.deepEqual(records.data.map((row) => [row.title, row.status]), [['Special Meeting', 'excused'], ['Monthly Meeting', 'present']]);
  assert.deepEqual([records.summary.present, records.summary.excused, records.summary.total], [1, 1, 2]);
  assert.equal((await office.get('/api/attendance/records?member=ATT-00&status=absent')).data.data.length, 1);

  const dashboard = (await office.get(`/api/attendance/dashboard?from=${shift(-30)}&to=${shift(30)}`)).data.data;
  const perActivity = (await pool.query(
    `SELECT 100.0 * COUNT(*) FILTER (WHERE attendance_status IN ('present', 'late')) / COUNT(*) AS rate FROM activity_attendance WHERE activity_id = ANY($1::int[]) GROUP BY activity_id`, [[m1, m2]])).rows;
  const entries = Number((await pool.query('SELECT COUNT(*) FROM activity_attendance WHERE activity_id = ANY($1::int[])', [[m1, m2]])).rows[0].count);
  assert.deepEqual(
    [dashboard.summary.scheduled, dashboard.summary.completed, dashboard.summary.cancelled, dashboard.summary.upcoming, dashboard.summary.attendanceEntries, dashboard.summary.membersParticipated, dashboard.summary.needsFinalizing],
    [1, 2, 1, 1, entries, 2, 0]
  );
  const meanRate = perActivity.reduce((sum, row) => sum + Number(row.rate), 0) / perActivity.length;
  assert.ok(Math.abs(dashboard.summary.averageRate - meanRate) <= 0.05, `average of each finalized activity's rate: ${dashboard.summary.averageRate} vs ${meanRate}`);
  assert.deepEqual(dashboard.upcoming.map((row) => row.title), ['Organic Farming Seminar']);
  const list = (await office.get('/api/attendance/activities?category=meeting&status=completed')).data;
  assert.deepEqual(list.data.map((row) => row.title), ['Special Meeting', 'Monthly Meeting']);
  assert.equal(list.data[1].venue, 'Barangay Hall');

  // Cancelling from the edit form needs a reason; a cancelled activity can be scheduled again.
  assert.equal((await office.put(`/api/attendance/activities/${training.id}`, { ...seminar, status: 'cancelled' })).status, 400);
  assert.equal((await office.put(`/api/attendance/activities/${training.id}`, { ...seminar, status: 'cancelled', cancellationReason: 'Speaker unavailable' })).data.data.status, 'cancelled');
  const restored = await office.put(`/api/attendance/activities/${training.id}`, { ...seminar, status: 'scheduled' });
  assert.deepEqual([restored.data.data.status, restored.data.data.cancelledAt], ['scheduled', null]);

  // Members cannot reach the office endpoints, another member's records, or change their own.
  for (const url of ['/api/attendance/dashboard', '/api/attendance/activities', `/api/attendance/activities/${m1}`, `/api/attendance/activities/${m1}/members`, '/api/attendance/records', '/api/attendance/reports/participation', `/api/attendance/members/${ben}`]) {
    assert.equal((await anaClient.get(url)).status, 403, url);
  }
  assert.equal((await anaClient.request('PUT', `/api/attendance/activities/${m1}/attendance`, { body: { records: [{ memberId: ana, status: 'present' }] } })).status, 403);
  assert.equal((await anaClient.post(`/api/attendance/activities/${m2}/finalize`)).status, 403);
  assert.equal((await anaClient.post('/api/attendance/activities', meeting)).status, 403);
  assert.equal((await new Client('10.0.10.3').get('/api/members/me/attendance')).status, 401);
  assert.equal((await office.get('/api/members/me/attendance')).status, 403, 'the office reads a member through /api/attendance/members/:id');
  // Live updates: a member hears about their own attendance rows only.
  const anaUser = { role: 'MEMBER', member_id: ana, user_id: 1 };
  assert.equal(canReceiveEvent(anaUser, { table: 'activity_attendance', memberId: ana }), true);
  assert.equal(canReceiveEvent(anaUser, { table: 'activity_attendance', memberId: ben }), false);
  assert.equal(canReceiveEvent(anaUser, { table: 'activities' }), true);
});

test('attendance: an activity mandatory for selected members only', { skip }, async () => {
  const { hashPassword } = await import('../src/utils/password.js');
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const shift = (days) => new Date(Date.parse(`${todayDateOnly()}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
  const addMember = async (number, first) => (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status)
     VALUES ($1, $2, 'Selected', $3, '09170000000', 'Purok 3', '2020-01-01', 0, 'active') RETURNING id`,
    [number, first, `${first.toLowerCase()}.sel@example.com`]
  )).rows[0].id;
  const [eva, fe, gil] = [await addMember('SEL-001', 'Eva'), await addMember('SEL-002', 'Fe'), await addMember('SEL-003', 'Gil')];
  await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'gil.sel', NULL, $2, 'MEMBER', 'ACTIVE')`, [gil, await hashPassword('GilPass1!')]);
  const office = new Client('10.0.11.1');
  const gilClient = new Client('10.0.11.2');
  assert.equal((await office.post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'AdminPass1!' })).status, 200);
  assert.equal((await gilClient.post('/api/auth/login', { usernameOrEmail: 'gil.sel', password: 'GilPass1!' })).status, 200);

  const training = { title: 'Officers Training', category: 'education_training', activityDate: shift(-2), startTime: '08:00', endTime: '10:00', venue: 'ACIFAC Hall', attendeeScope: 'selected' };
  const none = await office.post('/api/attendance/activities', { ...training, memberIds: [] });
  assert.deepEqual([none.status, none.data.message], [400, 'Choose at least one member who must attend.']);
  assert.equal((await office.post('/api/attendance/activities', { ...training, memberIds: [eva, 999999] })).status, 400);
  const created = await office.post('/api/attendance/activities', { ...training, memberIds: [eva, fe, eva] });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.data.id;
  assert.deepEqual([created.data.data.attendeeScope, created.data.data.inviteeCount], ['selected', 2]);

  // Only the chosen members are listed, counted and can be recorded.
  const details = (await office.get(`/api/attendance/activities/${id}`)).data.data;
  assert.deepEqual([details.members, details.toMarkAbsent, details.invitees.map((member) => member.id).sort()], [2, 2, [eva, fe].sort()]);
  assert.deepEqual((await office.get(`/api/attendance/activities/${id}/members`)).data.data.map((row) => row.memberId).sort(), [eva, fe].sort());
  const save = (records) => office.request('PUT', `/api/attendance/activities/${id}/attendance`, { body: { records } });
  const outsider = await save([{ memberId: gil, status: 'present' }]);
  assert.deepEqual([outsider.status, outsider.data.message], [400, 'Gil Selected is not one of the members who must attend this activity.']);
  assert.equal((await save([{ memberId: eva, status: 'present' }])).status, 200);

  // Finalizing marks only the chosen members absent; who must attend then stays.
  const finalized = await office.post(`/api/attendance/activities/${id}/finalize`);
  assert.equal(finalized.data.data.markedAbsent, 1);
  const rows = (await pool.query('SELECT member_id, attendance_status FROM activity_attendance WHERE activity_id = $1 ORDER BY member_id', [id])).rows;
  assert.deepEqual(rows.map((row) => [row.member_id, row.attendance_status]), [[eva, 'present'], [fe, 'absent']]);
  assert.equal((await office.put(`/api/attendance/activities/${id}`, { ...training, status: 'completed', memberIds: [eva, gil] })).status, 400);
  assert.equal((await office.put(`/api/attendance/activities/${id}`, { ...training, status: 'completed', attendeeScope: 'all' })).status, 400);
  assert.equal((await office.put(`/api/attendance/activities/${id}`, { ...training, status: 'completed', venue: 'Barangay Hall' })).status, 200);

  // A member sees an upcoming activity for selected members only when chosen.
  const future = { ...training, title: 'Board Planning', activityDate: shift(5), memberIds: [eva] };
  const planning = (await office.post('/api/attendance/activities', future)).data.data.id;
  const upcomingTitles = async () => (await gilClient.get('/api/members/me/attendance')).data.data.upcoming.map((activity) => activity.title);
  assert.ok(!(await upcomingTitles()).includes('Board Planning'));
  assert.equal((await office.put(`/api/attendance/activities/${planning}`, { ...future, memberIds: [eva, gil] })).status, 200);
  assert.ok((await upcomingTitles()).includes('Board Planning'));
  // Back to all members: the chosen list is dropped.
  assert.equal((await office.put(`/api/attendance/activities/${planning}`, { ...future, attendeeScope: 'all', memberIds: undefined })).status, 200);
  assert.equal(Number((await pool.query('SELECT COUNT(*) FROM activity_invitees WHERE activity_id = $1', [planning])).rows[0].count), 0);
});

test('loans: restructuring after 80% paid deducts the balance from a new loan and stays in the credit history', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const { refreshLoanStatuses } = await import('../src/services/loanService.js');
  const today = todayDateOnly();
  const plus = (date, days) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const approved = plus(today, -100);
  // PHP 12,000 at 2.5% over 6 months, approved 100 days ago: three installments have fallen due.
  // A loan from before the single-payment policy, repaid monthly (those loans keep their schedules).
  const loanId = (await pool.query(
    `INSERT INTO loans (loan_number, member_id, member_name, loan_type, amount, balance, interest_rate, term, status, date_approved, due_date, monthly_payment, calculated_interest, total_repayment, repayment)
     VALUES ('L-RS-001', $1, 'Juan Dela Cruz', 'agricultural', 12000, 12300, 2.5, 6, 'active', $2, $3, 2050, 300, 12300, 'monthly') RETURNING id`,
    [state.memberId, approved, plus(approved, 182)]
  )).rows[0].id;
  await refreshLoanStatuses({ force: true });
  const before = (await admin.get(`/api/admin/loans/${loanId}`)).data;
  assert.equal(before.installments.length, 6);
  // The first installment is paid ten days late; the next two are left unpaid.
  const late = await admin.post(`/api/admin/loans/${loanId}/payments`, { amount: '2050', paymentDate: plus(before.installments[0].dueDate, 10) });
  assert.equal(late.status, 201, JSON.stringify(late.data));
  await refreshLoanStatuses({ force: true });
  const overdue = (await admin.get(`/api/admin/loans/${loanId}`)).data.loan;
  assert.deepEqual([overdue.status, overdue.balance, overdue.overdueInstallments], ['overdue', '10250.00', 2]);
  const juanBefore = (await admin.get('/api/admin/analytics?from=2000-01-01&to=2999-12-31')).data.memberAnalytics.find((row) => row.databaseId === state.memberId);
  const historyBefore = juanBefore.loanHistory.find((loan) => loan.id === loanId);
  assert.deepEqual([historyBefore.onTimePayments, historyBefore.latePayments, historyBefore.restructureCount], [0, 3, 0]);

  const url = `/api/admin/loans/${loanId}/restructure`;
  const valid = { amount: '50000', farmArea: '2', reason: 'Next cropping season' };
  // Admins only (the test member may already be signed out by the session tests).
  assert.ok([401, 403].includes((await member.post(url, valid)).status));
  assert.equal((await admin.post(url, { ...valid, amount: 'abc' })).status, 400);
  assert.equal((await admin.post(url, { ...valid, reason: '  ' })).status, 400);
  assert.equal((await admin.post(`/api/admin/loans/${state.loanId}/restructure`, valid)).status, 409, 'a fully paid loan has nothing to restructure');
  // Only PHP 2,050 of PHP 12,300 is paid: at least 80% (PHP 9,840) must be.
  const early = await admin.post(url, valid);
  assert.equal(early.status, 409);
  assert.match(early.data.message, /at least 80%.*PHP 7,790\.00 more/);

  // A part payment brings it to exactly 80%.
  const more = await admin.post(`/api/admin/loans/${loanId}/payments`, { amount: '7790', paymentDate: today });
  assert.equal(more.status, 201, JSON.stringify(more.data));
  assert.equal(more.data.payment.remainingBalance, '2460.00');
  assert.equal((await admin.post(url, { ...valid, amount: '150000' })).status, 400, 'at most PHP 50,000 a hectare');
  assert.equal((await admin.post(url, { ...valid, amount: '2000' })).status, 400, 'the new loan must cover what is still owed');

  const done = await admin.post(url, valid);
  assert.equal(done.status, 201, JSON.stringify(done.data));
  // PHP 2,460 still owed is deducted from the new PHP 50,000 loan: PHP 47,540 is released.
  assert.deepEqual(
    [done.data.restructuring.kind, done.data.restructuring.balance_carried, done.data.restructuring.amount_paid_before, done.data.restructuring.total_before, done.data.restructuring.net_proceeds],
    ['renewal', '2460.00', '9840.00', '12300.00', '47540.00']
  );
  const previous = done.data.previousLoan;
  assert.deepEqual([previous.status, previous.balance, previous.totalPaid, previous.restructureCount, previous.lastRestructuredOn], ['paid', '0.00', '12300.00', 1, today]);
  const created = done.data.loan;
  assert.deepEqual(
    [created.amount, created.totalAmount, created.totalInterest, created.balance, created.term, created.repayment, created.renewedFromLoan, created.renewalDeduction, created.netProceeds, created.restructureCount],
    ['50000.00', '57500.00', '7500.00', '57500.00', 6, 'single', 'L-RS-001', '2460.00', '47540.00', 0]
  );
  const dueDays = (Date.parse(created.dueDate) - Date.parse(today)) / 86400000;
  assert.ok(dueDays >= 181 && dueDays <= 186, String(dueDays));
  const detail = (await admin.get(`/api/admin/loans/${loanId}`)).data;
  // Who recorded it is shown by name (the username only when the account has none).
  const recorderName = (await pool.query(`SELECT COALESCE(NULLIF(BTRIM(full_name), ''), username) AS name FROM users WHERE username = 'testadmin'`)).rows[0].name;
  assert.deepEqual(detail.restructurings.map((row) => [row.kind, row.reason, row.newLoanNumber, row.newLoanAmount, row.recordedBy]),
    [['renewal', 'Next cropping season', created.id, '50000.00', recorderName]]);
  // Payments are listed newest first: the deduction is the last one.
  assert.deepEqual([detail.payments[0].amount, detail.payments[0].remainingBalance], ['2460.00', '0.00']);
  assert.ok(detail.installments.every((row) => row.status === 'paid' || row.status === 'paid_late'));
  assert.equal((await admin.post(url, valid)).status, 409, 'the old loan is closed');

  // The member is told; the credit history keeps the late installments and counts the restructured loan.
  const told = (await pool.query(`SELECT message FROM notifications WHERE user_id = $1 AND type = 'loan_restructured'`, [state.memberUserId])).rows;
  // PHP 50,000 less the PHP 2,460 owed, less PHP 500 savings, PHP 1,000 Capital Build-Up and PHP 50 PCIC.
  assert.ok(told.length === 1 && told[0].message.includes('L-RS-001') && told[0].message.includes(created.id) && told[0].message.endsWith('you receive PHP 45,990.00 in cash.'), JSON.stringify(told));
  // The savings and the Capital Build-Up are on the member's records, linked to the new loan.
  const releasedLoan = (await pool.query(
    `SELECT l.cash_released, s.amount AS savings, s.payment_method, s.reference_number AS savings_ref, c.amount AS share, c.reference_number AS share_ref
     FROM loans l JOIN savings_transactions s ON s.id = l.savings_deduction_id JOIN share_contributions c ON c.id = l.capital_build_up_contribution_id
     WHERE l.loan_number = $1`, [created.id]
  )).rows[0];
  assert.deepEqual(releasedLoan, { cash_released: '45990.00', savings: '500.00', payment_method: 'Loan deduction', savings_ref: `${created.id}-SAV`, share: '1000.00', share_ref: `${created.id}-CBU` });
  // The Capital Build-Up belongs to the loan, so it is not deleted on its own.
  const cbuId = (await pool.query('SELECT capital_build_up_contribution_id AS id FROM loans WHERE loan_number = $1', [created.id])).rows[0].id;
  const keptForLoan = await admin.delete(`/api/members/${state.memberId}/share-contributions/${cbuId}`);
  assert.deepEqual([keptForLoan.status, keptForLoan.data.message], [409, `This contribution is the Capital Build-Up taken from loan ${created.id}, so it cannot be changed or deleted here.`]);
  const analytics = (await admin.get('/api/admin/analytics?from=2000-01-01&to=2999-12-31')).data;
  const juan = analytics.memberAnalytics.find((row) => row.databaseId === state.memberId);
  const history = juan.loanHistory.find((row) => row.id === loanId);
  assert.deepEqual([history.latePayments, history.restructureCount], [3, 1]);
  assert.deepEqual([juan.restructuredLoans, juan.restructurings], [juanBefore.restructuredLoans + 1, juanBefore.restructurings + 1]);
  assert.equal(juan.latePayments, juanBefore.latePayments, 'restructuring does not erase late payments');
  assert.equal(juan.overdueInstallments, juanBefore.overdueInstallments - 2);
  assert.ok(analytics.methodology.restructuredLoans);
  // Debt-to-capital was removed from the analytics.
  assert.ok(!('debtToCapitalRatio' in juan) && !('exposure' in juan) && !('savings' in juan) && !analytics.methodology.debtToCapital);
  const audit = (await pool.query(`SELECT new_values FROM audit_logs WHERE action = 'LOAN_RESTRUCTURED' AND entity_id = $1`, [String(loanId)])).rows;
  assert.equal(audit.length, 1);
  assert.deepEqual([audit[0].new_values.reason, audit[0].new_values.net_proceeds], ['Next cropping season', '47540.00']);

  // Clicking the member in the credit history: a suggestion from how they
  // repaid, with the same figures as the table (rule-based here: no AI key).
  const advice = await admin.post(`/api/admin/analytics/members/${state.memberId}/credit-advice`);
  assert.equal(advice.status, 200, JSON.stringify(advice.data));
  assert.equal(advice.data.source, 'rules');
  assert.ok(['lend', 'caution', 'do_not_lend', 'no_history'].includes(advice.data.verdict));
  assert.ok(advice.data.suggestion.length > 20);
  assert.deepEqual(
    [advice.data.facts.installments.due, advice.data.facts.installments.onTime, advice.data.facts.installments.late, advice.data.facts.installments.overdueNow, advice.data.facts.loans.restructured],
    [juan.installmentsDue, juan.onTimePayments, juan.latePayments, juan.overdueInstallments, juan.restructuredLoans]
  );
  assert.notEqual(advice.data.verdict, 'lend', 'late installments never get a plain "can lend"');
  assert.equal((await admin.post('/api/admin/analytics/members/999999/credit-advice')).status, 404);
  // Admins only (the member's session has ended by this test, hence 401 or 403).
  assert.ok([401, 403].includes((await member.post(`/api/admin/analytics/members/${state.memberId}/credit-advice`)).status));

  // A single-payment loan, past due, is paid in parts; once 80% is paid it is
  // restructured into a new loan (at most PHP 50,000 a hectare).
  const singleId = (await pool.query(
    `INSERT INTO loans (loan_number, member_id, member_name, loan_type, amount, balance, interest_rate, term, status, date_approved, due_date, monthly_payment, calculated_interest, total_repayment, repayment)
     VALUES ('L-RS-002', $1, 'Juan Dela Cruz', 'agricultural', 10000, 10250, 2.5, 6, 'active', $2, $3, 10250, 250, 10250, 'single') RETURNING id`,
    [state.memberId, plus(today, -200), plus(today, -17)]
  )).rows[0].id;
  await refreshLoanStatuses({ force: true });
  // Due 3 days ago: overdue, but within its 5-day grace period, so no late penalty yet
  // (the penalty has its own test below).
  await pool.query(`UPDATE loan_installments SET due_date = $2 WHERE loan_id = $1`, [singleId, plus(today, -3)]);
  await pool.query(`UPDATE loans SET due_date = $2 WHERE id = $1`, [singleId, plus(today, -3)]);
  await refreshLoanStatuses({ force: true });
  assert.equal((await admin.get(`/api/admin/loans/${singleId}`)).data.loan.status, 'overdue');
  assert.equal((await admin.get(`/api/admin/loans/${singleId}`)).data.loan.penaltyDue, '0.00');
  const half = await admin.post(`/api/admin/loans/${singleId}/payments`, { amount: '5000', paymentDate: today });
  assert.equal(half.status, 201, JSON.stringify(half.data));
  assert.equal(half.data.payment.remainingBalance, '5250.00');
  const singleUrl = `/api/admin/loans/${singleId}/restructure`;
  assert.equal((await admin.post(singleUrl, { amount: '20000', farmArea: '1', reason: 'Late harvest' })).status, 409, 'under 80% paid');
  assert.equal((await admin.post(`/api/admin/loans/${singleId}/payments`, { amount: '3200', paymentDate: today })).status, 201);
  assert.equal((await admin.post(singleUrl, { amount: '20000', farmArea: '0.3', reason: 'Late harvest' })).status, 400, '0.3 ha allows PHP 15,000');
  const single = await admin.post(singleUrl, { amount: '20000', farmArea: '1', reason: 'Late harvest' });
  assert.equal(single.status, 201, JSON.stringify(single.data));
  assert.deepEqual([single.data.restructuring.balance_carried, single.data.restructuring.net_proceeds, single.data.restructuring.overdue_installments], ['2050.00', '17950.00', 1]);
  assert.deepEqual([single.data.previousLoan.status, single.data.loan.totalAmount, single.data.loan.farmArea], ['paid', '23000.00', '1.00']);

  // The member's loan summary lists both restructured loans, the new ones, and every payment.
  const loanHistory = (await admin.get(`/api/admin/members/${state.memberId}/loan-history`)).data;
  const numbers = loanHistory.loans.map((row) => row.id);
  assert.ok(['L-RS-001', 'L-RS-002', created.id, single.data.loan.id].every((number) => numbers.includes(number)), JSON.stringify(numbers));
  assert.equal(loanHistory.summary.loans, loanHistory.loans.length);
  assert.equal(loanHistory.summary.restructurings, (await pool.query('SELECT COUNT(*)::int AS count FROM loan_restructurings r JOIN loans l ON l.id = r.loan_id WHERE l.member_id = $1', [state.memberId])).rows[0].count);
  assert.ok(loanHistory.payments.some((row) => row.loanNumber === 'L-RS-002' && row.amount === '2050.00'), 'the deduction is in the payment history');
  assert.equal((await admin.get('/api/admin/members/999999/loan-history')).status, 404);
});

test('members: the email is optional; members without one do not clash', { skip }, async () => {
  const noEmail = (first, phone) => memberForm({ first_name: first, last_name: 'Walang Email', email: '', phone, date_of_birth: '1990-02-02', share_capital: '0' });
  const first = await admin.request('POST', '/api/members', { form: await noEmail('Pedro', '09181111111') });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.data.email, null);
  const second = await admin.request('POST', '/api/members', { form: await noEmail('Pablo', '09182222222') });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  const badEmail = await admin.request('POST', '/api/members', { form: await memberForm({ first_name: 'Bad', last_name: 'Email', email: 'not-an-email', date_of_birth: '1991-03-03' }) });
  assert.equal(badEmail.status, 400, 'a typed email must still be valid');
  await pool.query('DELETE FROM members WHERE id = ANY($1::int[])', [[first.data.data.id, second.data.data.id]]);
});

test('organizational chart: positions with names and 2x2 pictures; the office adds positions', { skip }, async () => {
  // Fresh sessions: earlier tests sign the shared clients out.
  const admin = new Client('10.0.12.2');
  const member = new Client('10.0.12.3');
  assert.equal((await admin.post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'AdminPass1!' })).status, 200);
  assert.equal((await member.post('/api/auth/login', { usernameOrEmail: 'gil.sel', password: 'GilPass1!' })).status, 200);

  // The printed chart's positions are there from the start, all vacant.
  const start = await member.get('/api/org-chart');
  assert.equal(start.status, 200, JSON.stringify(start.data));
  assert.equal(start.data.entries.length, 30);
  assert.ok(start.data.entries.every((entry) => entry.name === '' && !entry.custom));
  const asSent = (entries) => entries.map(({ id, group, role, name }) => ({ id, group, role, name }));
  assert.equal((await member.request('PUT', '/api/org-chart', { body: { entries: asSent(start.data.entries) } })).status, 403);

  // Names, and a fourth director added to the board.
  const chair = start.data.entries.find((entry) => entry.group === 'bod' && entry.role === 'Chairperson');
  const edited = asSent(start.data.entries).map((entry) => (entry.id === chair.id ? { ...entry, name: 'Juan Dela Cruz' } : entry));
  edited.push({ group: 'bod', role: 'Director', name: 'Pedro Penduko' });
  const saved = await admin.request('PUT', '/api/org-chart', { body: { entries: edited } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.entries.length, 31);
  const added = saved.data.entries.find((entry) => entry.name === 'Pedro Penduko');
  assert.deepEqual([added.group, added.custom], ['bod', true]);
  assert.equal(saved.data.entries.find((entry) => entry.id === chair.id).name, 'Juan Dela Cruz');
  assert.equal((await admin.request('PUT', '/api/org-chart', { body: { entries: [...edited, { group: 'nowhere', role: 'X', name: '' }] } })).status, 400);
  // A printed position cannot be removed; an added one can.
  assert.equal((await admin.request('PUT', '/api/org-chart', { body: { entries: asSent(saved.data.entries).filter((entry) => entry.id !== chair.id) } })).status, 400);

  // The 2x2 picture: uploaded by the office, seen by everyone signed in.
  const form = new FormData();
  form.append('photo', new Blob([PNG], { type: 'image/png' }), '2x2.png');
  const uploaded = await admin.request('POST', `/api/org-chart/${chair.id}/photo`, { form });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
  assert.equal(uploaded.data.entries.find((entry) => entry.id === chair.id).hasPhoto, true);
  const picture = await member.request('GET', `/api/org-chart/${chair.id}/photo`, { raw: true });
  assert.equal(picture.status, 200);
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), PNG);
  const memberForm = new FormData();
  memberForm.append('photo', new Blob([PNG], { type: 'image/png' }), '2x2.png');
  assert.equal((await member.request('POST', `/api/org-chart/${chair.id}/photo`, { form: memberForm })).status, 403);
  assert.equal((await admin.request('DELETE', `/api/org-chart/${chair.id}/photo`)).status, 200);
  assert.equal((await member.request('GET', `/api/org-chart/${chair.id}/photo`, { raw: true })).status, 404);

  const removed = await admin.request('PUT', '/api/org-chart', { body: { entries: asSent(saved.data.entries).filter((entry) => entry.id !== added.id) } });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(removed.data.entries.length, 30);
  assert.deepEqual(removed.data.committees, []);

  // The office adds a committee of its own, with positions in it.
  const base = asSent(removed.data.entries);
  const committee = { key: 'c-audit2026', title: 'Credit Committee' };
  assert.equal((await member.request('PUT', '/api/org-chart', { body: { entries: base, committees: [committee] } })).status, 403);
  const withCommittee = await admin.request('PUT', '/api/org-chart', { body: {
    entries: [...base, { group: committee.key, role: 'Chairperson', name: 'Maria Clara' }, { group: committee.key, role: 'Member', name: '' }],
    committees: [committee],
  } });
  assert.equal(withCommittee.status, 200, JSON.stringify(withCommittee.data));
  assert.deepEqual(withCommittee.data.committees, [committee]);
  assert.deepEqual(withCommittee.data.entries.filter((entry) => entry.group === committee.key).map((entry) => [entry.role, entry.name, entry.custom]), [['Chairperson', 'Maria Clara', true], ['Member', '', true]]);
  assert.deepEqual((await member.get('/api/org-chart')).data.committees, [committee]);
  // Saving without committees keeps them; a position in an unknown committee, a bad key or a blank name is refused.
  const kept = await admin.request('PUT', '/api/org-chart', { body: { entries: asSent(withCommittee.data.entries) } });
  assert.equal(kept.status, 200, JSON.stringify(kept.data));
  assert.deepEqual(kept.data.committees, [committee]);
  assert.equal((await admin.request('PUT', '/api/org-chart', { body: { entries: [...base, { group: 'c-nowhere1', role: 'Chairperson', name: '' }], committees: [committee] } })).status, 400);
  assert.equal((await admin.request('PUT', '/api/org-chart', { body: { entries: base, committees: [{ key: 'Bad Key', title: 'X' }] } })).status, 400);
  assert.equal((await admin.request('PUT', '/api/org-chart', { body: { entries: base, committees: [{ key: 'c-blank001', title: '  ' }] } })).status, 400);
  // Renamed, then removed together with its positions.
  const renamed = await admin.request('PUT', '/api/org-chart', { body: { entries: asSent(kept.data.entries), committees: [{ ...committee, title: 'Credit & Collection Committee' }] } });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
  assert.equal(renamed.data.committees[0].title, 'Credit & Collection Committee');
  const gone = await admin.request('PUT', '/api/org-chart', { body: { entries: base, committees: [] } });
  assert.equal(gone.status, 200, JSON.stringify(gone.data));
  assert.deepEqual([gone.data.committees, gone.data.entries.length], [[], 30]);
  assert.equal((await new Client('10.0.12.1').get('/api/org-chart')).status, 401);
});

test('About page: mission and vision by the office; members see only the documents shown to them', { skip }, async () => {
  const admin = new Client('10.0.12.4');
  const member = new Client('10.0.12.5');
  assert.equal((await admin.post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'AdminPass1!' })).status, 200);
  assert.equal((await member.post('/api/auth/login', { usernameOrEmail: 'gil.sel', password: 'GilPass1!' })).status, 200);

  // The mission and vision on the office signs are there from the start.
  const start = await member.get('/api/about');
  assert.equal(start.status, 200, JSON.stringify(start.data));
  assert.equal(start.data.mission, 'Naglilingkod nang may katapatan at disiplina.\n\nServing with Loyalty and Discipline.');
  assert.equal(start.data.vision, 'Kooperatibang matatag, maunlad at maaasahan.\n\nStrong Cooperative, Progressive and Reliable.');
  assert.equal(start.data.coreValues, '');
  assert.equal((await member.request('PUT', '/api/about', { body: { mission: 'X' } })).status, 403);
  const saved = await admin.request('PUT', '/api/about', { body: { mission: '  Serve the farmers.  ', vision: 'A strong cooperative.\r\nFor all.', coreValues: 'Honesty\nUnity' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual([saved.data.mission, saved.data.vision, saved.data.coreValues], ['Serve the farmers.', 'A strong cooperative.\nFor all.', 'Honesty\nUnity']);
  assert.ok(saved.data.updatedBy);
  const read = await member.get('/api/about');
  assert.equal(read.data.mission, 'Serve the farmers.');
  assert.equal(read.data.updatedBy, null, 'who changed it is for the office');
  assert.equal((await admin.request('PUT', '/api/about', { body: { mission: 'x'.repeat(5001) } })).status, 400);

  const upload = async (name, shown) => {
    const form = new FormData();
    form.append('document', new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), `${name}.pdf`);
    form.append('category', 'Policy');
    if (shown !== undefined) form.append('shownToMembers', String(shown));
    const result = await admin.request('POST', '/api/legal-documents', { form });
    assert.equal(result.status, 201, JSON.stringify(result.data));
    return result.data.data;
  };
  const policy = await upload('loan-policy', true);
  const internal = await upload('audit-report');
  assert.deepEqual([policy.shownToMembers, internal.shownToMembers], [true, false]);

  const seen = await member.get('/api/legal-documents');
  assert.equal(seen.status, 200);
  assert.deepEqual(seen.data.data.map((document) => document.id), [policy.id]);
  assert.equal(seen.data.data[0].uploadedBy, undefined);
  assert.equal((await member.request('GET', `/api/legal-documents/${policy.id}/file`, { raw: true })).status, 200);
  assert.equal((await member.request('GET', `/api/legal-documents/${internal.id}/file`, { raw: true })).status, 404);
  assert.equal((await member.request('PATCH', `/api/legal-documents/${internal.id}`, { body: { shownToMembers: true } })).status, 403);
  assert.equal((await member.request('DELETE', `/api/legal-documents/${policy.id}`)).status, 403);
  const memberForm = new FormData();
  memberForm.append('document', new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), 'x.pdf');
  assert.equal((await member.request('POST', '/api/legal-documents', { form: memberForm })).status, 403);

  // The office shows the second one; then hides the first.
  const shown = await admin.request('PATCH', `/api/legal-documents/${internal.id}`, { body: { shownToMembers: true } });
  assert.equal(shown.status, 200, JSON.stringify(shown.data));
  assert.equal(shown.data.data.shownToMembers, true);
  assert.equal((await admin.request('PATCH', `/api/legal-documents/${policy.id}`, { body: { shownToMembers: false } })).status, 200);
  assert.deepEqual((await member.get('/api/legal-documents')).data.data.map((document) => document.id), [internal.id]);
  assert.equal((await admin.request('PATCH', `/api/legal-documents/${policy.id}`, { body: { category: 'Nowhere' } })).status, 400);
  assert.equal((await admin.get('/api/legal-documents')).data.data.length, 2);

  for (const document of [policy, internal]) assert.equal((await admin.request('DELETE', `/api/legal-documents/${document.id}`)).status, 200);

  // Others: a separate, searchable list (by title), not mixed with the legal documents.
  const other = async (name, shown) => {
    const form = new FormData();
    form.append('document', new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), `${name}.pdf`);
    form.append('section', 'others');
    form.append('shownToMembers', String(shown));
    const result = await admin.request('POST', '/api/legal-documents', { form });
    assert.equal(result.status, 201, JSON.stringify(result.data));
    assert.equal(result.data.data.section, 'others');
    return result.data.data;
  };
  const bylaws = await other('By-Laws', true);
  const articles = await other('Articles of Cooperation', true);
  const audit = await other('Audited Financial Statements 2022', false);
  assert.deepEqual((await admin.get('/api/legal-documents?section=others')).data.data.map((document) => document.name), ['Articles of Cooperation', 'Audited Financial Statements 2022', 'By-Laws']);
  assert.deepEqual((await member.get('/api/legal-documents?section=others')).data.data.map((document) => document.name), ['Articles of Cooperation', 'By-Laws']);
  assert.equal((await admin.get('/api/legal-documents')).data.data.length, 0, 'Others are not on the Legal Documents tab');
  assert.equal((await member.request('GET', `/api/legal-documents/${bylaws.id}/file`, { raw: true })).status, 200);
  for (const document of [bylaws, articles, audit]) assert.equal((await admin.request('DELETE', `/api/legal-documents/${document.id}`)).status, 200);
  assert.equal((await new Client('10.0.12.1').get('/api/about')).status, 401);
});

test('About page policies: the printed policies as text; the office adds, changes and removes them', { skip }, async () => {
  const admin = new Client('10.0.12.6');
  const member = new Client('10.0.12.7');
  assert.equal((await admin.post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'AdminPass1!' })).status, 200);
  assert.equal((await member.post('/api/auth/login', { usernameOrEmail: 'gil.sel', password: 'GilPass1!' })).status, 200);

  const start = await member.get('/api/policies');
  assert.equal(start.status, 200, JSON.stringify(start.data));
  assert.deepEqual(start.data.data.map((policy) => [policy.title, policy.items.length]), [['Membership Policy', 16], ['Board Meeting Policy', 12], ['Polisiya para sa Combined Harvester', 15], ['Polisiya sa Pagpapautang (ALERT-ARBOs)', 13]]);
  const loan = start.data.data[3];
  assert.ok(loan.intro.startsWith('Vision: Isang kooperatibang') && loan.intro.includes('\n\nMission: Makahiram'), loan.intro);
  assert.ok(loan.items[9].includes("limampu't isang libo"));
  assert.equal(start.data.data[0].intro, '');
  assert.equal(start.data.data[0].items[1], 'Magbayad ng membership fee na 300.00 pesos.');
  assert.equal(start.data.data[2].items[4], 'Hunos sa panahon ng tag-araw:\nMember: 100/9 with 5 commission\nNon-member: 100/10');
  assert.equal(start.data.data[0].updatedBy, undefined);

  assert.equal((await member.post('/api/policies', { title: 'X', items: ['Y'] })).status, 403);
  assert.equal((await admin.post('/api/policies', { title: '  ', items: ['Y'] })).status, 400);
  assert.equal((await admin.post('/api/policies', { title: 'Loan Policy', items: ['  ', ''] })).status, 400);
  const created = await admin.post('/api/policies', { title: ' Loan Policy ', intro: '  First line  \n\n\n\nSecond  ', items: ['  Up to 3x share capital. ', '', 'Line one\r\n  line two  '] });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.data.intro, 'First line\n\nSecond');
  assert.deepEqual([created.data.data.title, created.data.data.items], ['Loan Policy', ['Up to 3x share capital.', 'Line one\nline two']]);
  const id = created.data.data.id;

  assert.equal((await member.request('PUT', `/api/policies/${id}`, { body: { title: 'Loan Policy', items: ['Z'] } })).status, 403);
  const changed = await admin.request('PUT', `/api/policies/${id}`, { body: { title: 'Loan Policy', items: ['Up to 2x share capital.'] } });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert.deepEqual(changed.data.data.items, ['Up to 2x share capital.']);
  const list = (await member.get('/api/policies')).data.data;
  assert.equal(list.length, 5);
  assert.equal(list[4].title, 'Loan Policy', 'a new policy goes last');

  assert.equal((await member.request('DELETE', `/api/policies/${id}`)).status, 403);
  assert.equal((await admin.request('DELETE', `/api/policies/${id}`)).status, 200);
  assert.equal((await admin.request('DELETE', `/api/policies/${id}`)).status, 404);
  assert.equal((await member.get('/api/policies')).data.data.length, 4);
  assert.equal((await new Client('10.0.12.1').get('/api/policies')).status, 401);
});

test('loans: a 5-day grace period after the due date, then PHP 100 a day until paid in full', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const { refreshLoanStatuses } = await import('../src/services/loanService.js');
  const office = new Client('10.0.12.8');
  assert.equal((await office.post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'AdminPass1!' })).status, 200);
  const today = todayDateOnly();
  const plus = (days) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  await settleOpenLoans(state.memberId);
  // PHP 10,000 at 15%: PHP 11,500 in one payment. Made with a due date ahead, then moved.
  const loanId = (await pool.query(
    `INSERT INTO loans (loan_number, member_id, member_name, loan_type, amount, balance, interest_rate, term, status, date_approved, due_date, monthly_payment, calculated_interest, total_repayment, repayment)
     VALUES ('L-PEN-001', $1, 'Juan Dela Cruz', 'agricultural', 10000, 11500, 15, 6, 'active', $2, $3, 11500, 1500, 11500, 'single') RETURNING id`,
    [state.memberId, plus(-10), plus(170)]
  )).rows[0].id;
  await refreshLoanStatuses({ force: true });
  await pool.query(`UPDATE loans SET date_approved = $2 WHERE id = $1`, [loanId, plus(-200)]);
  const dueOn = async (days) => {
    await pool.query(`UPDATE loan_installments SET due_date = $2 WHERE loan_id = $1`, [loanId, plus(days)]);
    await pool.query(`UPDATE loans SET due_date = $2 WHERE id = $1`, [loanId, plus(days)]);
    await refreshLoanStatuses({ force: true });
    return (await office.get(`/api/admin/loans/${loanId}`)).data.loan;
  };
  const notes = async (type) => (await pool.query(`SELECT message FROM notifications WHERE user_id = $1 AND type = $2 AND entity_id = $3 ORDER BY id`, [state.memberUserId, type, String(loanId)])).rows.map((row) => row.message);

  // The last day of the grace period: overdue, no penalty yet; the member is told the day to pay by.
  const lastGraceDay = await dueOn(-5);
  assert.deepEqual(
    [lastGraceDay.status, lastGraceDay.penaltyPerDay, lastGraceDay.graceDays, lastGraceDay.graceEndsOn, lastGraceDay.penaltyDays, lastGraceDay.penaltyDue, lastGraceDay.amountDueNow],
    ['overdue', '100.00', 5, today, 0, '0.00', '11500.00']
  );
  const overdueNote = await notes('payment_overdue');
  assert.equal(overdueNote.length, 1);
  assert.match(overdueNote[0], /^Loan L-PEN-001 \(PHP 11,500\.00\) is overdue\. Pay by \w+ \d+, \d{4} to avoid a PHP 100 a day penalty\.$/);
  assert.ok(`${overdueNote[0]} Please pay at the ACIFAC office.\n- ACIFAC Administrator`.length <= 160, 'one SMS');
  assert.deepEqual(await notes('loan_penalty'), []);

  // 12 days past the grace period: PHP 1,200, and the member is told once that the penalty runs.
  const late = await dueOn(-17);
  assert.deepEqual([late.status, late.penaltyDays, late.penaltyDue, late.amountDueNow, late.balance], ['overdue', 12, '1200.00', '12700.00', '11500.00']);
  await refreshLoanStatuses({ force: true });
  assert.deepEqual(await notes('loan_penalty'), ['Loan L-PEN-001 is past its 5-day grace period. PHP 100 is now added each day until it is paid in full.']);
  assert.ok(Number((await office.get('/api/admin/loans?limit=1')).data.summary.totalPenaltyDue) >= 1200);

  // More than the balance and the penalty is refused.
  const over = await office.post(`/api/admin/loans/${loanId}/payments`, { amount: '12700.01', paymentDate: today });
  assert.equal(over.status, 400);
  assert.match(over.data.message, /PHP 12700\.00: the balance of PHP 11500\.00 and the late penalty of PHP 1200\.00 \(12 days\)/);
  // A payment dated within the grace period carries no penalty.
  const inGrace = await office.post(`/api/admin/loans/${loanId}/payments`, { amount: '1000', paymentDate: plus(-15) });
  assert.equal(inGrace.status, 201, JSON.stringify(inGrace.data));
  assert.deepEqual([inGrace.data.payment.penaltyPaid, inGrace.data.payment.interestPaid, inGrace.data.payment.remainingBalance], ['0.00', '1000.00', '10500.00']);
  // Today: the penalty first (PHP 1,200), then the interest left (PHP 500), then principal.
  const paid = await office.post(`/api/admin/loans/${loanId}/payments`, { amount: '5000', paymentDate: today });
  assert.equal(paid.status, 201, JSON.stringify(paid.data));
  assert.deepEqual([paid.data.payment.penaltyPaid, paid.data.payment.interestPaid, paid.data.payment.principalPaid, paid.data.payment.remainingBalance], ['1200.00', '500.00', '3300.00', '6700.00']);
  const after = (await office.get(`/api/admin/loans/${loanId}`)).data.loan;
  assert.deepEqual([after.totalPaid, after.penaltyPaid, after.penaltyDue, after.balance, after.amountDueNow], ['4800.00', '1200.00', '0.00', '6700.00', '6700.00']);
  const told = (await pool.query(`SELECT message FROM notifications WHERE user_id = $1 AND type = 'payment_recorded' ORDER BY id DESC LIMIT 1`, [state.memberUserId])).rows[0].message;
  assert.match(told, /PHP 5,000\.00 for loan L-PEN-001 was recorded \(PHP 1,200\.00 of it for the late penalty\)/);

  // 80% paid; a day later PHP 100 more is due, and restructuring deducts it with the balance.
  assert.equal((await office.post(`/api/admin/loans/${loanId}/payments`, { amount: '4400', paymentDate: today })).status, 201);
  const nextDay = await dueOn(-18);
  assert.deepEqual([nextDay.penaltyDays, nextDay.penaltyDue, nextDay.balance, nextDay.totalPaid, nextDay.amountDueNow], [13, '100.00', '2300.00', '9200.00', '2400.00']);
  assert.equal((await office.post(`/api/admin/loans/${loanId}/restructure`, { amount: '2400', farmArea: '1', reason: 'Late harvest' })).status, 400, 'the new loan must cover the balance and the penalty');
  const renewed = await office.post(`/api/admin/loans/${loanId}/restructure`, { amount: '20000', farmArea: '1', reason: 'Late harvest' });
  assert.equal(renewed.status, 201, JSON.stringify(renewed.data));
  assert.deepEqual([renewed.data.restructuring.balance_carried, renewed.data.restructuring.penalty_carried, renewed.data.restructuring.net_proceeds], ['2300.00', '100.00', '17600.00']);
  assert.deepEqual([renewed.data.loan.renewalDeduction, renewed.data.loan.netProceeds, renewed.data.loan.penaltyPerDay, renewed.data.loan.graceDays], ['2400.00', '17600.00', '100.00', 5]);
  const closed = renewed.data.previousLoan;
  assert.deepEqual([closed.status, closed.balance, closed.totalPaid, closed.penaltyPaid, closed.penaltyDue, closed.penaltyDays], ['paid', '0.00', '11500.00', '1300.00', '0.00', 0]);
  const restructuredNote = (await pool.query(`SELECT message FROM notifications WHERE user_id = $1 AND type = 'loan_restructured' ORDER BY id DESC LIMIT 1`, [state.memberUserId])).rows[0].message;
  assert.match(restructuredNote, /The PHP 2,400\.00 \(balance PHP 2,300\.00 and late penalty PHP 100\.00\) still owed was deducted from it\..*you receive PHP 16,650\.00 in cash\.$/);

  // A paid loan's penalty stops: days later nothing more is due.
  await pool.query(`UPDATE loans SET due_date = due_date - 30 WHERE id = $1`, [loanId]);
  assert.equal((await office.get(`/api/admin/loans/${loanId}`)).data.loan.penaltyDue, '0.00');
  // The member's loan summary and the analytics count the penalty apart from the loan.
  const history = (await office.get(`/api/admin/members/${state.memberId}/loan-history`)).data;
  assert.ok(Number(history.summary.penaltyPaid) >= 1300, JSON.stringify(history.summary));
  const analytics = (await office.get(`/api/admin/analytics?from=${plus(-1)}&to=${today}`)).data;
  assert.ok((analytics.revenue.find((row) => row.category === 'Loan Penalties')?.amount ?? 0) >= 1300, JSON.stringify(analytics.revenue));
  assert.ok(analytics.summary.penaltiesCollected >= 1300);
  await settleOpenLoans(state.memberId);
});

test('membership policy: 18 to 65 years old on the membership date; a member who resigned cannot come back; the member is told', { skip }, async () => {
  const { hashPassword } = await import('../src/utils/password.js');
  const add = async (first, birthday) => admin.request('POST', '/api/members', { form: await memberForm({ first_name: first, last_name: 'Edad', email: `${first.toLowerCase()}.edad@example.com`, date_of_birth: birthday, membership_date: '2026-01-15', share_capital: '0' }) });
  const tooYoung = await add('Bata', '2008-01-16');
  assert.equal(tooYoung.status, 400);
  assert.equal(tooYoung.data.message, 'A member must be 18 to 65 years old on the membership date (Membership Policy). With this birthday the applicant was 17 on January 15, 2026.');
  const tooOld = await add('Lolo', '1960-01-14');
  assert.equal(tooOld.status, 400);
  assert.match(tooOld.data.message, /was 66 on January 15, 2026/);
  assert.equal((await add('Labing', '2008-01-15')).status, 201, 'turning 18 on the membership date is allowed');
  const oldest = await add('Animnapu', '1960-01-16');
  assert.equal(oldest.status, 201, 'still 65 on the membership date');
  // The import checks the same.
  const imported = await admin.post('/api/members/import', { rows: [{ first_name: 'Import', last_name: 'Bata', phone: '09170001111', address: 'Purok 5', membership_date: '2026-01-15', date_of_birth: '2012-02-02' }] });
  assert.equal(imported.data.data.failed, 1);
  assert.match(imported.data.data.results[0].errors[0], /18 to 65 years old/);

  // Editing a member keeps working when the birthday and membership date stay the same, even if they no longer fit.
  const legacy = (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, phone, address, membership_date, date_of_birth, share_capital, status)
     VALUES ('AGE-LEGACY', 'Matanda', 'Na', '09170002222', 'Purok 6', '2015-03-01', '1940-03-01', 0, 'active') RETURNING id`
  )).rows[0].id;
  const edit = { first_name: 'Matanda', last_name: 'Na', phone: '09170002223', address: 'Purok 6', membership_date: '2015-03-01', date_of_birth: '1940-03-01', status: 'active' };
  const kept = await admin.put(`/api/members/${legacy}`, edit);
  assert.equal(kept.status, 200, JSON.stringify(kept.data));
  const moved = await admin.put(`/api/members/${legacy}`, { ...edit, membership_date: '2016-03-01' });
  assert.equal(moved.status, 400);
  assert.match(moved.data.message, /was 76 on March 1, 2016/);

  // A member who resigned (voluntary termination) cannot be restored, except to undo a mistake on the same day.
  const resigneeId = oldest.data.data.id;
  const userId = (await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'animnapu.edad', NULL, $2, 'MEMBER', 'ACTIVE') RETURNING id`, [resigneeId, await hashPassword('Resign1!')])).rows[0].id;
  const notes = async (type) => (await pool.query('SELECT title, message, link FROM notifications WHERE user_id = $1 AND type = $2 ORDER BY id', [userId, type])).rows;
  assert.equal((await admin.patch(`/api/members/${resigneeId}/archive`, { terminationType: 'voluntary' })).status, 200);
  const terminated = await notes('membership_terminated');
  assert.equal(terminated.length, 1);
  assert.match(terminated[0].message, /^Your ACIFAC membership \(ACIFAC-\d{4}-\d{3}\) was terminated on .+ \(resignation\)\./);
  await waitForMail((mail) => mail.to === 'animnapu.edad@example.com' && mail.subject === 'Your ACIFAC membership was terminated');
  const undo = await admin.patch(`/api/members/${resigneeId}/restore`);
  assert.equal(undo.status, 200, 'a resignation recorded by mistake is undone the same day');
  assert.equal((await notes('membership_restored')).length, 1);
  await waitForMail((mail) => mail.to === 'animnapu.edad@example.com' && mail.subject === 'Your ACIFAC membership was restored');
  assert.equal((await admin.patch(`/api/members/${resigneeId}/archive`, { terminationType: 'voluntary' })).status, 200);
  await pool.query(`UPDATE members SET additional_info = jsonb_set(additional_info, '{termination,date}', '"2026-02-01"') WHERE id = $1`, [resigneeId]);
  const blocked = await admin.patch(`/api/members/${resigneeId}/restore`);
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.message, /resigned, and a member who resigned cannot come back/);
  assert.equal((await pool.query('SELECT status FROM members WHERE id = $1', [resigneeId])).rows[0].status, 'archived');
  // Other kinds of termination can still be restored.
  await pool.query(`UPDATE members SET additional_info = jsonb_set(additional_info, '{termination,type}', '"involuntary"') WHERE id = $1`, [resigneeId]);
  assert.equal((await admin.patch(`/api/members/${resigneeId}/restore`)).status, 200);
});

test('harvester: booked a week ahead, members first; dry and wet season shares', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();
  const plus = (days) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const { hashPassword } = await import('../src/utils/password.js');
  const farmer = (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status)
     VALUES ('HARV-001', 'Hilda', 'Ani', 'hilda.ani@example.com', '09170003333', 'Purok 7', '2020-01-01', 0, 'active') RETURNING id`
  )).rows[0].id;
  await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'hilda.ani', NULL, $2, 'MEMBER', 'ACTIVE')`, [farmer, await hashPassword('HildaPass1!')]);
  const hilda = new Client('10.0.30.1');
  assert.equal((await hilda.post('/api/auth/login', { usernameOrEmail: 'hilda.ani', password: 'HildaPass1!' })).status, 200);
  const book = (client, body) => client.post('/api/machinery/requests', { machineryId: 'HK-01', purpose: 'Harvesting', ...body });

  const early = await book(hilda, { startDate: plus(6), endDate: plus(6) });
  assert.equal(early.status, 400);
  assert.match(early.data.message, /at least one week before the harvest .*The earliest harvest day you can book now is/);
  assert.equal((await book(admin, { clientCategory: 'non_member', clientName: 'Nonoy Reyes', startDate: plus(2), endDate: plus(2) })).status, 400, 'the office follows the same rule');
  const mine = await book(hilda, { startDate: plus(7), endDate: plus(7) });
  assert.equal(mine.status, 201, JSON.stringify(mine.data));
  const guest = await book(admin, { clientCategory: 'non_member', clientName: 'Nonoy Reyes', startDate: plus(7), endDate: plus(8) });
  assert.equal(guest.status, 201, JSON.stringify(guest.data));
  // Other machines need no week's notice.
  const tractor = await hilda.post('/api/machinery/requests', { machineryId: 'RT-02', startDate: plus(3), endDate: plus(3), purpose: 'Land preparation' });
  assert.equal(tractor.status, 201, JSON.stringify(tractor.data));
  assert.equal((await admin.patch(`/api/machinery/requests/${tractor.data.request.id}`, { status: 'declined', reason: 'test cleanup' })).status, 200);

  // Members first: the member's request is listed and answered before the non-member's.
  const pending = (await admin.get('/api/machinery')).data.requests.filter((row) => row.status === 'pending');
  const position = (id) => pending.findIndex((row) => row.id === id);
  assert.ok(position(mine.data.request.id) >= 0 && position(mine.data.request.id) < position(guest.data.request.id), 'the member\'s request is listed first');
  const firstGuest = pending.findIndex((row) => row.clientCategory === 'non_member');
  assert.ok(pending.slice(firstGuest).every((row) => row.clientCategory === 'non_member'), 'no member request is listed after a non-member\'s');
  const waiting = await admin.patch(`/api/machinery/requests/${guest.data.request.id}`, { status: 'approved' });
  assert.equal(waiting.status, 409);
  assert.match(waiting.data.message, /^Members come first for the harvester \(Combined Harvester Policy\): Hilda Ani also asked for/);
  assert.equal((await admin.patch(`/api/machinery/requests/${mine.data.request.id}`, { status: 'declined', reason: 'test cleanup' })).status, 200);
  assert.equal((await admin.patch(`/api/machinery/requests/${guest.data.request.id}`, { status: 'approved' })).status, 200);
  await pool.query(`UPDATE machinery_operations SET status = 'completed' WHERE rental_request_id = $1`, [guest.data.request.id]);

  // Wet season (June to November): the rate of 4 bags a hectare for members, 5 for
  // non-members, is kept as the rate of the day; the hunos itself is typed in.
  const quote = (body) => admin.post('/api/machinery/services/quote', { machineryId: 'HK-01', serviceType: 'Harvesting', serviceDate: today, feeBags: '8', ...body });
  const wetDate = ['06', '07', '08', '09', '10', '11'].includes(today.slice(5, 7));
  const wet = await quote({ clientCategory: 'member', areaHa: '2', season: 'wet' });
  assert.equal(wet.status, 200, JSON.stringify(wet.data));
  assert.deepEqual([wet.data.quote.unit, wet.data.quote.season, wet.data.quote.rateUsed, wet.data.quote.feeBags, wet.data.quote.feeAmount], ['bags_per_ha', 'wet', '4.00', '8.00', '0.00']);
  const wetGuest = await quote({ clientCategory: 'non_member', areaHa: '1.5', season: 'wet', feeBags: '7.5' });
  assert.deepEqual([wetGuest.data.quote.rateUsed, wetGuest.data.quote.feeBags], ['5.00', '7.50']);
  assert.equal((await quote({ clientCategory: 'member', season: 'wet', feeBags: '' })).data.message, 'Enter the hunos, in bags.', 'the hunos is needed, not the area');
  // Dry season (December to May): 9 bags per 100 for members, 10 for non-members.
  const dry = await quote({ clientCategory: 'member', totalBags: '150', season: 'dry', feeBags: '13.5' });
  assert.deepEqual([dry.data.quote.unit, dry.data.quote.season, dry.data.quote.rateUsed, dry.data.quote.feeBags, dry.data.quote.feeAmount], ['per_100_bags', 'dry', '9.00', '13.50', '0.00']);
  assert.deepEqual([(await quote({ clientCategory: 'non_member', totalBags: '150', season: 'dry' })).data.quote.rateUsed], ['10.00']);
  // Without a season the date decides.
  assert.equal((await quote({ clientCategory: 'member', areaHa: '2', totalBags: '150' })).data.quote.season, wetDate ? 'wet' : 'dry');
  assert.equal((await quote({ clientCategory: 'member', areaHa: '2', season: 'summer' })).status, 400);

  // A wet-season harvest is paid in hunos like any other: the bags count in the stock.
  const before = (await admin.get('/api/machinery/bag-sales')).data.stock.rice;
  const recorded = await admin.post('/api/machinery/services', {
    machineryId: 'HK-01', serviceType: 'Harvesting', serviceDate: today, season: 'wet', croppingPeriod: '2nd', year: Number(today.slice(0, 4)),
    clientCategory: 'member', memberDatabaseId: farmer, areaHa: '1', totalBags: '90', feeBags: '4',
  });
  assert.equal(recorded.status, 201, JSON.stringify(recorded.data));
  assert.deepEqual([recorded.data.service.unit, recorded.data.service.season, recorded.data.service.feeBags, recorded.data.service.feeAmount, recorded.data.service.totalBags], ['bags_per_ha', 'wet', '4.00', '0.00', '90.00']);
  const after = (await admin.get('/api/machinery/bag-sales')).data.stock.rice;
  assert.equal(Number(after.received) - Number(before.received), 4);
  assert.equal(Number(after.toCollect) - Number(before.toCollect), 0);

  // Seasonal rates change per season: a new wet rate ends the open wet rate only.
  const newWet = await admin.post('/api/machinery/HK-02/rates', { serviceType: 'Harvesting', unit: 'bags_per_ha', season: 'wet', memberRate: '4.5', nonMemberRate: '5.5', effectiveFrom: plus(30) });
  assert.equal(newWet.status, 201, JSON.stringify(newWet.data));
  const rates = (await admin.get('/api/machinery/HK-02/rates')).data.rates;
  assert.equal(rates.find((rate) => rate.season === 'wet' && rate.memberRate === '4.00').effectiveTo, plus(29));
  assert.equal(rates.find((rate) => rate.season === 'dry').effectiveTo, null, 'the dry season rate stays');
  const wrongUnit = await admin.post('/api/machinery/HK-02/rates', { serviceType: 'Harvesting', unit: 'per_100_bags', season: 'wet', memberRate: '9', nonMemberRate: '10', effectiveFrom: plus(60) });
  assert.equal(wrongUnit.status, 400);
  const allYear = await admin.post('/api/machinery/HK-02/rates', { serviceType: 'Harvesting', unit: 'per_100_bags', memberRate: '9', nonMemberRate: '10', effectiveFrom: plus(60) });
  assert.equal(allYear.status, 409, 'an all-year rate cannot run beside the seasonal ones');
  assert.match(allYear.data.message, /(dry|wet) season/);
  await assert.rejects(pool.query(`INSERT INTO machinery_service_rates (machinery_id, service_type, unit, member_rate, non_member_rate, effective_from, season) VALUES ('HK-02', 'Harvesting', 'per_100_bags', 9, 10, $1, 'dry')`, [plus(90)]), /overlaps another rate period/);
  await assert.rejects(pool.query(`INSERT INTO machinery_service_rates (machinery_id, service_type, unit, member_rate, non_member_rate, effective_from, season) VALUES ('HK-02', 'Harvesting', 'per_100_bags', 9, 10, $1, 'summer')`, [plus(90)]), /season_check/);
});

test('dues: savings per meeting (no share capital), absence fines, transfer fee, payments, waivers, reminders; members are told about activities', { skip }, async () => {
  const { hashPassword } = await import('../src/utils/password.js');
  const { todayDateOnly, formatDateOnly } = await import('../src/utils/dates.js');
  const { refreshDuesReminders } = await import('../src/services/dues.js');
  const shift = (days) => new Date(Date.parse(`${todayDateOnly()}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
  const [today, twoWeeksAgo, nextWeek] = [todayDateOnly(), shift(-14), shift(7)];
  const addMember = async (number, first) => (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status)
     VALUES ($1, $2, 'Bayad', $3, '09170000000', 'Purok 4', '2020-01-01', 0, 'active') RETURNING id`,
    [number, first, `${first.toLowerCase()}.dues@example.com`]
  )).rows[0].id;
  const [pia, quin, rex] = [await addMember('DUE-001', 'Pia'), await addMember('DUE-002', 'Quin'), await addMember('DUE-003', 'Rex')];
  const login = async (memberId, username) => {
    const userId = (await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, $2, NULL, $3, 'MEMBER', 'ACTIVE') RETURNING id`, [memberId, username, await hashPassword('DuesPass1!')])).rows[0].id;
    const client = new Client(`10.0.20.${memberId % 250}`);
    const signedIn = await client.post('/api/auth/login', { usernameOrEmail: username, password: 'DuesPass1!' });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.data));
    return { userId, client };
  };
  const piaLogin = await login(pia, 'pia.dues');
  const rexLogin = await login(rex, 'rex.dues');
  const notes = async (userId, type) => (await pool.query('SELECT title, message, severity, link FROM notifications WHERE user_id = $1 AND type = $2 ORDER BY id', [userId, type])).rows;
  const meeting = { title: 'Dues Test Meeting', category: 'meeting', startTime: '08:00', endTime: '10:00', venue: 'ACIFAC Hall', attendeeScope: 'selected', memberIds: [pia, quin, rex] };

  // An upcoming meeting is announced to the members who must attend; a change and a cancellation too.
  const upcoming = await admin.post('/api/attendance/activities', { ...meeting, title: 'Upcoming Assembly', activityDate: nextWeek });
  assert.equal(upcoming.status, 201, JSON.stringify(upcoming.data));
  const announced = await notes(piaLogin.userId, 'activity_created');
  assert.equal(announced.length, 1);
  assert.equal(announced[0].title, 'New meeting: Upcoming Assembly');
  assert.match(announced[0].message, /8:00 AM to 10:00 AM at ACIFAC Hall\. You are one of the members who must attend\. Bring PHP 50 for savings; missing it without a valid reason has a PHP 400 fine\.$/);
  assert.equal(announced[0].link, '/member/attendance');
  assert.equal((await notes(state.memberUserId, 'activity_created')).filter((row) => row.title.includes('Upcoming Assembly')).length, 0, 'members not chosen are not told');
  const moved = await admin.put(`/api/attendance/activities/${upcoming.data.data.id}`, { ...meeting, title: 'Upcoming Assembly', activityDate: nextWeek, venue: 'Barangay Hall' });
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  assert.match((await notes(piaLogin.userId, 'activity_changed'))[0].message, /at Barangay Hall\.$/);
  assert.equal((await admin.patch(`/api/attendance/activities/${upcoming.data.data.id}/cancel`, { reason: 'Typhoon signal no. 2' })).status, 200);
  assert.equal((await notes(piaLogin.userId, 'activity_cancelled'))[0].message, `The meeting on ${formatDateOnly(nextWeek)} was cancelled: Typhoon signal no. 2`);
  // A meeting entered after it took place is not announced.
  const past = await admin.post('/api/attendance/activities', { ...meeting, activityDate: twoWeeksAgo });
  assert.equal(past.status, 201);
  assert.equal((await notes(piaLogin.userId, 'activity_created')).length, 1);

  // Finalizing the meeting adds PHP 50 savings for each member on the list (share capital is no longer a meeting due),
  // and the PHP 400 fine for those absent without a valid reason ("excused" is a valid reason).
  const id = past.data.data.id;
  const save = (records, reason) => admin.request('PUT', `/api/attendance/activities/${id}/attendance`, { body: { records, reason } });
  assert.equal((await save([{ memberId: pia, status: 'present' }, { memberId: rex, status: 'excused', remarks: 'Sick' }])).status, 200);
  const finalized = await admin.post(`/api/attendance/activities/${id}/finalize`);
  assert.equal(finalized.status, 200, JSON.stringify(finalized.data));
  assert.equal(finalized.data.message, 'Attendance finalized. 1 unmarked member was recorded absent. Meeting dues were added for 3 members.');
  const duesOf = async (memberId) => (await pool.query('SELECT id, kind, amount::text, due_date::text, payment_id, waived_at FROM member_dues WHERE member_id = $1 ORDER BY kind, id', [memberId])).rows;
  assert.deepEqual((await duesOf(pia)).map((due) => [due.kind, due.amount, due.due_date]), [['savings', '50.00', twoWeeksAgo]]);
  assert.deepEqual((await duesOf(quin)).map((due) => [due.kind, due.amount]), [['absence_fine', '400.00'], ['savings', '50.00']]);
  assert.deepEqual((await duesOf(rex)).map((due) => due.kind), ['savings']);
  const charged = await notes(piaLogin.userId, 'dues_charged');
  assert.deepEqual([charged[0].title, charged[0].link], ['Meeting dues: Dues Test Meeting', '/member/dues']);
  assert.match(charged[0].message, /: PHP 50\.00 savings\. Total PHP 50\.00\. Please pay at the ACIFAC office\.$/);

  // Corrections: Quin had a valid reason after all (fine removed), Rex had none (fine added).
  const corrected = await save([{ memberId: quin, status: 'excused', remarks: 'Letter received' }, { memberId: rex, status: 'absent' }], 'Excuse letters checked');
  assert.equal(corrected.status, 200, JSON.stringify(corrected.data));
  assert.match(corrected.data.message, /1 due was added\. 1 absence fine was removed\.$/);
  assert.ok(!(await duesOf(quin)).some((due) => due.kind === 'absence_fine'));
  assert.ok((await duesOf(rex)).some((due) => due.kind === 'absence_fine'));
  assert.match((await notes(rexLogin.userId, 'dues_charged')).at(-1).message, /corrected to absent without a valid reason, so a PHP 400\.00 fine was added/);

  // The office's list: what each member owes, most first.
  const list = await admin.get('/api/dues?search=DUE-00');
  assert.equal(list.status, 200, JSON.stringify(list.data));
  assert.deepEqual(list.data.data.map((row) => [row.memberNumber, row.unpaid, row.unpaidSavings, row.unpaidMeetingFines, row.unpaidAssemblyFines]), [
    ['DUE-003', 450, 50, 400, 0], ['DUE-001', 50, 50, 0, 0], ['DUE-002', 50, 50, 0, 0],
  ]);
  assert.ok(!('unpaidShareCapital' in list.data.data[0]));
  assert.equal(list.data.rates.savings.amount, 50);
  assert.equal((await piaLogin.client.get('/api/dues')).status, 403, 'members see only their own dues');
  const own = await piaLogin.client.get('/api/dues/me');
  assert.deepEqual([own.status, own.data.summary.unpaid, own.data.dues.length], [200, 50, 1]);

  // A share capital due added before meetings stopped charging it (kept when it is paid or in an online
  // payment being checked) is still paid into share capital.
  await pool.query(`INSERT INTO member_dues (member_id, kind, amount, due_date, activity_id, description) VALUES ($1, 'share_capital', 250, $2, $3, 'Share capital: Dues Test Meeting')`, [pia, twoWeeksAgo, id]);

  // Paying Pia's dues: the share capital part is a share contribution, the savings part a savings deposit.
  const piaDues = (await duesOf(pia)).map((due) => due.id);
  assert.equal((await admin.post('/api/dues/payments', { memberId: pia, dueIds: piaDues, paymentDate: shift(-15) })).status, 400, 'not before the meeting');
  assert.equal((await admin.post('/api/dues/payments', { memberId: rex, dueIds: piaDues })).status, 400, 'another member\'s dues');
  const gcash = await admin.post('/api/dues/payments', { memberId: pia, dueIds: piaDues, paymentDate: today, paymentMethod: 'GCash' });
  assert.deepEqual([gcash.status, gcash.data.message], [400, 'Dues are paid in cash only.']);
  const paid =await admin.post('/api/dues/payments', { memberId: pia, dueIds: piaDues, paymentDate: today, paymentMethod: 'Cash', reference: 'OR-DUES-1' });
  assert.equal(paid.status, 201, JSON.stringify(paid.data));
  assert.deepEqual([paid.data.payment.amount, paid.data.summary.unpaid, paid.data.summary.paid], [300, 0, 300]);
  const shares = (await pool.query('SELECT amount::text, reference_number FROM share_contributions WHERE member_id = $1', [pia])).rows;
  assert.deepEqual(shares, [{ amount: '250.00', reference_number: 'OR-DUES-1' }]);
  assert.equal((await pool.query('SELECT share_capital::text FROM members WHERE id = $1', [pia])).rows[0].share_capital, '250.00');
  assert.deepEqual((await pool.query(`SELECT transaction_type, amount::text FROM savings_transactions WHERE member_id = $1`, [pia])).rows, [{ transaction_type: 'deposit', amount: '50.00' }]);
  const link = (await pool.query('SELECT share_contribution_id, savings_transaction_id FROM member_dues_payments WHERE member_id = $1', [pia])).rows[0];
  assert.ok(link.share_contribution_id && link.savings_transaction_id);
  // That share contribution belongs to the dues payment, so it is not changed or deleted on its own.
  const duesShare = `/api/members/${pia}/share-contributions/${link.share_contribution_id}`;
  const keptForDues = await admin.delete(duesShare);
  assert.deepEqual([keptForDues.status, keptForDues.data.message], [409, 'This contribution was recorded with a meeting dues payment, so it cannot be changed or deleted here.']);
  assert.equal((await admin.put(duesShare, { amount: '1', contributionDate: today })).status, 409);
  assert.equal((await admin.get(`/api/members/${pia}`)).data.data.shareDetails.contributions[0].fromDues, true);
  assert.equal((await admin.post('/api/dues/payments', { memberId: pia, dueIds: piaDues })).status, 409, 'already paid');
  assert.match((await notes(piaLogin.userId, 'dues_paid'))[0].message, /^A payment of PHP 300\.00 for 2 dues was recorded/);

  // Waiving Rex's fine needs a reason; a transfer fee for Quin is PHP 500.
  const rexFine = (await duesOf(rex)).find((due) => due.kind === 'absence_fine').id;
  assert.equal((await admin.patch(`/api/dues/${rexFine}/waive`, { reason: '' })).status, 400);
  const waived = await admin.patch(`/api/dues/${rexFine}/waive`, { reason: 'Board excused: flooded road' });
  assert.equal(waived.status, 200, JSON.stringify(waived.data));
  assert.deepEqual([waived.data.summary.unpaid, waived.data.summary.waived], [50, 400]);
  assert.equal((await admin.patch(`/api/dues/${rexFine}/waive`, { reason: 'again' })).status, 409);
  assert.equal((await admin.post('/api/dues/transfer-fee', { memberId: quin })).status, 400, 'who it is transferred to');
  const fee = await admin.post('/api/dues/transfer-fee', { memberId: quin, transferTo: 'Rosa Bayad (daughter)' });
  assert.equal(fee.status, 201, JSON.stringify(fee.data));
  assert.deepEqual(fee.data.dues.filter((due) => due.kind === 'transfer_fee').map((due) => [due.amount, due.status, due.description]), [[500, 'unpaid', 'Transfer fee: membership transferred to Rosa Bayad (daughter)']]);
  const quinDetail = await admin.get(`/api/dues/members/${quin}`);
  assert.deepEqual([quinDetail.data.member.memberNumber, quinDetail.data.summary.unpaid, quinDetail.data.summary.unpaidFees], ['DUE-002', 550, 500]);
  const settled = await admin.get('/api/dues?filter=settled&search=DUE-00');
  assert.deepEqual(settled.data.data.map((row) => row.memberNumber), ['DUE-001']);

  // A meeting finalized before dues were kept can be charged from the Dues page, once.
  const older = (await admin.post('/api/attendance/activities', { ...meeting, title: 'Older Meeting', activityDate: shift(-30) })).data.data.id;
  assert.equal((await admin.post(`/api/attendance/activities/${older}/finalize`)).status, 200);
  await pool.query('DELETE FROM member_dues WHERE activity_id = $1', [older]);
  await pool.query('UPDATE activities SET dues_charged_at = NULL WHERE id = $1', [older]);
  const listed = (await admin.get('/api/dues/meetings')).data.data.find((row) => row.id === older);
  assert.deepEqual([listed.duesChargedAt, listed.members, listed.absent], [null, 3, 3]);
  const charge = await admin.post(`/api/dues/meetings/${older}/charge`);
  assert.equal(charge.status, 201, JSON.stringify(charge.data));
  assert.deepEqual([charge.data.data.members, charge.data.data.added], [3, 6]);
  assert.equal((await admin.post(`/api/dues/meetings/${older}/charge`)).status, 409);
  assert.equal((await admin.post(`/api/dues/meetings/${upcoming.data.data.id}/charge`)).status, 400, 'a meeting that did not take place');

  // Unpaid for over a week: reminded once a month (notification and email).
  await refreshDuesReminders();
  await refreshDuesReminders();
  const reminders = await notes(rexLogin.userId, 'dues_reminder');
  assert.equal(reminders.length, 1);
  assert.match(reminders[0].message, /^You have 3 unpaid dues totalling PHP 500\.00, the oldest from .+\. Please pay at the ACIFAC office\.$/);
  await waitForMail((mail) => mail.to === 'rex.dues@example.com' && mail.subject === 'ACIFAC: unpaid dues');
  assert.equal((await notes(piaLogin.userId, 'dues_reminder')).length, 1, 'Pia owes the older meeting\'s dues');

  // The list by kind of due (any of those chosen): its figures, filters and totals count those dues alone.
  // The older meeting is a General Assembly, so its fines are General Assembly fines.
  await pool.query('UPDATE activities SET general_assembly = TRUE WHERE id = $1', [older]);
  const byKind = async (kinds, filter = 'owing') => (await admin.get(`/api/dues?search=DUE-00&filter=${filter}&kinds=${kinds}`)).data;
  assert.deepEqual((await byKind('assembly_absence_fine')).data.map((row) => [row.memberNumber, row.unpaid, row.unpaidAssemblyFines, row.unpaidMeetingFines, row.unpaidSavings]), [
    ['DUE-001', 400, 400, 0, 0], ['DUE-002', 400, 400, 0, 0], ['DUE-003', 400, 400, 0, 0],
  ]);
  assert.deepEqual((await byKind('absence_fine')).data, [], 'Rex\'s meeting fine was waived');
  assert.deepEqual((await byKind('absence_fine', 'all')).data.map((row) => [row.memberNumber, row.unpaid, row.waived]), [['DUE-003', 0, 400]]);
  const feesAndSavings = await byKind('transfer_fee,savings');
  assert.deepEqual(feesAndSavings.data.map((row) => [row.memberNumber, row.unpaid, row.unpaidFees, row.unpaidSavings]), [
    ['DUE-002', 600, 500, 100], ['DUE-003', 100, 0, 100], ['DUE-001', 50, 0, 50],
  ]);
  assert.equal(feesAndSavings.totals.unpaid, feesAndSavings.totals.unpaidFees + feesAndSavings.totals.unpaidSavings);
  assert.equal((await byKind('savings,absence_fine,assembly_absence_fine,transfer_fee')).data.length, 3, 'every kind is the same as none');
  assert.equal((await admin.get('/api/dues?kinds=share_capital')).status, 400);
  const quinDues = await admin.get(`/api/dues/members/${quin}`);
  assert.deepEqual([quinDues.data.summary.unpaidAssemblyFines, quinDues.data.summary.unpaidMeetingFines], [400, 0]);
  assert.equal(quinDues.data.dues.find((due) => due.kind === 'absence_fine').generalAssembly, true);

  // Migration 083: share capital dues not paid are removed (waived ones too); paid ones and ones in a
  // pending online payment stay.
  const legacy = async (memberId) => (await pool.query(`INSERT INTO member_dues (member_id, kind, amount, due_date, activity_id, description) VALUES ($1, 'share_capital', 250, $2, $3, 'Share capital: Older Meeting') RETURNING id`, [memberId, shift(-30), older])).rows[0].id;
  const [quinLegacy, rexLegacy, piaLegacy] = [await legacy(quin), await legacy(rex), await legacy(pia)];
  await pool.query(`UPDATE member_dues SET waived_at = NOW(), waive_reason = 'Board excused' WHERE id = $1`, [rexLegacy]);
  await pool.query(`INSERT INTO payment_submissions (member_id, purpose, due_ids, amount, channel, reference_number, paid_on, proof_reference, proof_mime_type, proof_sha256) VALUES ($1, 'dues', $2, 250, 'GCash', 'MIG083TEST', $3, 'test/mig083.png', 'image/png', repeat('0', 64))`, [pia, [piaLegacy], today]);
  const fs = await import('node:fs');
  await pool.query(fs.readFileSync(new URL('../sql/083_drop_meeting_share_capital_dues.sql', import.meta.url), 'utf8'));
  const left = (await pool.query(`SELECT id FROM member_dues WHERE kind = 'share_capital' AND member_id = ANY($1::int[]) ORDER BY id`, [[pia, quin, rex]])).rows.map((row) => row.id);
  const paidShare = (await pool.query(`SELECT id FROM member_dues WHERE member_id = $1 AND kind = 'share_capital' AND payment_id IS NOT NULL`, [pia])).rows[0].id;
  assert.deepEqual(left, [paidShare, piaLegacy]);
  assert.ok(!left.includes(quinLegacy) && !left.includes(rexLegacy));
  await pool.query(`DELETE FROM payment_submissions WHERE reference_number = 'MIG083TEST'`);

  // The database keeps dues consistent.
  await assert.rejects(pool.query(`INSERT INTO member_dues (member_id, kind, amount, due_date) VALUES ($1, 'share_capital', 250, $2)`, [pia, today]), /member_dues_meeting_kinds/);
  await assert.rejects(pool.query(`UPDATE member_dues SET waived_at = NOW(), waive_reason = ' ' WHERE id = $1`, [piaDues[1]]), /member_dues_/);
  await assert.rejects(pool.query(`INSERT INTO member_dues (member_id, kind, amount, due_date, activity_id) VALUES ($1, 'savings', 50, $2, $3)`, [pia, today, id]), (error) => error.code === '23505');

  // One receipt for a savings deposit and the dues, then for another dues payment: the savings are added each time.
  const quinSavings = (await duesOf(quin)).filter((due) => due.kind === 'savings' && !due.payment_id && !due.waived_at).map((due) => due.id);
  assert.equal(quinSavings.length, 2);
  assert.equal((await admin.post('/api/members/savings', { memberId: quin, amount: '500', date: today, paymentMethod: 'Cash', reference: 'OR-ONE' })).status, 201);
  for (const dueId of quinSavings) {
    const sameReceipt = await admin.post('/api/dues/payments', { memberId: quin, dueIds: [dueId], paymentDate: today, paymentMethod: 'Cash', reference: 'or-one' });
    assert.equal(sameReceipt.status, 201, JSON.stringify(sameReceipt.data));
    assert.equal(sameReceipt.data.payments[0].reference, 'or-one', 'the dues payment keeps the receipt number');
  }
  assert.equal((await admin.get(`/api/members/${quin}/savings`)).data.summary.balance, 600);
  assert.deepEqual((await pool.query('SELECT amount::text, reference_number, notes FROM savings_transactions WHERE member_id = $1 ORDER BY id', [quin])).rows.slice(1),
    quinSavings.map(() => ({ amount: '50.00', reference_number: null, notes: 'Meeting dues: Dues paid at the office (1 due). OR / reference or-one.' })));
});

test('absence fines: PHP 400 for a meeting and PHP 1,000 for a General Assembly, set by the office; ticking General Assembly after the dues changes the unpaid fines', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const shift = (days) => new Date(Date.parse(`${todayDateOnly()}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
  const addMember = async (number, first) => (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status)
     VALUES ($1, $2, 'Multa', NULL, '09170000000', 'Purok 5', '2020-01-01', 0, 'active') RETURNING id`,
    [number, first]
  )).rows[0].id;
  const [ana, ben, cai] = [await addMember('FINE-001', 'Ana'), await addMember('FINE-002', 'Ben'), await addMember('FINE-003', 'Cai')];
  const meeting = { title: 'Fines Monthly Meeting', category: 'meeting', startTime: '08:00', endTime: '10:00', venue: 'ACIFAC Hall', attendeeScope: 'selected', memberIds: [ana, ben, cai] };
  const fineOf = async (activityId, memberId) => (await pool.query(
    `SELECT id, amount::text, description FROM member_dues WHERE activity_id = $1 AND member_id = $2 AND kind = 'absence_fine'`, [activityId, memberId]
  )).rows[0] ?? null;
  const create = async (body) => {
    const response = await admin.post('/api/attendance/activities', body);
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data.data;
  };
  const save = (id, records, reason) => admin.request('PUT', `/api/attendance/activities/${id}/attendance`, { body: { records, reason } });
  const finalize = async (id) => assert.equal((await admin.post(`/api/attendance/activities/${id}/finalize`)).status, 200);

  // The fines the office starts with; the Dues page shows both.
  const start = await admin.get('/api/attendance/fines');
  assert.deepEqual([start.status, start.data.data.absenceFine, start.data.data.assemblyFine], [200, 400, 1000]);
  const rates = (await admin.get('/api/dues/meetings')).data.rates;
  assert.deepEqual([rates.absence_fine.amount, rates.assembly_absence_fine.amount], [400, 1000]);

  // Only a meeting can be a General Assembly.
  assert.equal((await create({ ...meeting, title: 'Fines Training', category: 'education_training', generalAssembly: true, activityDate: shift(-3) })).generalAssembly, false);

  // A meeting: those absent without a valid reason are fined PHP 400.
  const regular = await create({ ...meeting, activityDate: shift(-3) });
  assert.deepEqual([regular.generalAssembly, regular.absenceFine], [false, 400]);
  assert.equal((await save(regular.id, [{ memberId: ana, status: 'present' }])).status, 200);
  await finalize(regular.id);
  assert.equal(await fineOf(regular.id, ana), null);
  assert.equal((await fineOf(regular.id, ben)).amount, '400.00');

  // A General Assembly: PHP 1,000.
  const assembly = await create({ ...meeting, title: 'Fines General Assembly', generalAssembly: true, activityDate: shift(-2) });
  assert.deepEqual([assembly.generalAssembly, assembly.absenceFine], [true, 1000]);
  assert.equal((await save(assembly.id, [{ memberId: ana, status: 'present' }])).status, 200);
  await finalize(assembly.id);
  assert.deepEqual(await fineOf(assembly.id, ben).then((due) => [due.amount, due.description]), ['1000.00', 'General Assembly absence fine: Fines General Assembly']);

  // The office changes the fines (0 to 100,000 pesos).
  for (const bad of [{ absenceFine: '-1', assemblyFine: 1000 }, { absenceFine: 'abc', assemblyFine: 1000 }, { absenceFine: 400, assemblyFine: 100001 }, { absenceFine: 400 }]) {
    assert.equal((await admin.put('/api/attendance/fines', bad)).status, 400, JSON.stringify(bad));
  }
  const changed = await admin.put('/api/attendance/fines', { absenceFine: '500', assemblyFine: 1500 });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert.deepEqual([changed.data.data.absenceFine, changed.data.data.assemblyFine, changed.data.data.updatedBy], [500, 1500, 'testadmin']);
  assert.equal((await admin.put('/api/attendance/fines', { absenceFine: 500, assemblyFine: '1500.00' })).data.message, 'Nothing changed: the fines were already these amounts.');
  const audit = (await pool.query(`SELECT old_values, new_values FROM audit_logs WHERE action = 'ABSENCE_FINES_CHANGED' ORDER BY id`)).rows;
  assert.equal(audit.length, 1);
  assert.deepEqual([audit[0].old_values.absence_fine, audit[0].new_values.assembly_absence_fine], ['400.00', '1500.00']);

  // A meeting already charged keeps its fine: a correction there charges PHP 400 like the others got.
  assert.equal((await save(regular.id, [{ memberId: ana, status: 'absent' }], 'Left before the roll call')).status, 200);
  assert.equal((await fineOf(regular.id, ana)).amount, '400.00');
  assert.equal((await admin.get(`/api/attendance/activities/${regular.id}`)).data.data.absenceFine, 400);
  // A meeting finalized now charges the new fine.
  const later = await create({ ...meeting, title: 'Fines Later Meeting', activityDate: shift(-1) });
  assert.equal(later.absenceFine, 500);
  await finalize(later.id);
  assert.equal((await fineOf(later.id, ben)).amount, '500.00');

  // Unticking General Assembly on the charged assembly: unpaid fines become the meeting fine now (PHP 500);
  // a fine waived before is kept as it was.
  const caiFine = await fineOf(assembly.id, cai);
  assert.equal((await admin.patch(`/api/dues/${caiFine.id}/waive`, { reason: 'Board excused: hospital' })).status, 200);
  const edit = (generalAssembly) => admin.put(`/api/attendance/activities/${assembly.id}`, { ...meeting, title: 'Fines General Assembly', activityDate: shift(-2), generalAssembly });
  const unticked = await edit(false);
  assert.equal(unticked.status, 200, JSON.stringify(unticked.data));
  assert.equal(unticked.data.message, 'Activity updated. 1 unpaid absence fine is now PHP 500. 1 fine was already paid or waived and kept its amount; adjust it under Dues.');
  assert.deepEqual([unticked.data.data.generalAssembly, unticked.data.data.absenceFine], [false, 500]);
  assert.deepEqual(await fineOf(assembly.id, ben).then((due) => [due.amount, due.description]), ['500.00', 'Absence fine: Fines General Assembly']);
  assert.equal((await fineOf(assembly.id, cai)).amount, '1000.00');
  const benUser = (await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'ben.multa', NULL, 'x', 'MEMBER', 'ACTIVE') RETURNING id`, [ben])).rows[0].id;
  // Ticked again: the General Assembly fine now (PHP 1,500); Ben is told.
  const ticked = await edit(true);
  assert.equal(ticked.status, 200, JSON.stringify(ticked.data));
  assert.equal((await fineOf(assembly.id, ben)).amount, '1500.00');
  const told = (await pool.query(`SELECT title, message FROM notifications WHERE user_id = $1 AND title LIKE 'Absence fine changed%'`, [benUser])).rows;
  assert.equal(told.length, 1);
  assert.match(told[0].message, /is now recorded as a General Assembly, so your absence fine is now PHP 1,500\.00\./);
  // Changing other details leaves the fines alone.
  assert.equal((await admin.put(`/api/attendance/activities/${assembly.id}`, { ...meeting, title: 'Fines General Assembly', activityDate: shift(-2), venue: 'Barangay Hall' })).data.message, 'Activity updated.');

  // A fine of 0 is not charged; savings still are.
  assert.equal((await admin.put('/api/attendance/fines', { absenceFine: 0, assemblyFine: 1000 })).status, 200);
  const free = await create({ ...meeting, title: 'Fines Free Meeting', activityDate: shift(-1) });
  assert.equal(free.absenceFine, 0);
  await finalize(free.id);
  assert.equal(await fineOf(free.id, ben), null);
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS count FROM member_dues WHERE activity_id = $1`, [free.id])).rows[0].count, 3);
  // Ticked as a General Assembly afterwards: the members recorded absent get its fine.
  const promoted = await admin.put(`/api/attendance/activities/${free.id}`, { ...meeting, title: 'Fines Free Meeting', activityDate: shift(-1), generalAssembly: true });
  assert.equal(promoted.data.message, 'Activity updated. 3 absence fines were added at PHP 1,000.');
  assert.equal((await fineOf(free.id, ben)).amount, '1000.00');
  // Only meetings can be General Assemblies, in the database too.
  await assert.rejects(pool.query(`UPDATE activities SET general_assembly = TRUE WHERE id = $1`, [(await create({ ...meeting, title: 'Fines Outreach', category: 'community_development', activityDate: shift(-1) })).id]), /activities_assembly_is_meeting/);
  assert.equal((await admin.put('/api/attendance/fines', { absenceFine: 400, assemblyFine: 1000 })).status, 200);
});

test('attendance: an activity and one member\'s attendance record can be deleted; dues not paid go with them, paid ones stop it', { skip }, async () => {
  const { hashPassword } = await import('../src/utils/password.js');
  const { todayDateOnly, formatDateOnly } = await import('../src/utils/dates.js');
  const shift = (days) => new Date(Date.parse(`${todayDateOnly()}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
  const addMember = async (number, first) => (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status)
     VALUES ($1, $2, 'Tanggal', $3, '09170000000', 'Purok 6', '2020-01-01', 0, 'active') RETURNING id`,
    [number, first, `${first.toLowerCase()}.del@example.com`]
  )).rows[0].id;
  const [sol, tess, uri] = [await addMember('DEL-001', 'Sol'), await addMember('DEL-002', 'Tess'), await addMember('DEL-003', 'Uri')];
  const solUser = (await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'sol.del', NULL, $2, 'MEMBER', 'ACTIVE') RETURNING id`, [sol, await hashPassword('DelPass1!')])).rows[0].id;
  const solClient = new Client('10.0.21.7');
  assert.equal((await solClient.post('/api/auth/login', { usernameOrEmail: 'sol.del', password: 'DelPass1!' })).status, 200);
  const notes = async (type) => (await pool.query('SELECT title, message FROM notifications WHERE user_id = $1 AND type = $2 ORDER BY id', [solUser, type])).rows;
  const duesOf = async (activityId) => (await pool.query('SELECT id, member_id, kind, payment_id FROM member_dues WHERE activity_id = $1 ORDER BY member_id, kind', [activityId])).rows;
  const meeting = { title: 'Delete Test Meeting', category: 'meeting', startTime: '08:00', endTime: '10:00', venue: 'ACIFAC Hall', attendeeScope: 'selected', memberIds: [sol, tess, uri] };
  const del = (url, reason) => admin.request('DELETE', url, { body: reason === undefined ? {} : { reason } });

  // A meeting not held yet: deleted without a reason, and the members who must attend are told it is off.
  const upcoming = (await admin.post('/api/attendance/activities', { ...meeting, title: 'Wrong Date Meeting', activityDate: shift(7) })).data.data.id;
  assert.equal((await solClient.request('DELETE', `/api/attendance/activities/${upcoming}`, { body: {} })).status, 403, 'members cannot delete');
  const gone = await del(`/api/attendance/activities/${upcoming}`);
  assert.deepEqual([gone.status, gone.data.message], [200, 'Activity deleted. The members were told it is cancelled.']);
  assert.equal((await admin.get(`/api/attendance/activities/${upcoming}`)).status, 404);
  assert.equal((await notes('activity_cancelled')).at(-1).message, `The meeting on ${formatDateOnly(shift(7))} was cancelled.`);
  assert.equal((await del(`/api/attendance/activities/${upcoming}`)).status, 404, 'deleted already');
  const audit = (await pool.query(`SELECT description, old_values FROM audit_logs WHERE action = 'ACTIVITY_DELETED' AND entity_id = $1`, [String(upcoming)])).rows[0];
  assert.equal(audit.description, `Deleted the activity "Wrong Date Meeting" on ${formatDateOnly(shift(7))}`);
  assert.equal(audit.old_values.title, 'Wrong Date Meeting');

  // A held meeting with final attendance: Sol and Tess came, Uri was recorded absent with the fine.
  const id = (await admin.post('/api/attendance/activities', { ...meeting, activityDate: shift(-14) })).data.data.id;
  assert.equal((await admin.request('PUT', `/api/attendance/activities/${id}/attendance`, { body: { records: [{ memberId: sol, status: 'present' }, { memberId: tess, status: 'present' }] } })).status, 200);
  assert.equal((await admin.post(`/api/attendance/activities/${id}/finalize`)).status, 200);
  assert.equal((await duesOf(id)).length, 4, 'savings for each member, the fine for Uri');
  const recordOf = async (memberId) => (await admin.get(`/api/attendance/records?member=DEL-00`)).data.data.find((row) => row.memberId === memberId && row.activityId === id);

  // Uri's record: final, so a reason is needed; Uri's savings due and fine go with it.
  const uriRecord = await recordOf(uri);
  assert.equal((await del(`/api/attendance/records/${uriRecord.id}`)).status, 400);
  const removed = await del(`/api/attendance/records/${uriRecord.id}`, 'Uri was not a member of this group');
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(removed.data.message, 'Attendance record of Uri Tanggal deleted. 2 unpaid meeting dues were removed. The attendance is final, so they are no longer counted for this activity.');
  assert.deepEqual((await duesOf(id)).map((due) => due.member_id).filter((member) => member === uri), []);
  assert.equal((await del(`/api/attendance/records/${uriRecord.id}`, 'again')).status, 404);
  const details = (await admin.get(`/api/attendance/activities/${id}`)).data.data;
  assert.deepEqual([details.recorded, details.absent, details.rate], [2, 0, 100]);
  const history = (await admin.get(`/api/attendance/activities/${id}/history`)).data.data;
  assert.deepEqual([history[0].label, history[0].reason, history[0].from], ['Attendance record deleted', 'Uri was not a member of this group', 'absent']);

  // Sol paid: Sol's record and the whole meeting can no longer be deleted.
  const solDues = (await duesOf(id)).filter((due) => due.member_id === sol).map((due) => due.id);
  assert.equal((await admin.post('/api/dues/payments', { memberId: sol, dueIds: solDues, paymentDate: todayDateOnly(), paymentMethod: 'Cash' })).status, 201);
  const blockedRecord = await del(`/api/attendance/records/${(await recordOf(sol)).id}`, 'Testing');
  assert.deepEqual([blockedRecord.status, blockedRecord.data.message], [409, "1 of Sol Tanggal's meeting dues was already paid, so it cannot be deleted: paid dues are in their share capital and savings."]);
  assert.equal((await del(`/api/attendance/activities/${id}`)).status, 400, 'attendance saved: a reason is needed');
  const blocked = await del(`/api/attendance/activities/${id}`, 'Entered twice');
  assert.deepEqual([blocked.status, blocked.data.message], [409, '1 of its meeting dues was already paid, so it cannot be deleted: paid dues are in the members\' share capital and savings.']);
  assert.equal((await admin.get(`/api/attendance/activities/${id}`)).status, 200, 'nothing was removed');
  assert.equal((await duesOf(id)).length, 2);

  // Editing a record is the same correction as in the list: a reason once final.
  const tessRecord = await recordOf(tess);
  assert.equal((await admin.request('PUT', `/api/attendance/activities/${id}/attendance`, { body: { records: [{ memberId: tess, status: 'late', checkInTime: '08:20', remarks: '' }] } })).status, 400);
  const edited = await admin.request('PUT', `/api/attendance/activities/${id}/attendance`, { body: { records: [{ memberId: tess, status: 'late', checkInTime: '08:20', remarks: 'Bus was late' }], reason: 'Logbook checked' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.deepEqual(Object.values((({ status, checkInTime, remarks }) => ({ status, checkInTime, remarks }))(await recordOf(tess))), ['late', '08:20', 'Bus was late']);
  assert.equal((await recordOf(tess)).id, tessRecord.id);

  // A meeting nobody paid for: deleted with its records and dues, waived ones too; members who owed are told.
  const second = (await admin.post('/api/attendance/activities', { ...meeting, title: 'Duplicate Meeting', activityDate: shift(-13) })).data.data.id;
  assert.equal((await admin.post(`/api/attendance/activities/${second}/finalize`)).status, 200);
  const waiveId = (await duesOf(second)).find((due) => due.member_id === tess && due.kind === 'absence_fine').id;
  assert.equal((await admin.patch(`/api/dues/${waiveId}/waive`, { reason: 'Board excused' })).status, 200);
  // Dues in an online payment the office has not checked stop it too.
  const pendingDue = (await duesOf(second)).find((due) => due.member_id === sol && due.kind === 'savings').id;
  const submission = (await pool.query(
    `INSERT INTO payment_submissions (member_id, purpose, due_ids, amount, channel, reference_number, paid_on, proof_reference, proof_mime_type, proof_sha256)
     VALUES ($1, 'dues', $2, 50, 'GCash', 'DELTEST0001', $3, 'proof.png', 'image/png', $4) RETURNING id`,
    [sol, [pendingDue], todayDateOnly(), 'a'.repeat(64)]
  )).rows[0].id;
  const waiting = await del(`/api/attendance/activities/${second}`, 'Entered twice');
  assert.deepEqual([waiting.status, waiting.data.message], [409, '1 of its meeting dues is in an online payment the office has not checked yet, so it cannot be deleted: paid dues are in the members\' share capital and savings.']);
  // Gone, as if rejected (the pay-online test counts every submission).
  await pool.query('DELETE FROM payment_submissions WHERE id = $1', [submission]);
  const deleted = await del(`/api/attendance/activities/${second}`, 'Entered twice');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.equal(deleted.data.message, 'Activity deleted with its 3 attendance records and 6 unpaid meeting dues.');
  assert.deepEqual([(await duesOf(second)).length, (await pool.query('SELECT COUNT(*)::int AS n FROM activity_attendance WHERE activity_id = $1', [second])).rows[0].n], [0, 0]);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM activity_invitees WHERE activity_id = $1', [second])).rows[0].n, 0);
  const told = (await notes('dues_charged')).at(-1);
  assert.equal(told.title, 'Meeting dues removed: Duplicate Meeting');
  assert.equal(told.message, `"Duplicate Meeting" on ${formatDateOnly(shift(-13))} was deleted from the records, so its dues were taken off. You no longer owe them.`);
  const deletedAudit = (await pool.query(`SELECT details FROM audit_logs WHERE action = 'ACTIVITY_DELETED' AND entity_id = $1`, [String(second)])).rows[0].details;
  assert.deepEqual([deletedAudit.reason, deletedAudit.attendance_records, deletedAudit.statuses, deletedAudit.dues_removed], ['Entered twice', 3, { absent: 3 }, 6]);
});

test('phone notifications: a browser subscribes, each notification is pushed once, browsers that are gone are dropped', { skip }, async () => {
  const crypto = await import('node:crypto');
  const { flushPushOutbox, setPushSenderForTesting } = await import('../src/services/pushService.js');
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const { hashPassword } = await import('../src/utils/password.js');
  const pabloId = (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status)
     VALUES ('PUSH-001', 'Pablo', 'Tulak', 'pablo.tulak@example.com', '09170004444', 'Purok 8', '2020-01-01', 0, 'active') RETURNING id`
  )).rows[0].id;
  const pabloUserId = (await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'pablo.tulak', NULL, $2, 'MEMBER', 'ACTIVE') RETURNING id`, [pabloId, await hashPassword('PabloPass1!')])).rows[0].id;
  const phone = new Client('10.0.40.1');
  assert.equal((await phone.post('/api/auth/login', { usernameOrEmail: 'pablo.tulak', password: 'PabloPass1!' })).status, 200);
  const sent = [];
  let answer = { ok: true, status: 201, gone: false };
  setPushSenderForTesting(async (subscription, payload, vapid) => { sent.push({ endpoint: subscription.endpoint, payload, vapid }); return answer; });
  try {
    const key = await phone.get('/api/push/key');
    assert.equal(key.status, 200, JSON.stringify(key.data));
    assert.equal(Buffer.from(key.data.publicKey, 'base64url').length, 65);
    assert.equal((await admin.get('/api/push/key')).data.publicKey, key.data.publicKey, 'one server key');
    const browser = crypto.createECDH('prime256v1');
    browser.generateKeys();
    const keys = { p256dh: browser.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
    assert.equal((await phone.post('/api/push/subscriptions', { endpoint: 'https://push.example.com/abc', keys })).status, 400, 'only the browsers\' push services');
    assert.equal((await phone.post('/api/push/subscriptions', { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'short', auth: keys.auth } })).status, 400);
    assert.equal((await new Client().post('/api/push/subscriptions', { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys })).status, 401);
    await flushPushOutbox();
    sent.length = 0;
    const endpoint = 'https://fcm.googleapis.com/fcm/send/pablo-phone';
    assert.equal((await phone.post('/api/push/subscriptions', { endpoint, keys })).status, 201);
    assert.equal((await phone.get('/api/push/key')).data.devices, 1);

    // A request that notifies the member sends it to the phone after the response.
    const changesBefore = Number((await pool.query(`SELECT COUNT(*) FROM data_changes WHERE table_name = 'notifications'`)).rows[0].count);
    const contribution = await admin.post(`/api/members/${pabloId}/share-contributions`, { amount: '10', contributionDate: todayDateOnly(), paymentMethod: 'Cash' });
    assert.equal(contribution.status, 201, JSON.stringify(contribution.data));
    const deadline = Date.now() + 5000;
    while (!sent.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    await flushPushOutbox();
    assert.equal(sent.length, 1, JSON.stringify(sent));
    assert.deepEqual([sent[0].endpoint, sent[0].payload.title, sent[0].payload.link, sent[0].vapid.publicKey], [endpoint, 'Share contribution recorded', '/member-profile', key.data.publicKey]);
    assert.match(sent[0].payload.body, /^A contribution of PHP 10\.00 was recorded/);
    await flushPushOutbox();
    assert.equal(sent.length, 1, 'pushed once');
    assert.equal(Number((await pool.query(`SELECT COUNT(*) FROM data_changes WHERE table_name = 'notifications'`)).rows[0].count) - changesBefore, 1, 'marking it pushed is not a change the page reloads for');
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND pushed_at IS NULL`, [pabloUserId])).rows[0].n, 0);

    // The push service says the browser is gone: the subscription is deleted.
    answer = { ok: false, status: 410, gone: true };
    await pool.query(`INSERT INTO notifications (user_id, type, title, message) VALUES ($1, 'test', 'Gone test', 'x')`, [pabloUserId]);
    await flushPushOutbox();
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE endpoint = $1', [endpoint])).rows[0].n, 0);

    // Turning it off on a device removes only that device.
    answer = { ok: true, status: 201, gone: false };
    assert.equal((await phone.post('/api/push/subscriptions', { endpoint, keys })).status, 201);
    assert.equal((await phone.post('/api/push/subscriptions/remove', { endpoint })).status, 200);
    assert.equal((await phone.get('/api/push/key')).data.devices, 0);
    // A notification already more than a day old when first seen is not pushed.
    assert.equal((await phone.post('/api/push/subscriptions', { endpoint, keys })).status, 201);
    sent.length = 0;
    await pool.query(`INSERT INTO notifications (user_id, type, title, message, created_at) VALUES ($1, 'test', 'Old one', 'x', NOW() - INTERVAL '2 days')`, [pabloUserId]);
    await flushPushOutbox();
    assert.equal(sent.length, 0);
    assert.equal((await phone.post('/api/push/subscriptions/remove', { endpoint })).status, 200);
  } finally {
    setPushSenderForTesting(null);
  }
});

test('receipts name the encoder; machinery payments are told to the member; loyalty standing and milestones', { skip }, async () => {
  const { hashPassword } = await import('../src/utils/password.js');
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const { refreshLoyaltyMilestones } = await import('../src/services/loyalty.js');
  const today = todayDateOnly();
  const shift = (days) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

  // An office account with a name and position, and a member who joined exactly 5 years ago.
  await pool.query(`INSERT INTO users (username, email, password_hash, role, account_status, must_change_password, full_name, position)
                    VALUES ('lorna.encoder', 'lorna@acifac.local', $1, 'ADMIN', 'ACTIVE', FALSE, 'Lorna Cruz', 'Treasurer')`, [await hashPassword('LornaPass1!')]);
  const office = new Client('10.0.50.1');
  assert.equal((await office.post('/api/auth/login', { usernameOrEmail: 'lorna.encoder', password: 'LornaPass1!' })).status, 200);
  const memberId = (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status)
     VALUES ('RCPT-001', 'Rita', 'Resibo', 'rita.resibo@example.com', '09170005555', 'Purok 9', ((NOW() AT TIME ZONE 'Asia/Manila')::date - INTERVAL '5 years')::date, 0, 'active') RETURNING id`
  )).rows[0].id;
  const userId = (await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'rita.resibo', NULL, $2, 'MEMBER', 'ACTIVE') RETURNING id`, [memberId, await hashPassword('RitaPass1!')])).rows[0].id;
  const rita = new Client('10.0.50.2');
  assert.equal((await rita.post('/api/auth/login', { usernameOrEmail: 'rita.resibo', password: 'RitaPass1!' })).status, 200);
  const notes = async (type) => (await pool.query('SELECT title, message, link FROM notifications WHERE user_id = $1 AND type = $2 ORDER BY id', [userId, type])).rows;

  // A savings deposit: the member's receipt names the person who recorded it.
  assert.equal((await office.post('/api/members/savings', { memberId, amount: '500', date: today, paymentMethod: 'Cash', reference: 'OR-RC-1' })).status, 201);
  const mine = (await rita.get('/api/members/me')).data.data;
  assert.deepEqual([mine.savings.transactions[0].recordedBy, mine.savings.transactions[0].recordedByPosition], ['Lorna Cruz', 'Treasurer']);
  const officeView = (await office.get(`/api/members/${memberId}/savings`)).data.data[0];
  assert.deepEqual([officeView.recordedBy, officeView.recordedByPosition], ['Lorna Cruz', 'Treasurer']);

  // Machinery: a fee paid in part when the work is recorded, then more, then a payment voided; the member is told each time.
  const recorded = await office.post('/api/machinery/services', {
    machineryId: 'RT-01', serviceType: 'Rotavator', serviceDate: '2026-06-10', croppingPeriod: '1st', year: 2026,
    clientCategory: 'member', memberDatabaseId: memberId, areaHa: '1', amountPaid: '1000', paymentDate: '2026-06-10',
  });
  assert.equal(recorded.status, 201, JSON.stringify(recorded.data));
  const serviceId = recorded.data.service.id;
  assert.equal(recorded.data.service.feeAmount, '3800.00');
  const paid = await office.post(`/api/machinery/services/${serviceId}/payments`, { amount: '800', paymentDate: '2026-06-15' });
  assert.equal(paid.status, 201, JSON.stringify(paid.data));
  assert.deepEqual(paid.data.payments.map((payment) => [payment.amount, payment.recordedBy, payment.recordedByPosition]), [['1000.00', 'Lorna Cruz', 'Treasurer'], ['800.00', 'Lorna Cruz', 'Treasurer']]);
  const told = await notes('machinery_payment');
  assert.equal(told.length, 2);
  assert.equal(told[0].title, 'Machinery payment recorded');
  assert.equal(told[1].message, 'A payment of PHP 800.00 for Rotavator by Rotavator w/ Tractor 1 on June 10, 2026 was recorded on June 15, 2026. Balance: PHP 2,000.00.');
  assert.equal(told[1].link, '/transaction');
  await waitForMail((mail) => mail.to === 'rita.resibo@example.com' && mail.subject === 'ACIFAC machinery payment recorded' && /PHP 800\.00/.test(mail.text));
  const history = (await rita.get('/api/members/me')).data.data.machineryPayments;
  assert.deepEqual(history.map((row) => [row.amount, row.balanceAfter, row.serviceType, row.machineryName, row.recordedBy]), [
    ['800.00', '2000.00', 'Rotavator', 'Rotavator w/ Tractor 1', 'Lorna Cruz'], ['1000.00', '2800.00', 'Rotavator', 'Rotavator w/ Tractor 1', 'Lorna Cruz'],
  ]);
  const voided = await office.request('DELETE', `/api/machinery/services/${serviceId}/payments/${paid.data.payments[1].id}`);
  assert.equal(voided.status, 200, JSON.stringify(voided.data));
  assert.match((await notes('machinery_payment_voided'))[0].message, /^The PHP 800\.00 payment of June 15, 2026 for Rotavator .* was cancelled by the office\. Balance: PHP 2,800\.00\.$/);
  // A non-member's payment tells nobody.
  const before = Number((await pool.query(`SELECT COUNT(*) FROM notifications WHERE type = 'machinery_payment'`)).rows[0].count);
  const guest = await office.post('/api/machinery/services', {
    machineryId: 'RT-01', serviceType: 'Rotavator', serviceDate: '2026-06-11', croppingPeriod: '1st', year: 2026,
    clientCategory: 'non_member', clientName: 'Walang Account', areaHa: '1', amountPaid: '500',
  });
  assert.equal(guest.status, 201, JSON.stringify(guest.data));
  assert.equal(Number((await pool.query(`SELECT COUNT(*) FROM notifications WHERE type = 'machinery_payment'`)).rows[0].count), before);

  // Loyalty: 5 years today is a milestone, told once (notification and email).
  await refreshLoyaltyMilestones();
  await refreshLoyaltyMilestones();
  const milestone = await notes('loyalty_milestone');
  assert.equal(milestone.length, 1);
  assert.equal(milestone[0].title, '5 years as a member');
  assert.match(milestone[0].message, /^Congratulations! On .+ you completed 5 years as a member of ACIFAC\./);
  await waitForMail((mail) => mail.to === 'rita.resibo@example.com' && mail.subject === 'ACIFAC: 5 years as a member');

  // Good standing: no activity to attend and no late payment.
  const standing = async (query = '') => (await office.get(`/api/members/loyalty?asOf=${today}${query}`)).data.data.members.find((row) => row.id === memberId);
  let row = await standing();
  assert.deepEqual([row.years, row.standing.goodStanding, row.standing.attendanceRate, row.standing.reasons], [5, true, null, []]);
  // Missing the one activity she had to attend in the last 12 months takes her out of good standing.
  const training = (await office.post('/api/attendance/activities', { title: 'Loyalty Test Training', category: 'education_training', activityDate: shift(-3), startTime: '08:00', endTime: '10:00', venue: 'Hall', attendeeScope: 'selected', memberIds: [memberId] })).data.data.id;
  assert.equal((await office.post(`/api/attendance/activities/${training}/finalize`)).status, 200);
  row = await standing();
  assert.deepEqual([row.standing.goodStanding, row.standing.attended, row.standing.eligible, row.standing.attendanceRate], [false, 0, 1, 0]);
  assert.deepEqual(row.standing.reasons, ['Attended 0 of 1 activities (0%, 75% needed)']);
  assert.equal((await standing('&minAttendance=0')).standing.goodStanding, true, 'the office can lower the attendance needed');
  assert.equal((await office.get(`/api/members/loyalty?asOf=${today}&minAttendance=120`)).status, 400);
});

test('loans: the loan policy at release: 2 hectares in the first year of loans; savings, 2% Capital Build-Up and PCIC insurance taken from the proceeds', { skip }, async () => {
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const shift = (days) => { const d = new Date(`${todayDateOnly()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const cents = (value) => Math.round(Number(value) * 100);
  const office = new Client('10.0.60.1');
  assert.equal((await office.post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'AdminPass1!' })).status, 200);
  // Lito farms 3 hectares and has no loan yet, so he is in his first year of loans. He has no login: he is emailed at his member record.
  const memberId = (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status, farm_area_ha)
     VALUES ('LOAN-POLICY-1', 'Lito', 'Bagong', 'lito.bagong@acifac.ph', '09179990001', 'Purok 4, Amnay', '2024-01-01', 0, 'active', 3) RETURNING id`
  )).rows[0].id;
  const quote = async (amount, extra = {}) => {
    const response = await office.post('/api/loans/quote', { amount, farmArea: '3', memberId, ...extra });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data.quote;
  };
  let q = await quote('150000');
  assert.deepEqual([q.maximumEligibleAmount, q.eligibleFarmArea, q.withinLimit, q.firstLoanYear.inFirstYear, q.firstLoanYear.limited, q.firstLoanYear.endsOn], ['100000.00', '2', false, true, true, null]);
  assert.deepEqual(q.deductions, { savings: '1000.00', capitalBuildUp: '3000.00', pcicInsurance: '50.00', total: '4050.00', cashReleased: '145950.00', paidAtRelease: '0.00' });
  q = await quote('20000', { inKindAmount: '20000' });
  assert.deepEqual([q.deductions.total, q.deductions.cashReleased, q.deductions.paidAtRelease], ['950.00', '0.00', '950.00'], 'farm inputs are not cash');

  // Applications as the forms save them (pending), for a cash or in-kind loan.
  const pendingRequest = async (amount, loanMode = 'cash', inKindItems = []) => (await pool.query(
    `INSERT INTO loan_requests (member_id, member_number, member_name, loan_type, amount, term, purpose, borrower_phone, borrower_address, farm_area, loan_mode,
       maximum_eligible_amount, interest_rate, calculated_interest, total_repayment, in_kind_items, status)
     VALUES ($1, 'LOAN-POLICY-1', 'Lito Bagong', 'agricultural', $2::numeric, 6, 'Palay', '09179990001', 'Purok 4, Amnay', 3, $3,
       150000, 15, ROUND($2::numeric * 0.15, 2), ROUND($2::numeric * 1.15, 2), $4::jsonb, 'pending') RETURNING id`,
    [memberId, amount, loanMode, JSON.stringify(inKindItems)]
  )).rows[0].id;

  // One for 3 hectares (sent before the rule) cannot be approved in the first year.
  const big = await pendingRequest('150000');
  const refused = await office.patch(`/api/admin/loan-requests/${big}`, { status: 'approved' });
  assert.equal(refused.status, 400, JSON.stringify(refused.data));
  assert.match(refused.data.message, /^In a member's first year of loans \(counted from their first loan\), a loan may cover at most 2 hectares, so at most PHP 100,000\.00 can be lent\./);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM loans WHERE member_id = $1', [memberId])).rows[0].n, 0, 'nothing was released');
  assert.equal((await office.patch(`/api/admin/loan-requests/${big}`, { status: 'declined', reason: 'Over 2 hectares in the first year of loans' })).status, 200);

  // Lito already holds all but PHP 300 of what the 10% share capital limit allows:
  // the maximum, 10% of the total with his own, is then his share plus PHP 300.
  const others = cents((await pool.query(`SELECT COALESCE(SUM(share_capital), 0) AS total FROM members WHERE status <> 'archived' AND id <> $1`, [memberId])).rows[0].total);
  const held = Math.floor((others - 300000) / 9) / 100;
  await pool.query(`INSERT INTO share_contributions (member_id, amount, contribution_date, payment_method, notes) VALUES ($1, $2::numeric, '2024-01-01', 'Cash', 'test: near the limit')`, [memberId, held.toFixed(2)]);
  await pool.query('UPDATE members SET share_capital = $2::numeric WHERE id = $1', [memberId, held.toFixed(2)]);

  // Approving PHP 50,000: PHP 500 savings, PHP 1,000 Capital Build-Up (PHP 300 share capital, PHP 700 savings) and PHP 50 PCIC.
  const small = await pendingRequest('50000');
  const approved = await office.patch(`/api/admin/loan-requests/${small}`, { status: 'approved' });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  const loan = (await office.get(`/api/admin/loans/${approved.data.loanId}`)).data.loan;
  assert.deepEqual([loan.savingsDeducted, loan.capitalBuildUp, loan.capitalBuildUpToSavings, loan.pcicInsurance, loan.cashReleased, loan.paidAtRelease],
    ['500.00', '1000.00', '700.00', '50.00', '48450.00', '0.00']);
  const savings = (await pool.query('SELECT amount, payment_method, reference_number FROM savings_transactions WHERE member_id = $1 ORDER BY id', [memberId])).rows;
  assert.deepEqual(savings.map((row) => [row.amount, row.payment_method, row.reference_number]), [['500.00', 'Loan deduction', `${loan.id}-SAV`], ['700.00', 'Loan deduction', `${loan.id}-CBU`]]);
  const cbu = (await pool.query('SELECT amount FROM share_contributions WHERE member_id = $1 AND reference_number = $2', [memberId, `${loan.id}-CBU`])).rows;
  assert.deepEqual(cbu.map((row) => row.amount), ['300.00']);
  const audit = (await pool.query(`SELECT new_values -> 'deductions' AS deductions FROM audit_logs WHERE action = 'LOAN_APPROVED' AND entity_id = $1`, [String(small)])).rows[0].deductions;
  assert.deepEqual(audit, { savings: '500.00', capital_build_up: '1000.00', capital_build_up_to_savings: '700.00', pcic_insurance: '50.00', cash_released: '48450.00' });
  const mail = await waitForMail((sent) => sent.to === 'lito.bagong@acifac.ph' && sent.subject === 'ACIFAC loan application approved');
  assert.match(mail.text, /Taken from the loan proceeds:\nSavings: PHP 500\.00\nCapital Build-Up \(2%\): PHP 1,000\.00 \(PHP 700\.00 of it to savings, over the 10% share capital limit\)\nPCIC life insurance: PHP 50\.00\nCash you receive: PHP 48,450\.00/);

  // His first year of loans now runs until 12 months after this loan.
  const endsOn = (await pool.query(`SELECT TO_CHAR(($1::date + INTERVAL '12 months')::date, 'YYYY-MM-DD') AS d`, [loan.dateApproved])).rows[0].d;
  assert.deepEqual([(await quote('150000')).firstLoanYear.endsOn, (await office.get('/api/admin/loans?limit=100')).data.loans.find((row) => row.id === loan.id).firstLoanYearEnds], [endsOn, endsOn]);

  // An in-kind loan has no cash: the PHP 950 of deductions is paid at release. Of the PHP 400
  // Capital Build-Up only the room left goes to share capital: the PHP 300 above raised the
  // total, so the maximum rose by a tenth of it; the rest goes to savings.
  await settleOpenLoans(memberId);
  const roomCents = Math.round((await office.get(`/api/members/${memberId}`)).data.data.shareDetails.remaining * 100);
  assert.ok(roomCents > 0 && roomCents < 40000, `a little room came back (${roomCents} centavos)`);
  const inKind = await pendingRequest('20000', 'in-kind', [{ item: 'Urea', description: '', quantity: '10', unit: 'bags', unitPrice: '2000' }]);
  const inKindApproved = await office.patch(`/api/admin/loan-requests/${inKind}`, { status: 'approved' });
  assert.equal(inKindApproved.status, 200, JSON.stringify(inKindApproved.data));
  const inKindLoan = (await office.get(`/api/admin/loans/${inKindApproved.data.loanId}`)).data.loan;
  assert.deepEqual([inKindLoan.savingsDeducted, inKindLoan.capitalBuildUp, inKindLoan.capitalBuildUpToSavings, inKindLoan.cashReleased, inKindLoan.paidAtRelease],
    ['500.00', '400.00', ((40000 - roomCents) / 100).toFixed(2), '0.00', '950.00']);

  // After the first year of loans the whole farm counts.
  await pool.query(
    `INSERT INTO loans (loan_number, member_id, member_name, loan_type, amount, balance, interest_rate, term, status, date_approved, due_date, monthly_payment, calculated_interest, total_repayment, repayment)
     VALUES ('L-POLICY-OLD', $1, 'Lito Bagong', 'agricultural', 5000, 0, 15, 6, 'paid', $2, $3, 5750, 750, 5750, 'single')`,
    [memberId, shift(-800), shift(-620)]
  );
  q = await quote('150000');
  assert.deepEqual([q.maximumEligibleAmount, q.eligibleFarmArea, q.withinLimit, q.firstLoanYear.inFirstYear, q.firstLoanYear.limited], ['150000.00', '3', true, false, false]);
});

test('pay online: GCash or Maya with a screenshot; AI reads it, the office checks its own app and approves or rejects', { skip }, async () => {
  const { hashPassword } = await import('../src/utils/password.js');
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();
  const shift = (days) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
  const office = new Client('10.0.70.1');
  assert.equal((await office.post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'AdminPass1!' })).status, 200);
  const adminId = (await pool.query(`SELECT id FROM users WHERE username = 'testadmin'`)).rows[0].id;
  const addMember = async (number, first) => (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status)
     VALUES ($1, $2, 'Online', $3, '09170007777', 'Purok 7', '2022-01-01', 0, 'active') RETURNING id`,
    [number, first, `${first.toLowerCase()}.online@acifac.ph`]
  )).rows[0].id;
  const [olive, paolo] = [await addMember('PAY-ONLINE-1', 'Olive'), await addMember('PAY-ONLINE-2', 'Paolo')];
  const login = async (memberId, username, ip) => {
    const userId = (await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, $2, NULL, $3, 'MEMBER', 'ACTIVE') RETURNING id`, [memberId, username, await hashPassword('OnlinePass1!')])).rows[0].id;
    const client = new Client(ip);
    assert.equal((await client.post('/api/auth/login', { usernameOrEmail: username, password: 'OnlinePass1!' })).status, 200);
    return { userId, client };
  };
  const { userId: oliveUser, client: member } = await login(olive, 'olive.online', '10.0.70.2');
  const { client: other } = await login(paolo, 'paolo.online', '10.0.70.3');
  const notes = async (userId, type) => (await pool.query('SELECT title, message, severity, link FROM notifications WHERE user_id = $1 AND type = $2 ORDER BY id', [userId, type])).rows;
  let shots = 0;
  const screenshot = () => { shots += 1; return Buffer.concat([PNG, Buffer.from([0xa0, shots])]); };
  const pay = (client, fields, file = screenshot()) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) for (const item of [value].flat()) form.append(key, String(item));
    form.append('proof', new Blob([file], { type: 'image/png' }), 'gcash.png');
    return client.request('POST', '/api/payment-submissions', { form });
  };
  const channelForm = (fields, qr = null) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    if (qr) form.append('qr', new Blob([qr], { type: 'image/png' }), 'qr.png');
    return form;
  };
  const receipt = (changes = {}) => ({
    isPaymentReceipt: true, app: 'GCash', status: 'successful', amount: '5000.00', referenceNumber: '1009000011111', date: today,
    recipientName: 'AC****C', recipientNumber: '+63 917 *** 4567', confidence: 95, ...changes,
  });
  const codes = (row) => row.flags.map((flag) => flag.code);

  // 1. The office sets up the cooperative's GCash account in Settings; members see only the accounts that take payments.
  assert.deepEqual((await member.get('/api/payment-channels')).data.data, []);
  assert.equal((await member.request('PUT', '/api/payment-channels/GCash', { form: channelForm({ accountName: 'X', accountNumber: '09171234567', enabled: 'true' }) })).status, 403);
  const noQr = await office.request('PUT', '/api/payment-channels/GCash', { form: channelForm({ accountName: 'ACIFAC Cooperative', accountNumber: '0917 123 4567', enabled: 'true' }) });
  assert.equal(noQr.status, 400);
  assert.match(noQr.data.message, /Upload the GCash QR code/);
  assert.equal((await office.request('PUT', '/api/payment-channels/GCash', { form: channelForm({ accountName: 'ACIFAC Cooperative', accountNumber: '02 8123 4567', enabled: 'true' }, PNG) })).status, 400, 'a mobile number');
  const saved = await office.request('PUT', '/api/payment-channels/GCash', { form: channelForm({ accountName: 'ACIFAC Cooperative', accountNumber: '+63 917 123 4567', enabled: 'true' }, PNG) });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual([saved.data.data.accountNumber, saved.data.data.enabled, saved.data.data.hasQr], ['09171234567', true, true]);
  assert.deepEqual((await member.get('/api/payment-channels')).data.data, [{ channel: 'GCash', accountName: 'ACIFAC Cooperative', accountNumber: '09171234567', enabled: true, hasQr: true }]);
  const qr = await member.request('GET', '/api/payment-channels/GCash/qr', { raw: true });
  assert.equal(qr.status, 200);
  assert.deepEqual(Buffer.from(await qr.arrayBuffer()), PNG);
  assert.equal((await member.request('GET', '/api/payment-channels/Maya/qr', { raw: true })).status, 404, 'Maya is not set up');
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM audit_logs WHERE action = 'PAYMENT_CHANNEL_UPDATED'`)).rows[0].n, 1);

  // 2. Olive has a PHP 20,000 loan (PHP 23,000 with interest) and a PHP 500 transfer fee to pay.
  const requestId = (await pool.query(
    `INSERT INTO loan_requests (member_id, member_number, member_name, loan_type, amount, term, purpose, borrower_phone, borrower_address, farm_area, loan_mode,
       maximum_eligible_amount, interest_rate, calculated_interest, total_repayment, in_kind_items, status)
     VALUES ($1, 'PAY-ONLINE-1', 'Olive Online', 'agricultural', 20000, 6, 'Palay', '09170007777', 'Purok 7', 1, 'cash', 50000, 15, 3000, 23000, '[]'::jsonb, 'pending') RETURNING id`,
    [olive]
  )).rows[0].id;
  const approvedLoan = await office.patch(`/api/admin/loan-requests/${requestId}`, { status: 'approved' });
  assert.equal(approvedLoan.status, 200, JSON.stringify(approvedLoan.data));
  const loanId = approvedLoan.data.loanId;
  assert.equal((await office.post('/api/dues/transfer-fee', { memberId: olive, transferTo: 'Omar Online (son)' })).status, 201);
  let mine = (await member.get('/api/payment-submissions/me')).data;
  assert.deepEqual(mine.payable.loans.map((loan) => [loan.id, loan.amountDueNow, loan.payableNow]), [[loanId, 23000, 23000]]);
  assert.deepEqual(mine.payable.dues.map((due) => [due.kind, due.amount]), [['transfer_fee', 500]]);
  assert.deepEqual(mine.channels.map((channel) => channel.channel), ['GCash']);
  const feeId = mine.payable.dues[0].id;

  // 3. Olive pays PHP 5,000 of the loan by GCash and reports it. AI reads the screenshot: it agrees with everything.
  stubProofReading = receipt();
  const base = { purpose: 'loan', loanId, amount: '5000', channel: 'GCash', referenceNumber: '1009 0000 11111', paidOn: today };
  assert.equal((await pay(member, { ...base, channel: 'Maya' })).status, 400, 'Maya is not set up');
  assert.equal((await pay(member, base, Buffer.from('not a picture'))).status, 400);
  assert.equal((await pay(member, { ...base, amount: '23000.01' })).status, 400, 'more than is owed');
  assert.equal((await pay(member, { ...base, paidOn: shift(1) })).status, 400, 'not in the future');
  assert.equal((await pay(member, { ...base, referenceNumber: '12-3' })).status, 400, 'a reference number');
  assert.equal((await pay(other, base)).status, 400, 'only her own loan');
  assert.equal((await office.request('POST', '/api/payment-submissions', { form: new FormData() })).status, 403, 'members report payments');
  const loanPay = await pay(member, base);
  assert.equal(loanPay.status, 201, JSON.stringify(loanPay.data));
  assert.deepEqual([loanPay.data.data.reference, loanPay.data.data.status, loanPay.data.data.reading, loanPay.data.data.flags], ['1009000011111', 'pending', undefined, undefined], 'what AI found is for the office');
  assert.equal((await pay(member, { ...base, amount: '100' })).status, 409, 'a reference number is reported once');
  const officeNote = (await notes(adminId, 'online_payment_submitted')).at(-1);
  assert.deepEqual([officeNote.title, officeNote.link, officeNote.severity], ['GCash payment to check', '/admin/online-payments', 'info']);
  assert.match(officeNote.message, /^Olive Online reported a GCash payment of PHP 5,000\.00 for loan \S+ \(reference 1009000011111\)\. Check the cooperative's GCash app before approving\.$/);
  mine = (await member.get('/api/payment-submissions/me')).data;
  assert.equal(mine.payable.loans[0].payableNow, 18000, 'what the office is checking is not owed twice');
  assert.equal((await pay(member, { ...base, referenceNumber: '1009000022222', amount: '18000.01' })).status, 400);

  // 4. The transfer fee: the screenshot shows another amount, sent to another number.
  stubProofReading = receipt({ amount: '450.00', referenceNumber: '1009000033333', recipientNumber: '0999 *** 0000' });
  const duesPay = await pay(member, { purpose: 'dues', dueIds: [feeId], channel: 'GCash', referenceNumber: '1009000033333', paidOn: today });
  assert.equal(duesPay.status, 201, JSON.stringify(duesPay.data));
  assert.equal(duesPay.data.data.amount, 500, 'dues are paid in full');
  assert.deepEqual((await member.get('/api/payment-submissions/me')).data.payable.dues, [], 'dues in a payment being checked cannot be chosen again');
  assert.equal((await pay(member, { purpose: 'dues', dueIds: [feeId], channel: 'GCash', referenceNumber: '1009000044444', paidOn: today })).status, 400);
  assert.equal((await notes(adminId, 'online_payment_submitted')).at(-1).severity, 'warning', 'the office is told problems were found');

  // 5. A savings deposit while AI is busy is still sent. Its reference number is on a deposit the office recorded.
  assert.equal((await office.post('/api/members/savings', { memberId: paolo, amount: '200', date: today, paymentMethod: 'Cash', reference: 'OR-5555-123' })).status, 201);
  stubMode = 'fail';
  const savingsPay = await pay(member, { purpose: 'savings', amount: '1000', channel: 'GCash', referenceNumber: 'or5555123', paidOn: shift(-10) });
  stubMode = 'ok';
  assert.equal(savingsPay.status, 201, JSON.stringify(savingsPay.data));

  // 6. The office's queue: oldest first, with what AI read and the problems found.
  assert.equal((await member.get('/api/payment-submissions')).status, 403);
  const queue = (await office.get('/api/payment-submissions')).data;
  const ours = queue.data.filter((row) => row.memberId === olive);
  assert.deepEqual(ours.map((row) => [row.purpose, row.amount, row.status]), [['loan', 5000, 'pending'], ['dues', 500, 'pending'], ['savings', 1000, 'pending']]);
  const [loanRow, duesRow, savingsRow] = ours;
  assert.deepEqual(codes(loanRow), []);
  assert.equal(loanRow.reading.amount, '5000.00');
  assert.deepEqual(codes(duesRow), ['amount_mismatch', 'wrong_recipient']);
  assert.deepEqual(duesRow.dues.map((due) => [due.kind, due.amount]), [['transfer_fee', 500]]);
  assert.deepEqual(codes(savingsRow), ['reference_recorded', 'not_read', 'old_payment']);
  assert.equal(savingsRow.flags[0].message, 'Reference number OR5555123 is already on a savings record.');
  assert.equal(queue.counts.pending, 3);
  assert.equal((await office.get('/api/admin/dashboard')).data.stats.pendingOnlinePayments, 3);
  // The screenshot: the office and the member who sent it, nobody else.
  const proof = await office.request('GET', `/api/payment-submissions/${loanRow.id}/proof`, { raw: true });
  assert.equal(proof.status, 200);
  assert.equal(proof.headers.get('content-type'), 'image/png');
  assert.equal((await member.request('GET', `/api/payment-submissions/${loanRow.id}/proof`, { raw: true })).status, 200);
  assert.equal((await other.request('GET', `/api/payment-submissions/${loanRow.id}/proof`, { raw: true })).status, 404);
  // AI reads the savings screenshot again, now that it is available.
  stubProofReading = receipt({ amount: '1000.00', referenceNumber: 'OR5555123', date: shift(-10) });
  const reread = await office.post(`/api/payment-submissions/${savingsRow.id}/read-again`);
  assert.equal(reread.status, 200, JSON.stringify(reread.data));
  assert.deepEqual(codes(reread.data.data), ['reference_recorded', 'old_payment']);

  // 7. Approving: only once the treasurer saw the money in the cooperative's GCash app. It is recorded as the office records a payment.
  const noCheck = await office.post(`/api/payment-submissions/${loanRow.id}/approve`, {});
  assert.equal(noCheck.status, 400);
  assert.match(noCheck.data.message, /Check the cooperative's GCash or Maya app first/);
  const approved = await office.post(`/api/payment-submissions/${loanRow.id}/approve`, { confirmed: true });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.equal(approved.data.data.status, 'approved');
  const loanPayment = (await pool.query('SELECT amount::text, payment_method, reference_number, payment_date::text, recorded_by FROM loan_payments WHERE id = $1', [approved.data.data.loanPaymentId])).rows[0];
  assert.deepEqual(loanPayment, { amount: '5000.00', payment_method: 'GCash', reference_number: '1009000011111', payment_date: today, recorded_by: adminId });
  assert.equal(Number((await office.get(`/api/admin/loans/${loanId}`)).data.loan.balance), 18000);
  assert.match((await notes(oliveUser, 'payment_recorded')).at(-1).message, /^Your GCash payment of PHP 5,000\.00 for loan \S+ was recorded\. Remaining balance: PHP 18,000\.00\.$/);
  await waitForMail((mail) => mail.to === 'olive.online@acifac.ph' && mail.subject === 'ACIFAC loan payment recorded');
  assert.equal((await office.post(`/api/payment-submissions/${loanRow.id}/approve`, { confirmed: true })).status, 409);
  assert.equal((await office.post(`/api/payment-submissions/${loanRow.id}/reject`, { reason: 'Too late' })).status, 409);

  // 8. Rejecting needs the reason; the member is told it, and the dues can be chosen again.
  assert.equal((await office.post(`/api/payment-submissions/${duesRow.id}/reject`, { reason: ' ' })).status, 400);
  const reason = 'Only PHP 450 arrived in our GCash, from another number.';
  const rejected = await office.post(`/api/payment-submissions/${duesRow.id}/reject`, { reason });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.data));
  const told = (await notes(oliveUser, 'online_payment_rejected')).at(-1);
  assert.deepEqual([told.title, told.severity, told.link], ['GCash payment not accepted', 'error', '/member/pay-online']);
  assert.equal(told.message, `Your GCash payment of PHP 500.00 for 1 due (reference 1009000033333) was not accepted: ${reason}`);
  const rejectionMail = await waitForMail((mail) => mail.to === 'olive.online@acifac.ph' && mail.subject === 'ACIFAC GCash payment not accepted');
  assert.match(rejectionMail.text, /Reason: Only PHP 450 arrived/);
  mine = (await member.get('/api/payment-submissions/me')).data;
  assert.equal(mine.submissions.find((row) => row.id === duesRow.id).reviewNotes, reason);
  assert.deepEqual(mine.payable.dues.map((due) => due.id), [feeId]);
  // She sends the rest and reports it again with the same reference number: allowed, since the first was rejected.
  stubProofReading = receipt({ amount: '500.00', referenceNumber: '1009000033333' });
  const resent = await pay(member, { purpose: 'dues', dueIds: [feeId], channel: 'GCash', referenceNumber: '1009000033333', paidOn: today });
  assert.equal(resent.status, 201, JSON.stringify(resent.data));
  assert.deepEqual(codes((await office.get('/api/payment-submissions')).data.data.find((row) => row.id === resent.data.data.id)), ['rejected_before']);
  // The office's Dues page still takes cash only: GCash comes in only through an approved online payment.
  const gcashAtOffice = await office.post('/api/dues/payments', { memberId: olive, dueIds: [feeId], paymentMethod: 'GCash', reference: 'X' });
  assert.deepEqual([gcashAtOffice.status, gcashAtOffice.data.message], [400, 'Dues are paid in cash only.']);
  const duesApproved = await office.post(`/api/payment-submissions/${resent.data.data.id}/approve`, { confirmed: true, notes: 'Seen in GCash at 2:10 PM' });
  assert.equal(duesApproved.status, 200, JSON.stringify(duesApproved.data));
  const duesPayment = (await pool.query('SELECT amount::text, payment_method, reference_number FROM member_dues_payments WHERE id = $1', [duesApproved.data.data.duesPaymentId])).rows[0];
  assert.deepEqual(duesPayment, { amount: '500.00', payment_method: 'GCash', reference_number: '1009000033333' });
  assert.equal((await pool.query('SELECT payment_id FROM member_dues WHERE id = $1', [feeId])).rows[0].payment_id, duesApproved.data.data.duesPaymentId);
  assert.match((await notes(oliveUser, 'dues_paid')).at(-1).message, /^A GCash payment of PHP 500\.00 for 1 due was recorded on /);

  // 9. The savings deposit, dated the day she paid.
  const savingsApproved = await office.post(`/api/payment-submissions/${savingsRow.id}/approve`, { confirmed: true });
  assert.equal(savingsApproved.status, 200, JSON.stringify(savingsApproved.data));
  const deposit = (await pool.query('SELECT transaction_type, amount::text, payment_method, reference_number, transaction_date::text FROM savings_transactions WHERE id = $1', [savingsApproved.data.data.savingsTransactionId])).rows[0];
  assert.deepEqual(deposit, { transaction_type: 'deposit', amount: '1000.00', payment_method: 'GCash', reference_number: 'OR5555123', transaction_date: shift(-10) });
  assert.deepEqual((await office.get('/api/payment-submissions?status=all')).data.counts, { pending: 0, approved: 3, rejected: 1 });
  assert.equal((await office.get('/api/payment-submissions?status=bogus')).status, 400);
  assert.deepEqual((await pool.query(`SELECT action, COUNT(*)::int AS n FROM audit_logs WHERE module = 'Online Payments' GROUP BY action ORDER BY action`)).rows,
    [{ action: 'ONLINE_PAYMENT_APPROVED', n: 3 }, { action: 'ONLINE_PAYMENT_REJECTED', n: 1 }, { action: 'ONLINE_PAYMENT_SUBMITTED', n: 4 }, { action: 'PAYMENT_CHANNEL_UPDATED', n: 1 }]);
  // The member's list: every payment she reported, newest first, with the office's decision and nothing AI found.
  mine = (await member.get('/api/payment-submissions/me')).data;
  assert.deepEqual(mine.submissions.map((row) => [row.purpose, row.status]), [['dues', 'approved'], ['savings', 'approved'], ['dues', 'rejected'], ['loan', 'approved']]);
  assert.ok(mine.submissions.every((row) => row.reading === undefined && row.flags === undefined));

  // 10. With GCash turned off, members can no longer pay by it.
  assert.equal((await office.request('PUT', '/api/payment-channels/GCash', { form: channelForm({ accountName: 'ACIFAC Cooperative', accountNumber: '09171234567', enabled: 'false' }) })).status, 200);
  assert.deepEqual((await member.get('/api/payment-channels')).data.data, []);
  assert.equal((await pay(member, { purpose: 'savings', amount: '100', channel: 'GCash', referenceNumber: '1009000055555', paidOn: today })).status, 400);
});

test('member ID cards: a random code in the QR, printing, reissue, lookup by scan and check-in at the door', { skip }, async () => {
  const { hashPassword } = await import('../src/utils/password.js');
  const { todayDateOnly } = await import('../src/utils/dates.js');
  const today = todayDateOnly();
  const shift = (days) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
  const office = new Client('10.0.80.1');
  assert.equal((await office.post('/api/auth/login', { usernameOrEmail: 'testadmin', password: 'AdminPass1!' })).status, 200);
  const addMember = async (number, first, status = 'active') => (await pool.query(
    `INSERT INTO members (member_number, first_name, last_name, email, phone, address, membership_date, share_capital, status)
     VALUES ($1, $2, 'Card', $3, '09170008888', 'Purok 8', '2021-03-15', 0, $4) RETURNING id, id_token, id_issued_at`,
    [number, first, `${first.toLowerCase()}.card@acifac.ph`, status]
  )).rows[0];
  const [ivy, jun, kai, lim] = [await addMember('CARD-001', 'Ivy'), await addMember('CARD-002', 'Jun'), await addMember('CARD-003', 'Kai'), await addMember('CARD-004', 'Lim', 'inactive')];

  // 1. Every member has a code of their own: those added before the cards (filled in by the migration) and new ones.
  const codes = (await pool.query(`SELECT COUNT(*)::int AS members, COUNT(DISTINCT id_token)::int AS codes, COUNT(*) FILTER (WHERE id_token !~ '^[0-9a-f]{32}$')::int AS bad FROM members`)).rows[0];
  assert.deepEqual([codes.codes, codes.bad], [codes.members, 0]);
  await assert.rejects(pool.query('UPDATE members SET id_token = $1 WHERE id = $2', [ivy.id_token, jun.id]), (error) => error.code === '23505');
  await assert.rejects(pool.query(`UPDATE members SET id_token = 'not-a-code' WHERE id = $1`, [jun.id]), (error) => error.code === '23514');

  // 2. The card: name, member number, member since, photo and the QR, which holds the code only.
  await pool.query(`UPDATE members SET profile_photo = 'local://member-photos/card/ivy.png' WHERE id = $1`, [ivy.id]);
  const card = await office.get(`/api/members/${ivy.id}/id-card`);
  assert.equal(card.status, 200, JSON.stringify(card.data));
  assert.deepEqual(
    [card.data.data.name, card.data.data.memberNumber, card.data.data.memberSince, card.data.data.status, card.data.data.qr, card.data.data.photo],
    ['Ivy Card', 'CARD-001', '2021-03-15', 'active', `ACIFAC:${ivy.id_token.toUpperCase()}`, `/api/members/${ivy.id}/documents/photo`]
  );
  assert.equal((await office.get(`/api/members/${jun.id}/id-card`)).data.data.photo, null, 'no 2x2 photo on file');
  assert.equal((await office.get('/api/members/999999/id-card')).status, 404);

  // 3. The batch print: active members by name, or every member not terminated; search and membership dates.
  const batch = (search) => office.get(`/api/members/id-cards?${search}`);
  assert.deepEqual((await batch('search=CARD-00')).data.data.map((row) => row.memberNumber), ['CARD-001', 'CARD-002', 'CARD-003']);
  const all = (await batch('search=CARD-00&status=all')).data;
  assert.deepEqual([all.data.map((row) => row.memberNumber), all.total], [['CARD-001', 'CARD-002', 'CARD-003', 'CARD-004'], 4]);
  assert.ok(all.data.every((row) => row.qr === `ACIFAC:${row.token.toUpperCase()}`));
  assert.equal((await batch('search=CARD-00&joinedFrom=2021-03-15&joinedTo=2021-03-15')).data.data.length, 3);
  assert.equal((await batch('search=CARD-00&joinedFrom=2021-03-16')).data.data.length, 0);
  assert.equal((await batch('status=bogus')).status, 400);
  assert.equal((await batch('joinedTo=2021-02-30')).status, 400);

  // 4. A scanned card finds its member, with or without "ACIFAC:".
  const found = await office.get(`/api/members/by-qr/${encodeURIComponent(`ACIFAC:${jun.id_token}`)}`);
  assert.deepEqual([found.status, found.data.data.id, found.data.data.name, found.data.data.memberNumber, found.data.data.hasPhoto], [200, jun.id, 'Jun Card', 'CARD-002', false]);
  assert.equal((await office.get(`/api/members/by-qr/${jun.id_token.toUpperCase()}`)).data.data.id, jun.id);
  const notCard = await office.get(`/api/members/by-qr/${encodeURIComponent('https://example.com/pay')}`);
  assert.deepEqual([notCard.status, notCard.data.message], [400, 'This QR code is not an ACIFAC member ID.']);
  assert.equal((await office.get(`/api/members/by-qr/${'0'.repeat(32)}`)).status, 404);

  // 5. A member reaches their own card only; the office's card endpoints are not theirs.
  const ivyUser = (await pool.query(`INSERT INTO users (member_id, username, email, password_hash, role, account_status) VALUES ($1, 'ivy.card', NULL, $2, 'MEMBER', 'ACTIVE') RETURNING id`, [ivy.id, await hashPassword('IvyPass1!')])).rows[0].id;
  const ivyClient = new Client('10.0.80.2');
  assert.equal((await ivyClient.post('/api/auth/login', { usernameOrEmail: 'ivy.card', password: 'IvyPass1!' })).status, 200);
  const mine = (await ivyClient.get('/api/members/me/id-card')).data.data;
  assert.deepEqual([mine.memberId, mine.qr, mine.photo], [ivy.id, `ACIFAC:${ivy.id_token.toUpperCase()}`, '/api/members/me/documents/photo']);
  for (const url of [`/api/members/${jun.id}/id-card`, '/api/members/id-cards', `/api/members/by-qr/${jun.id_token}`]) assert.equal((await ivyClient.get(url)).status, 403, url);
  assert.equal((await ivyClient.post(`/api/members/${ivy.id}/id-card/reissue`, {})).status, 403);
  assert.equal((await office.get('/api/members/me/id-card')).status, 403);
  assert.equal((await new Client('10.0.80.3').get(`/api/members/by-qr/${jun.id_token}`)).status, 401);

  // 6. Reissuing a lost card: a new code, the old card stops working, the member is told; the codes never reach the audit log.
  const reissued = await office.post(`/api/members/${ivy.id}/id-card/reissue`, { reason: 'Lost at the market' });
  assert.equal(reissued.status, 200, JSON.stringify(reissued.data));
  const code = reissued.data.data.token;
  assert.match(code, /^[0-9a-f]{32}$/);
  assert.notEqual(code, ivy.id_token);
  assert.ok(new Date(reissued.data.data.issuedAt) > new Date(ivy.id_issued_at));
  assert.equal((await office.get(`/api/members/by-qr/${ivy.id_token}`)).status, 404, 'the old card no longer works');
  assert.equal((await office.get(`/api/members/by-qr/${code}`)).data.data.id, ivy.id);
  assert.equal((await ivyClient.get('/api/members/me/id-card')).data.data.token, code, 'My ID shows the new code');
  const audits = (await pool.query(`SELECT * FROM audit_logs WHERE action = 'MEMBER_ID_CARD_REISSUED' AND entity_id = $1`, [String(ivy.id)])).rows;
  assert.equal(audits.length, 1);
  assert.equal(audits[0].description, 'Reissued the member ID card of Ivy Card (CARD-001): Lost at the market. The old card no longer works.');
  assert.ok(!JSON.stringify(audits[0]).includes(code) && !JSON.stringify(audits[0]).includes(ivy.id_token), 'no code in the audit log');
  assert.ok(audits[0].old_values.id_issued_at < audits[0].new_values.id_issued_at);
  assert.deepEqual((await pool.query(`SELECT title, link FROM notifications WHERE user_id = $1 AND type = 'member_id_reissued'`, [ivyUser])).rows,
    [{ title: 'Your member ID card was replaced', link: '/member-profile' }]);
  const logEntry = (await ivyClient.get('/api/members/me/activity?category=profile')).data.data.find((row) => row.action === 'MEMBER_ID_CARD_REISSUED');
  assert.deepEqual([logEntry?.label, logEntry?.actor, logEntry?.description], ['Member ID card replaced', 'office', 'The office issued you a new member ID card. Your old card no longer works.']);
  // A terminated membership has no card.
  const mae = await addMember('CARD-005', 'Mae', 'archived');
  assert.equal((await office.get(`/api/members/${mae.id}/id-card`)).status, 409);
  assert.equal((await office.post(`/api/members/${mae.id}/id-card/reissue`, {})).status, 409);

  // 7. Check-in at the door: present until the start time, late after it, at the time of the scan.
  const meeting = { title: 'ID Card Meeting', category: 'meeting', activityDate: today, startTime: '00:00', endTime: '23:59', venue: 'ACIFAC Hall', attendeeScope: 'selected', memberIds: [ivy.id, jun.id, kai.id] };
  const created = await office.post('/api/attendance/activities', meeting);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.data.id;
  const scan = (token, activityId = id, client = office) => client.post(`/api/attendance/activities/${activityId}/scan`, { token });
  const first = await scan(`ACIFAC:${code}`);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const { record } = first.data.data;
  assert.match(record.checkInTime, /^\d{2}:\d{2}$/);
  assert.equal(record.status, record.checkInTime > '00:00' ? 'late' : 'present');
  assert.match(first.data.message, /^Ivy Card checked in at \d{1,2}:\d{2} [AP]M: (late|present)\.$/);
  assert.deepEqual([first.data.data.member.id, first.data.data.member.hasPhoto, first.data.data.activity.recorded], [ivy.id, true, 1]);
  // A second scan changes nothing.
  const again = await scan(`ACIFAC:${code}`);
  assert.deepEqual([again.status, again.data.data.alreadyCheckedIn, again.data.data.record], [200, true, record]);
  assert.match(again.data.message, /^Ivy Card already checked in at /);
  const rows = async () => (await pool.query(`SELECT member_id, attendance_status, TO_CHAR(check_in_time, 'HH24:MI') AS at, remarks, source FROM activity_attendance WHERE activity_id = $1 ORDER BY member_id`, [id])).rows;
  assert.deepEqual(await rows(), [{ member_id: ivy.id, attendance_status: record.status, at: record.checkInTime, remarks: '', source: 'scan' }]);
  // The old card, a QR that is not a member ID, and a member who need not attend are refused.
  assert.equal((await scan(`ACIFAC:${ivy.id_token}`)).status, 404);
  assert.equal((await scan('https://example.com/pay')).status, 400);
  assert.equal((await scan(undefined)).status, 400);
  const outsider = await scan(lim.id_token);
  assert.deepEqual([outsider.status, outsider.data.message], [400, 'Lim Card is not one of the members who must attend this activity.']);
  // Marked excused by hand before arriving: the scan checks him in and keeps the remarks.
  assert.equal((await office.request('PUT', `/api/attendance/activities/${id}/attendance`, { body: { records: [{ memberId: jun.id, status: 'excused', remarks: 'Said he would be away' }] } })).status, 200);
  const arrived = await scan(jun.id_token);
  assert.deepEqual([arrived.status, arrived.data.data.previousStatus], [201, 'excused']);
  assert.match(arrived.data.message, /\(was marked excused\)\.$/);
  const junRow = (await rows()).find((row) => row.member_id === jun.id);
  assert.deepEqual([['present', 'late'].includes(junRow.attendance_status), junRow.remarks, junRow.source], [true, 'Said he would be away', 'scan']);
  // The activity's history names each check-in; members cannot check anyone in.
  const history = (await office.get(`/api/attendance/activities/${id}/history`)).data.data;
  assert.ok(history.some((entry) => entry.action === 'ATTENDANCE_SCANNED' && entry.label === 'Checked in with member ID' && /^Ivy Card \(CARD-001\) checked in to "ID Card Meeting" with their member ID at /.test(entry.description)), JSON.stringify(history));
  assert.ok(history.some((entry) => entry.action === 'ATTENDANCE_UPDATED' && entry.from === 'excused' && /checked in with their member ID/.test(entry.description)));
  assert.equal((await scan(code, id, ivyClient)).status, 403);
  assert.equal((await office.get(`/api/attendance/activities/${id}/members?filter=unmarked`)).data.data.map((row) => row.memberId).join(), String(kai.id));

  // 8. Finalizing: Kai, never scanned, is recorded absent and gets the absence fine with the meeting dues; check-in closes.
  const finalized = await office.post(`/api/attendance/activities/${id}/finalize`);
  assert.equal(finalized.status, 200, JSON.stringify(finalized.data));
  assert.equal(finalized.data.data.markedAbsent, 1);
  const duesOf = async (memberId) => (await pool.query('SELECT kind, amount FROM member_dues WHERE activity_id = $1 AND member_id = $2 ORDER BY kind', [id, memberId])).rows.map((row) => `${row.kind} ${row.amount}`);
  assert.deepEqual(await duesOf(kai.id), ['absence_fine 400.00', 'savings 50.00']);
  assert.deepEqual(await duesOf(ivy.id), ['savings 50.00']);
  const closed = await scan(code);
  assert.deepEqual([closed.status, closed.data.message], [409, 'Attendance for this activity is final, so check-in is closed. Correct a record in the attendance list instead.']);

  // 9. Only on the day of the activity, and never for a cancelled one.
  const seminar = { ...meeting, title: 'ID Card Seminar', category: 'education_training', memberIds: [ivy.id] };
  const tomorrow = (await office.post('/api/attendance/activities', { ...seminar, activityDate: shift(1) })).data.data.id;
  const early = await scan(code, tomorrow);
  assert.equal(early.status, 400);
  assert.match(early.data.message, /^Check-in opens on the day of the activity, /);
  const lastWeek = (await office.post('/api/attendance/activities', { ...seminar, activityDate: shift(-7) })).data.data.id;
  const late = await scan(code, lastWeek);
  assert.equal(late.status, 400);
  assert.match(late.data.message, /^Scanning is only for check-in on the day of the activity\. Mark the attendance of .+ in the list instead\.$/);
  const rained = (await office.post('/api/attendance/activities', { ...seminar, title: 'ID Card Clean-up', category: 'community_development' })).data.data.id;
  assert.equal((await office.patch(`/api/attendance/activities/${rained}/cancel`, { reason: 'Heavy rain' })).status, 200);
  assert.equal((await scan(code, rained)).status, 409);
  assert.equal(Number((await pool.query('SELECT COUNT(*) FROM activity_attendance WHERE activity_id = ANY($1::int[])', [[tomorrow, lastWeek, rained]])).rows[0].count), 0);
});

test('settings: AFS files of each year, for administrators only', { skip }, async () => {
  const year = new Date().getFullYear() - 1;
  const upload = (name, fields, bytes = Buffer.from('%PDF-1.7 audited')) => {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: name.endsWith('.png') ? 'image/png' : 'application/pdf' }), name);
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    return admin.request('POST', '/api/afs', { form });
  };
  assert.equal((await new Client().get('/api/afs')).status, 401, 'signed-out visitors are refused');

  const statement = await upload('AFS signed.pdf', { year: String(year), title: 'Audited Financial Statement' });
  assert.equal(statement.status, 201, JSON.stringify(statement.data));
  assert.equal(statement.data.data.year, year);
  const notes = await upload('Notes to FS.pdf', { year: String(year - 1) });
  assert.equal(notes.data.data.title, 'Notes to FS', 'a blank title is the file name');
  assert.equal((await upload('fake.pdf', { year: String(year) }, Buffer.from('not a pdf'))).status, 400);
  assert.equal((await upload('future.pdf', { year: String(year + 2) })).status, 400);
  assert.equal((await upload('big.pdf', { year: String(year) }, Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(4 * 1024 * 1024)]))).status, 400, 'more than 4 MB is refused');

  const listed = (await admin.get('/api/afs')).data.data;
  assert.deepEqual(listed.map((row) => [row.year, row.title]), [[year, 'Audited Financial Statement'], [year - 1, 'Notes to FS']]);
  assert.equal((await admin.get(`/api/afs?year=${year - 1}`)).data.data.length, 1);
  const file = await admin.request('GET', `/api/afs/${statement.data.data.id}/file`, { raw: true });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'application/pdf');
  assert.equal(Buffer.from(await file.arrayBuffer()).toString(), '%PDF-1.7 audited');

  const moved = await admin.patch(`/api/afs/${notes.data.data.id}`, { year, title: 'Notes to Financial Statements' });
  assert.equal(moved.status, 200);
  assert.deepEqual([moved.data.data.year, moved.data.data.title], [year, 'Notes to Financial Statements']);
  assert.equal((await admin.request('DELETE', `/api/afs/${statement.data.data.id}`)).status, 200);
  assert.equal((await admin.request('GET', `/api/afs/${statement.data.data.id}/file`, { raw: true })).status, 404);
  assert.deepEqual((await admin.get('/api/afs')).data.data.map((row) => row.id), [notes.data.data.id]);
  const audit = (await pool.query(`SELECT action FROM audit_logs WHERE entity_type = 'audited_financial_statement' ORDER BY id`)).rows.map((row) => row.action);
  assert.deepEqual(audit, ['AFS_UPLOADED', 'AFS_UPLOADED', 'AFS_UPDATED', 'AFS_DELETED']);
});
