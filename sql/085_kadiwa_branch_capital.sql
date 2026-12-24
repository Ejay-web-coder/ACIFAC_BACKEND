-- The capital (puhunan) of each Kadiwa store branch, as the office types it in
-- (December 2026). One amount per branch, 0 until it is entered; an
-- administrator can change it at any time (PATCH /api/kadiwa/branches/:id/capital).
-- The Kadiwa page shows it beside the today cards; "All branches" adds them up.
-- It is a figure the office keeps, not cash movement: sales and net income do
-- not change it. Each change is written to audit_logs (KADIWA_CAPITAL_UPDATED).
ALTER TABLE kadiwa_branches ADD COLUMN IF NOT EXISTS capital NUMERIC(14,2) NOT NULL DEFAULT 0;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'kadiwa_branches_capital_check') THEN
    ALTER TABLE kadiwa_branches ADD CONSTRAINT kadiwa_branches_capital_check CHECK (capital >= 0);
  END IF;
END $$;
COMMENT ON COLUMN kadiwa_branches.capital IS 'The branch''s capital (puhunan) as the office typed it in; 0 until entered.';
