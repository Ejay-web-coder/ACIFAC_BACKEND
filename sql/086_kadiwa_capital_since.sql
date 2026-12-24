-- The Kadiwa store capital (puhunan) now runs the store (December 2026):
--   * the day it was given (capital_since): the Store Capital card shows the
--     running balance, the puhunan + the net sales of the branch's sales dated
--     from that day (sales - purchase cost - expenses);
--   * the puhunan is cash taken out of the cooperative: the admin dashboard's
--     Capital subtracts every branch's puhunan;
--   * Return capital (POST /api/kadiwa/branches/:id/capital/return) puts the
--     whole puhunan back: it is set to 0 and capital_since cleared.
-- A branch with no puhunan has no capital_since, and one with a puhunan has one.
ALTER TABLE kadiwa_branches ADD COLUMN IF NOT EXISTS capital_since DATE;

-- A puhunan already entered was given on the day it was first typed in (the
-- audit log), or today when the log has nothing.
UPDATE kadiwa_branches b
SET capital_since = COALESCE(
  (SELECT MIN((a.created_at AT TIME ZONE 'Asia/Manila')::date) FROM audit_logs a
    WHERE a.action = 'KADIWA_CAPITAL_UPDATED' AND a.entity_type = 'kadiwa_branch' AND a.entity_id = b.id::text),
  (NOW() AT TIME ZONE 'Asia/Manila')::date)
WHERE b.capital > 0 AND b.capital_since IS NULL;
UPDATE kadiwa_branches SET capital_since = NULL WHERE capital = 0 AND capital_since IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'kadiwa_branches_capital_since_check') THEN
    ALTER TABLE kadiwa_branches ADD CONSTRAINT kadiwa_branches_capital_since_check CHECK ((capital = 0) = (capital_since IS NULL));
  END IF;
END $$;
COMMENT ON COLUMN kadiwa_branches.capital IS 'The branch''s capital (puhunan): cash given to the store out of the cooperative''s capital; 0 when none (or returned).';
COMMENT ON COLUMN kadiwa_branches.capital_since IS 'The day the puhunan was given; the running balance counts the branch''s sales from that day. NULL when there is no puhunan.';
