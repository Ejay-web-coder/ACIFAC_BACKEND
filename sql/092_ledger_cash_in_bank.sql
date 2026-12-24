-- Cash Ledger: the cash in bank of a year (December 2026), typed in on the
-- Ledger tab's Cash in bank card. It is a figure the office keeps beside the
-- cash book: it is not an entry, and it changes no balance or total.
-- NULL = not entered yet. Changes are written to ledger_audit (CASH_IN_BANK).
--
-- Reversal (manual):
--   ALTER TABLE ledger_years DROP COLUMN cash_in_bank, DROP COLUMN cash_in_bank_at, DROP COLUMN cash_in_bank_by;

ALTER TABLE ledger_years
  ADD COLUMN IF NOT EXISTS cash_in_bank NUMERIC(15,2),
  ADD COLUMN IF NOT EXISTS cash_in_bank_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cash_in_bank_by TEXT;
