import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { answer, mockDatabase, mockEmailService, mockRequest, mockResponse } from '../helpers/http.js';

const db = mockDatabase();
jest.unstable_mockModule('../../src/config/db.js', () => db.module);
jest.unstable_mockModule('../../src/services/emailService.js', () => mockEmailService());
const { createAdminAccount } = await import('../../src/controllers/adminAccountController.js');

// accounts / members: who has the email (by: 'email') or the number (by: 'phone'), for the conflict checks.
function databaseHas({ usernameTaken = false, emailVerified = true, accounts = [], members = [] } = {}) {
  const holding = (rows) => (params) => ({ rows: rows.filter((row) => row.by === (String(params[0]).includes('@') ? 'email' : 'phone')) });
  answer(db.client.query, [
    ['SELECT 1 FROM users WHERE LOWER(username) = $1', { rows: usernameTaken ? [{ '?column?': 1 }] : [] }],
    ['FROM users u LEFT JOIN members m', holding(accounts)],
    ['FROM members WHERE', holding(members)],
    ['FROM contact_verifications', { rows: emailVerified ? [{ id: 5 }] : [] }],
    ['INSERT INTO users', (params) => ({ rows: [{ id: 30, username: params[0], email: params[1], phone: params[2], password_hash: params[3], role: 'ADMIN' }] })],
  ]);
}
const form = { fullName: 'Maria Santos', position: 'Secretary', username: 'maria.santos', email: 'maria@example.com', phone: '0917 123 4567', password: 'Admin123!', confirmPassword: 'Admin123!', emailVerificationId: 5 };
const create = (changes = {}) => mockRequest({ method: 'POST', body: { ...form, ...changes }, user: { id: 1, username: 'admin', role: 'ADMIN', full_name: 'Chair Person' } });
beforeEach(() => { jest.clearAllMocks(); databaseHas(); });

describe('Create administrator account (adminAccountController.createAdminAccount)', () => {
  test('creates the administrator once the email is verified', async () => {
    const res = mockResponse();
    await createAdminAccount(create(), res);
    expect(res.statusCode).toBe(201);
    expect(res.body.message).toBe('Maria Santos can now sign in as Secretary with the username maria.santos, the email or the mobile number, and must choose a new password at first sign-in.');
    const [, params] = db.client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO users'));
    expect(params[2]).toBe('09171234567');
    expect(res.body.user).not.toHaveProperty('password_hash');
  }, 30000);

  test('rejects an invalid email or mobile number', async () => {
    await expect(createAdminAccount(create({ email: 'maria@' }), mockResponse())).rejects.toMatchObject({ status: 400, message: 'Enter a valid email address.' });
    await expect(createAdminAccount(create({ phone: '12345' }), mockResponse())).rejects.toMatchObject({ status: 400, message: 'Enter a valid mobile number, like 0917 123 4567.' });
  });

  test('rejects a weak or mismatched password', async () => {
    await expect(createAdminAccount(create({ password: 'admin123!', confirmPassword: 'admin123!' }), mockResponse()))
      .rejects.toMatchObject({ status: 400, message: 'Password must contain at least one uppercase letter.' });
    await expect(createAdminAccount(create({ confirmPassword: 'Admin123?' }), mockResponse()))
      .rejects.toMatchObject({ status: 400, message: 'The passwords do not match.' });
  });

  test('rejects a blank form, a short name and a bad username', async () => {
    await expect(createAdminAccount(mockRequest({ method: 'POST', body: {} }), mockResponse())).rejects.toMatchObject({ status: 400, message: "Enter the new administrator's email." });
    await expect(createAdminAccount(create({ fullName: 'Al' }), mockResponse())).rejects.toMatchObject({ message: "Enter the new administrator's full name." });
    await expect(createAdminAccount(create({ username: 'M S' }), mockResponse())).rejects.toMatchObject({ message: 'Username: use 3 or more lowercase letters, numbers, dots, dashes or underscores.' });
  });

  test('refuses a username that is already taken', async () => {
    databaseHas({ usernameTaken: true });
    await expect(createAdminAccount(create(), mockResponse())).rejects.toMatchObject({ status: 409, message: 'This username is already taken.' });
  }, 30000);

  test('allows the email and number of a member: the new administrator is that member', async () => {
    const juan = { id: 3, member_number: 'ACIFAC-2025-003', first_name: 'Juan', last_name: 'Cruz', phone: '09171234567' };
    const account = { id: 7, role: 'MEMBER', member_id: 3, username: 'juan', member_name: 'Juan Cruz', email: 'maria@example.com', login_phone: '09171234567' };
    databaseHas({ accounts: [{ ...account, by: 'email' }, { ...account, by: 'phone' }], members: [{ ...juan, by: 'email' }, { ...juan, by: 'phone' }] });
    const res = mockResponse();
    await createAdminAccount(create(), res);
    expect(res.statusCode).toBe(201);
  }, 30000);

  test('refuses an email of one member with the number of another', async () => {
    databaseHas({ members: [
      { id: 3, member_number: 'ACIFAC-2025-003', first_name: 'Juan', last_name: 'Cruz', by: 'email' },
      { id: 4, member_number: 'ACIFAC-2025-004', first_name: 'Rosa', last_name: 'Cruz', phone: '09171234567', by: 'phone' },
    ] });
    await expect(createAdminAccount(create(), mockResponse())).rejects.toMatchObject({
      status: 409,
      message: 'The email is in the record of member Juan Cruz (ACIFAC-2025-003) and the mobile number in that of Rosa Cruz (ACIFAC-2025-004). An administrator can share them only with their own member record.',
    });
  }, 30000);

  test('still refuses the email of another administrator', async () => {
    databaseHas({ accounts: [{ id: 2, role: 'ADMIN', username: 'liza', full_name: 'Liza Ramos', email: 'maria@example.com', by: 'email' }] });
    await expect(createAdminAccount(create(), mockResponse())).rejects.toMatchObject({ status: 409, message: 'This email is already used by administrator Liza Ramos.' });
  }, 30000);

  test('refuses to create the account before the email is verified', async () => {
    databaseHas({ emailVerified: false });
    await expect(createAdminAccount(create(), mockResponse())).rejects.toMatchObject({ status: 400, message: 'Verify the email first: send the code and enter it.' });
  }, 30000);
});
