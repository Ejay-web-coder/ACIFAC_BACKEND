-- PCIC income (094): live updates (administrators only) and row level security,
-- as for every other table (see 012). A file of its own because 094 had already
-- been applied without them. Safe to run again.
DO $$
BEGIN
  DROP TRIGGER IF EXISTS trg_acifac_emit_change ON pcic_income;
  CREATE TRIGGER trg_acifac_emit_change AFTER INSERT OR UPDATE OR DELETE ON pcic_income FOR EACH ROW EXECUTE FUNCTION acifac_emit_change('');
  ALTER TABLE pcic_income ENABLE ROW LEVEL SECURITY;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE pcic_income FROM anon, authenticated;
  END IF;
END $$;
