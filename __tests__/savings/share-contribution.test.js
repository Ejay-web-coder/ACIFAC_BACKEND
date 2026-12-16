import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { answer, mockDatabase, mockRequest, mockResponse } from '../helpers/http.js';
import { ADMIN, mockMemberEmails } from '../helpers/members.js';

const db = mockDatabase();
jest.unstable_mockModule('../../src/config/db.js', () => db.module);
jest.unstable_mockModule('../../src/services/memberEmails.js', mockMemberEmails);
const { addShareContribution, deleteShareContribution, updateShareContribution } = await import('../../src/controllers/memberController.js');

// current: the member's share capital; cooperative: every member's, theirs included (PHP 100,000 allows every member PHP 10,000).
function databaseHas({ status = 'active', current = '1000.00', cooperative = '100000.00', duplicateReference = false } = {}) {
  answer(db.client.query, [
    ['SELECT id, member_number, status, membership_date FROM members', { rows: [{ id: 3, member_number: 'ACIFAC-2026-001', status }] }],
    ['AND LOWER(reference_number) = LOWER($2)', { rows: duplicateReference ? [{ '?column?': 1 }] : [] }],
    ['SELECT COALESCE(SUM(amount), 0) AS total FROM share_contributions', { rows: [{ total: current }] }],
    ['SELECT COALESCE(SUM(share_capital), 0) AS total FROM members', { rows: [{ total: cooperative }] }],
    ['INSERT INTO share_contributions', (params) => ({ rows: [{ id: 7, memberId: params[0], amount: params[1], date: params[2] }] })],
    ['FROM share_contributions sc', { rows: [{ id: 7, amount: '500.00' }, { id: 1, amount: current }] }],
  ]);
}
const contribute = (body) => mockRequest({ method: 'POST', params: { id: '3' }, body: { amount: '500', contributionDate: '2026-11-02', paymentMethod: 'Cash', ...body }, user: ADMIN });
beforeEach(() => { jest.clearAllMocks(); databaseHas(); });

describe('Share capital contribution (memberController.addShareContribution)', () => {
  test('records the contribution and returns the new total and what is left under the limit', async () => {
    const res = mockResponse();
    await addShareContribution(contribute(), res);
    expect(res.statusCode).toBe(201);
    expect(res.body).toMatchObject({ message: 'Share contribution recorded.', contribution: { amount: 500 }, data: { total: 1500, maximum: 10000, remaining: 8500, maximumPercent: 10, cooperativeTotal: 100000 } });
    expect(db.client.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE members SET share_capital'), ['1500.00', 3]);
  });

  test('refuses an amount that would pass 10% of the cooperative\'s share capital', async () => {
    await expect(addShareContribution(contribute({ amount: '9000.01' }), mockResponse())).rejects.toMatchObject({
      status: 400,
      message: "A member's share capital can't be more than 10% of the cooperative's total share capital (PHP 100,000.00), so every member can hold at most PHP 10,000.00. This member has PHP 1,000.00, so the most that can be added now is PHP 9,000.00.",
    });
  });

  test('every member has the same maximum, whatever they hold now', async () => {
    for (const current of ['0', '1000.00', '9500.00']) {
      databaseHas({ current });
      const res = mockResponse();
      await addShareContribution(contribute({ amount: '100' }), res);
      expect(res.body.data.maximum).toBe(10000);
    }
  });

  test('rejects a missing amount or date, and an unknown payment method', async () => {
    await expect(addShareContribution(contribute({ amount: '' }), mockResponse())).rejects.toMatchObject({ status: 400, message: 'Amount must be greater than zero with at most two decimals.' });
    await expect(addShareContribution(contribute({ contributionDate: '' }), mockResponse())).rejects.toMatchObject({ status: 400, message: 'A valid contribution date (YYYY-MM-DD) is required.' });
    await expect(addShareContribution(contribute({ paymentMethod: 'Barter' }), mockResponse())).rejects.toMatchObject({ status: 400 });
  });

  test('the same receipt cannot be recorded twice', async () => {
    databaseHas({ duplicateReference: true });
    await expect(addShareContribution(contribute({ referenceNumber: 'OR-2001' }), mockResponse()))
      .rejects.toMatchObject({ status: 409, message: 'A contribution with this reference number was already recorded for this member.' });
  });

  test('a terminated member cannot add share capital', async () => {
    databaseHas({ status: 'archived' });
    await expect(addShareContribution(contribute(), mockResponse()))
      .rejects.toMatchObject({ status: 400, message: 'Contributions cannot be recorded for a member whose membership is terminated.' });
  });

  test('edge case: a member already at the limit can add nothing more', async () => {
    databaseHas({ current: '10000.00' });
    await expect(addShareContribution(contribute({ amount: '0.01' }), mockResponse()))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining('the most that can be added now is PHP 0.00') });
  });
});

// Contribution 7 (PHP 500) of member 3, who holds `current` in all. fromDues / loanNumber: it came from a dues payment or a loan.
function contributionIs({ status = 'active', current = '1500.00', cooperative = '100000.00', exists = true, fromDues = false, loanNumber = null } = {}) {
  answer(db.client.query, [
    ['SELECT id, member_number, status FROM members', { rows: [{ id: 3, member_number: 'ACIFAC-2026-001', status }] }],
    ['FROM share_contributions WHERE id = $1 AND member_id = $2', { rows: exists ? [{ id: 7, amount: '500.00', contribution_date: '2026-11-02', payment_method: null, reference_number: null, notes: '' }] : [] }],
    ['AS from_dues', { rows: [{ from_dues: fromDues, loan_number: loanNumber }] }],
    ['SELECT COALESCE(SUM(amount), 0) AS total FROM share_contributions', { rows: [{ total: current }] }],
    ['SELECT COALESCE(SUM(share_capital), 0) AS total FROM members', { rows: [{ total: cooperative }] }],
    ['DELETE FROM notifications', { rows: [], rowCount: 2 }],
    ['FROM share_contributions sc', { rows: [{ id: 1, amount: '1000.00' }] }],
  ]);
}
const change = (body) => mockRequest({ method: 'PUT', params: { id: '3', contributionId: '7' }, body: { amount: '400', contributionDate: '2026-11-03', notes: 'Typed 500 by mistake', ...body }, user: ADMIN });
const remove = () => mockRequest({ method: 'DELETE', params: { id: '3', contributionId: '7' }, user: ADMIN });
const sqlCalls = (text) => db.client.query.mock.calls.filter(([sql]) => sql.includes(text));
const auditValues = () => {
  const params = sqlCalls('INSERT INTO audit_logs')[0]?.[1] ?? [];
  return params.filter((value) => typeof value === 'string' && value.startsWith('{')).map((value) => JSON.parse(value));
};

describe('Correcting a share contribution (memberController.updateShareContribution)', () => {
  beforeEach(() => contributionIs());

  test('saves the new amount, date and notes and recomputes the member\'s total', async () => {
    const res = mockResponse();
    await updateShareContribution(change(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.message).toBe('Share contribution updated.');
    expect(sqlCalls('UPDATE share_contributions SET')[0][1]).toEqual([7, '400.00', '2026-11-03', 'Typed 500 by mistake']);
    // 1,500 less the 500 it was, plus the 400 it is.
    expect(db.client.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE members SET share_capital'), ['1400.00', 3]);
    expect(sqlCalls('UPDATE notifications')[0][1]).toEqual(['7', 'A contribution of PHP 400.00 was recorded. Your total share capital is PHP 1,400.00.']);
    expect(auditValues()).toContainEqual(expect.objectContaining({ amount: '400.00', capital_change: '-100.00', total: '1400.00' }));
  });

  test('a larger amount must still fit under 10% of the cooperative\'s share capital', async () => {
    contributionIs({ current: '9500.00' });
    // PHP 10,000 at most: the member has 9,500, so this PHP 500 contribution can be at most PHP 1,000.
    await expect(updateShareContribution(change({ amount: '1000.01' }), mockResponse())).rejects.toMatchObject({
      status: 400, message: expect.stringContaining('so this contribution can be at most PHP 1,000.00'),
    });
    const res = mockResponse();
    await updateShareContribution(change({ amount: '1000' }), res);
    expect(res.statusCode).toBe(200);
  });

  test('a smaller amount is always allowed, even for a member over the limit', async () => {
    contributionIs({ current: '12000.00' });
    const res = mockResponse();
    await updateShareContribution(change({ amount: '100' }), res);
    expect(res.statusCode).toBe(200);
    expect(db.client.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE members SET share_capital'), ['11600.00', 3]);
  });

  test('the same checks as a new contribution: amount, date not in the future', async () => {
    await expect(updateShareContribution(change({ amount: '0' }), mockResponse())).rejects.toMatchObject({ status: 400, message: 'Amount must be greater than zero with at most two decimals.' });
    await expect(updateShareContribution(change({ contributionDate: '2999-01-01' }), mockResponse())).rejects.toMatchObject({ status: 400, message: 'Contribution date cannot be in the future.' });
  });

  test('the member\'s notification is left as it is when only the date or notes change', async () => {
    await updateShareContribution(change({ amount: '500' }), mockResponse());
    expect(sqlCalls('UPDATE notifications')).toHaveLength(0);
    expect(auditValues()[1]).not.toHaveProperty('capital_change');
  });
});

describe('Deleting a share contribution (memberController.deleteShareContribution)', () => {
  beforeEach(() => contributionIs());

  test('removes it, lowers the member\'s total and removes its notification', async () => {
    const res = mockResponse();
    await deleteShareContribution(remove(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ message: 'Share contribution deleted.', data: { total: 1000 } });
    expect(sqlCalls('DELETE FROM share_contributions')[0][1]).toEqual([7]);
    expect(db.client.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE members SET share_capital'), ['1000.00', 3]);
    expect(sqlCalls('DELETE FROM notifications')[0][1]).toEqual(['7']);
    expect(db.client.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO audit_logs'), expect.arrayContaining(['SHARE_CONTRIBUTION_DELETED']));
    expect(auditValues()).toContainEqual(expect.objectContaining({ member_id: 3, capital_change: '-500.00', total: '1000.00', notifications_removed: 2 }));
  });

  test('one deleted already (another click or another admin) is not found', async () => {
    contributionIs({ exists: false });
    await expect(deleteShareContribution(remove(), mockResponse())).rejects.toMatchObject({ status: 404 });
    expect(sqlCalls('DELETE FROM share_contributions')).toHaveLength(0);
  });
});

describe('Contributions that are not changed here', () => {
  test('one recorded with a meeting dues payment', async () => {
    contributionIs({ fromDues: true });
    const refused = { status: 409, message: 'This contribution was recorded with a meeting dues payment, so it cannot be changed or deleted here.' };
    await expect(updateShareContribution(change(), mockResponse())).rejects.toMatchObject(refused);
    await expect(deleteShareContribution(remove(), mockResponse())).rejects.toMatchObject(refused);
    expect(sqlCalls('UPDATE share_contributions')).toHaveLength(0);
    expect(sqlCalls('DELETE FROM share_contributions')).toHaveLength(0);
  });

  test('a loan\'s Capital Build-Up', async () => {
    contributionIs({ loanNumber: 'L-2026-014' });
    await expect(deleteShareContribution(remove(), mockResponse())).rejects.toMatchObject({
      status: 409, message: 'This contribution is the Capital Build-Up taken from loan L-2026-014, so it cannot be changed or deleted here.',
    });
  });

  test('any of a terminated member', async () => {
    contributionIs({ status: 'archived' });
    await expect(updateShareContribution(change(), mockResponse())).rejects.toMatchObject({ status: 400, message: 'Contributions of a member whose membership is terminated cannot be changed.' });
    await expect(deleteShareContribution(remove(), mockResponse())).rejects.toMatchObject({ status: 400 });
  });
});
