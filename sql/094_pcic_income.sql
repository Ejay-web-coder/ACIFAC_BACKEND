-- PCIC income (December 2026): the money the cooperative received from the
-- Philippine Crop Insurance Corporation, one amount typed in by an
-- administrator on the Dashboard (Capital > PCIC Income) and changed there at
-- any time. It is a line of the Dashboard's Capital only; the Net Income of
-- Operation does not count it. One row at most (id is always TRUE); no row =
-- nothing entered yet (zero). Changes are written to the audit log
-- (PCIC_INCOME_SET) with their capital_change.
--
-- Reversal (manual):
--   DROP TABLE IF EXISTS pcic_income;

CREATE TABLE IF NOT EXISTS pcic_income (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  amount NUMERIC(15,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Live updates (administrators only) and row level security, as for every other table (see 012).
DO $$
BEGIN
  DROP TRIGGER IF EXISTS trg_acifac_emit_change ON pcic_income;
  CREATE TRIGGER trg_acifac_emit_change AFTER INSERT OR UPDATE OR DELETE ON pcic_income FOR EACH ROW EXECUTE FUNCTION acifac_emit_change('');
  ALTER TABLE pcic_income ENABLE ROW LEVEL SECURITY;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE pcic_income FROM anon, authenticated;
  END IF;
END $$;
