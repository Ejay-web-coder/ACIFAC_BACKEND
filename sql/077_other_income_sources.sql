-- The choices for the source of other income (December 2026): the office adds
-- and removes them under Other Income > Source. Until now the six suggestions
-- were fixed in the web app; they are the first choices here. A choice is only
-- a suggestion: any other source may still be typed, and removing a choice
-- does not change the entries recorded with it (other_income.source is text).
-- Names are unique whatever their case.
--
-- Additive only. Reversal (manual; the web app then has no choices to suggest):
--   DROP TABLE other_income_sources;
CREATE TABLE IF NOT EXISTS other_income_sources (
  id SERIAL PRIMARY KEY,
  name VARCHAR(200) NOT NULL CHECK (btrim(name) <> ''),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_other_income_sources_name ON other_income_sources (lower(name));

INSERT INTO other_income_sources (name)
VALUES ('Donation'), ('Grant / subsidy'), ('Bank interest'), ('Rent of hall or equipment'), ('Sale of old assets'), ('Refund')
ON CONFLICT DO NOTHING;

COMMENT ON TABLE other_income_sources IS
  'Current. The choices the office keeps for the source of other income (Other Income > Source); suggestions only, other_income.source is free text.';

-- Live updates (administrators only) and row level security, as for every other table (see 012).
DO $$
BEGIN
  DROP TRIGGER IF EXISTS trg_acifac_emit_change ON other_income_sources;
  CREATE TRIGGER trg_acifac_emit_change AFTER INSERT OR UPDATE OR DELETE ON other_income_sources FOR EACH ROW EXECUTE FUNCTION acifac_emit_change('');
  ALTER TABLE other_income_sources ENABLE ROW LEVEL SECURITY;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE other_income_sources FROM anon, authenticated;
    REVOKE ALL ON SEQUENCE other_income_sources_id_seq FROM anon, authenticated;
  END IF;
END $$;
