// Patronage refund and dividends entered per member (see sql/084_member_distributions.sql):
//   pool             from the Cash Ledger: 35% of the year's overall income
//                    (receipts minus disbursements) for each kind
//   rate             = pool / total of all members (typed in)
//   member's amount  = rate x the member's total (typed in)
// The amount is pool x member / all, rounded half up to the centavo once, so it
// does not depend on how the rate is rounded for display. All in centavos.
import { DIVIDEND_POOL_PERCENT, PATRONAGE_POOL_PERCENT, STATUTORY_PERCENT } from '../services/dividends.js';

export const KINDS = {
  patronage: { label: 'Patronage refund', percent: ((100 - STATUTORY_PERCENT) * PATRONAGE_POOL_PERCENT) / 100 },
  dividends: { label: 'Dividends', percent: ((100 - STATUTORY_PERCENT) * DIVIDEND_POOL_PERCENT) / 100 },
};

// a x b / c rounded half up, without floating point (c > 0, a and b >= 0).
function mulDiv(a, b, c) {
  const numerator = BigInt(a) * BigInt(b);
  const denominator = BigInt(c);
  return Number((numerator * 2n + denominator) / (denominator * 2n));
}

/** The rate (a fraction: 0.035 = 3.5%) and the member's amount in centavos. */
export function memberDistribution({ poolCents, allMembersCents, memberCents }) {
  const pool = Math.max(0, poolCents);
  if (!(allMembersCents > 0)) return { rate: 0, amountCents: 0 };
  return { rate: pool / allMembersCents, amountCents: mulDiv(pool, Math.max(0, memberCents), allMembersCents) };
}
