import { withTransaction } from '../config/db.js';
import { capitalChange, createAuditLog } from '../utils/audit.js';
import { badRequest, currentUserId, getRequestMeta } from '../utils/http.js';
import { centsToString, parseMoneyInput, toCents } from '../utils/money.js';
import { displayName } from '../utils/people.js';

// PCIC income: what the cooperative received from the Philippine Crop Insurance
// Corporation, one amount an administrator types in on the Dashboard
// (Capital > PCIC Income). A line of the Capital only (sql/094_pcic_income.sql).

const MODULE = 'Dashboard';
const SELECT = `
  SELECT p.amount::text AS amount, p.updated_at AS "updatedAt", ${displayName('u')} AS "updatedBy"
  FROM pcic_income p LEFT JOIN users u ON u.id = p.updated_by`;

// PUT /api/pcic-income { amount } : sets the amount; 0 clears it.
export async function setPcicIncome(req, res) {
  const cents = parseMoneyInput(req.body?.amount, { allowZero: true });
  if (cents === null) throw badRequest('Enter the PCIC income as an amount of zero or more, with at most two decimals.');
  const row = await withTransaction(async (client) => {
    const before = (await client.query('SELECT amount::text AS amount FROM pcic_income WHERE id FOR UPDATE')).rows[0];
    const beforeCents = before ? toCents(before.amount) : 0;
    if (!before || beforeCents !== cents) {
      await client.query(
        `INSERT INTO pcic_income (id, amount, updated_by, updated_at) VALUES (TRUE, $1::numeric, $2, NOW())
         ON CONFLICT (id) DO UPDATE SET amount = EXCLUDED.amount, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [centsToString(cents), currentUserId(req)]
      );
      if (beforeCents !== cents) {
        await createAuditLog({
          client, user: req.user, action: 'PCIC_INCOME_SET', module: MODULE, entityType: 'pcic_income', entityId: '1',
          description: `Set the PCIC income to ${centsToString(cents)}`,
          oldValues: { amount: centsToString(beforeCents) },
          newValues: { amount: centsToString(cents), capital_change: capitalChange(cents - beforeCents) },
          ...getRequestMeta(req),
        });
      }
    }
    return (await client.query(SELECT)).rows[0];
  });
  return res.json({ success: true, data: row, message: 'PCIC income saved.' });
}
