// The figures of one year of operations, for the Annual Book (Settings >
// Annual Book). Read-only: it adds up the records dated in the year; nothing is
// moved or deleted. The operations start again at zero each January 1 only in
// the sense that every page counts one year at a time.
//
//   netIncome      the Net Income of Operation and its parts (services/netIncome.js)
//   overallIncome  the Cash Ledger's receipts - disbursements (cashLedger/income.js)
//   kadiwa         confirmed sales by sale date
//   machinery      bookings by start date, services by service date, payments,
//                  bag sales and expenses by their dates
//   loans          loans released (date approved) and payments by payment date
//   savings        deposits and withdrawals by transaction date
//   shareCapital   contributions by contribution date
//   dues           dues payments by payment date
//   attendance     activities by activity date (cancelled ones left out)
//   members        members who joined (membership date)
//   carriedOver    what goes into the next year: members, share capital and
//                  savings as at December 31; unpaid loans, the Kadiwa store
//                  capital and stock when the book is saved (those are kept
//                  as running balances, not by date)
import { query } from '../config/db.js';
import { centsToString, toCents } from '../utils/money.js';
import { netIncomeCents } from '../services/netIncome.js';
import { signedSavings } from '../services/savingsLedger.js';
import { ledgerIncomeCents } from '../cashLedger/income.js';

const peso = (value) => Number(centsToString(toCents(value)));
const pesoCents = (cents) => Number(centsToString(cents));

export const yearBounds = (year) => ({ from: `${year}-01-01`, to: `${year}-12-31` });

const YEAR_SQL = `
  SELECT
    (SELECT COUNT(*)::int FROM kadiwa_sales WHERE status = 'completed' AND sale_date BETWEEN $1::date AND $2::date) AS "kadiwaSales",
    (SELECT COALESCE(SUM(groceries + vegetables + meat), 0) FROM kadiwa_sales WHERE status = 'completed' AND sale_date BETWEEN $1::date AND $2::date) AS "kadiwaGross",
    (SELECT COALESCE(SUM(cost_of_goods), 0) FROM kadiwa_sales WHERE status = 'completed' AND sale_date BETWEEN $1::date AND $2::date) AS "kadiwaCost",
    (SELECT COALESCE(SUM(total_expenses), 0) FROM kadiwa_sales WHERE status = 'completed' AND sale_date BETWEEN $1::date AND $2::date) AS "kadiwaExpenses",
    (SELECT COALESCE(SUM(net_sales), 0) FROM kadiwa_sales WHERE status = 'completed' AND sale_date BETWEEN $1::date AND $2::date) AS "kadiwaNet",
    (SELECT COUNT(*)::int FROM machinery_operations WHERE start_date BETWEEN $1::date AND $2::date) AS "bookings",
    (SELECT COALESCE(SUM(rental_fee), 0) FROM machinery_operations WHERE start_date BETWEEN $1::date AND $2::date) AS "bookingFees",
    (SELECT COUNT(*)::int FROM machinery_services WHERE service_date BETWEEN $1::date AND $2::date) AS "services",
    (SELECT COALESCE(SUM(fee_amount), 0) FROM machinery_services WHERE service_date BETWEEN $1::date AND $2::date) AS "serviceFeesCharged",
    (SELECT COALESCE(SUM(amount), 0) FROM machinery_service_payments WHERE payment_date BETWEEN $1::date AND $2::date) AS "serviceFeesCollected",
    (SELECT COALESCE(SUM(amount), 0) FROM machinery_bag_sales WHERE sale_date BETWEEN $1::date AND $2::date) AS "bagSales",
    (SELECT COALESCE(SUM(amount), 0) FROM machinery_expenses WHERE expense_date BETWEEN $1::date AND $2::date) AS "machineryExpenses",
    (SELECT COUNT(*)::int FROM loans WHERE date_approved BETWEEN $1::date AND $2::date) AS "loansReleased",
    (SELECT COALESCE(SUM(amount), 0) FROM loans WHERE date_approved BETWEEN $1::date AND $2::date) AS "loanAmountReleased",
    (SELECT COUNT(*)::int FROM loan_payments WHERE payment_date BETWEEN $1::date AND $2::date) AS "loanPayments",
    (SELECT COALESCE(SUM(amount), 0) FROM loan_payments WHERE payment_date BETWEEN $1::date AND $2::date) AS "loanCollected",
    (SELECT COALESCE(SUM(principal_paid), 0) FROM loan_payments WHERE payment_date BETWEEN $1::date AND $2::date) AS "loanPrincipal",
    (SELECT COALESCE(SUM(interest_paid), 0) FROM loan_payments WHERE payment_date BETWEEN $1::date AND $2::date) AS "loanInterest",
    (SELECT COALESCE(SUM(penalty_paid), 0) FROM loan_payments WHERE payment_date BETWEEN $1::date AND $2::date) AS "loanPenalties",
    (SELECT COALESCE(SUM(amount) FILTER (WHERE transaction_type <> 'withdrawal'), 0) FROM savings_transactions WHERE transaction_date BETWEEN $1::date AND $2::date) AS "savingsDeposits",
    (SELECT COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'withdrawal'), 0) FROM savings_transactions WHERE transaction_date BETWEEN $1::date AND $2::date) AS "savingsWithdrawals",
    (SELECT COUNT(*)::int FROM share_contributions WHERE contribution_date BETWEEN $1::date AND $2::date) AS "shareContributions",
    (SELECT COALESCE(SUM(amount), 0) FROM share_contributions WHERE contribution_date BETWEEN $1::date AND $2::date) AS "shareCapitalPaid",
    (SELECT COALESCE(SUM(amount), 0) FROM member_dues_payments WHERE payment_date BETWEEN $1::date AND $2::date) AS "duesCollected",
    (SELECT COUNT(*)::int FROM activities WHERE status <> 'cancelled' AND activity_date BETWEEN $1::date AND $2::date) AS "activities",
    (SELECT COUNT(*)::int FROM members WHERE membership_date BETWEEN $1::date AND $2::date) AS "newMembers",
    -- Carried over into the next year.
    (SELECT COUNT(*)::int FROM members WHERE status = 'active' AND (membership_date IS NULL OR membership_date <= $2::date)) AS "activeMembers",
    (SELECT COALESCE(SUM(sc.amount), 0) FROM share_contributions sc JOIN members m ON m.id = sc.member_id WHERE m.status <> 'archived' AND sc.contribution_date <= $2::date) AS "shareCapitalBalance",
    (SELECT COALESCE(SUM(${signedSavings('st')}), 0) FROM savings_transactions st WHERE st.transaction_date <= $2::date) AS "savingsBalance",
    (SELECT COALESCE(SUM(balance), 0) FROM loans WHERE status IN ('active', 'overdue')) AS "unpaidLoans",
    (SELECT COALESCE(SUM(capital), 0) FROM kadiwa_branches) AS "kadiwaCapital",
    (SELECT COALESCE(SUM(ROUND(stock * COALESCE(cost_price, price), 2)), 0) FROM kadiwa_inventory WHERE deleted_at IS NULL) AS "kadiwaStock"`;

/** The figures of `year` (see the top of this file), in pesos. */
export async function yearFigures(year, db = { query }) {
  const { from, to } = yearBounds(year);
  const [row, income, ledger] = await Promise.all([
    db.query(YEAR_SQL, [from, to]).then((result) => result.rows[0]),
    netIncomeCents({ from, to }, db),
    ledgerIncomeCents(year, db),
  ]);
  const deposits = toCents(row.savingsDeposits);
  const withdrawals = toCents(row.savingsWithdrawals);
  return {
    year,
    netIncome: {
      total: pesoCents(income.total),
      parts: Object.fromEntries(Object.entries(income.parts).map(([key, cents]) => [key, pesoCents(cents)])),
      others: Object.fromEntries(Object.entries(income.others).map(([key, cents]) => [key, pesoCents(cents)])),
    },
    overallIncome: { exists: ledger.exists, receipts: pesoCents(ledger.receipts), disbursements: pesoCents(ledger.disbursements), net: pesoCents(ledger.net) },
    kadiwa: { sales: row.kadiwaSales, gross: peso(row.kadiwaGross), costOfGoods: peso(row.kadiwaCost), expenses: peso(row.kadiwaExpenses), netSales: peso(row.kadiwaNet) },
    machinery: {
      bookings: row.bookings, bookingFees: peso(row.bookingFees), services: row.services, serviceFeesCharged: peso(row.serviceFeesCharged),
      serviceFeesCollected: peso(row.serviceFeesCollected), bagSales: peso(row.bagSales), expenses: peso(row.machineryExpenses),
    },
    loans: {
      released: row.loansReleased, amountReleased: peso(row.loanAmountReleased), payments: row.loanPayments, collected: peso(row.loanCollected),
      principal: peso(row.loanPrincipal), interest: peso(row.loanInterest), penalties: peso(row.loanPenalties),
    },
    savings: { deposits: pesoCents(deposits), withdrawals: pesoCents(withdrawals), net: pesoCents(deposits - withdrawals) },
    shareCapital: { contributions: row.shareContributions, paid: peso(row.shareCapitalPaid) },
    dues: { collected: peso(row.duesCollected) },
    attendance: { activities: row.activities },
    members: { joined: row.newMembers },
    carriedOver: {
      activeMembers: row.activeMembers,
      shareCapital: peso(row.shareCapitalBalance),
      savings: peso(row.savingsBalance),
      unpaidLoans: peso(row.unpaidLoans),
      kadiwaCapital: peso(row.kadiwaCapital),
      kadiwaStock: peso(row.kadiwaStock),
    },
  };
}

/** Whether anything at all was recorded in `figures`' year (an empty year is not saved by itself). */
export function hasActivity(figures) {
  const { kadiwa, machinery, loans, savings, shareCapital, dues, attendance, members, overallIncome, netIncome } = figures;
  return Boolean(
    kadiwa.sales || machinery.bookings || machinery.services || machinery.bagSales || machinery.expenses || loans.released || loans.payments
    || savings.deposits || savings.withdrawals || shareCapital.contributions || dues.collected || attendance.activities || members.joined
    || overallIncome.exists || netIncome.total
  );
}
