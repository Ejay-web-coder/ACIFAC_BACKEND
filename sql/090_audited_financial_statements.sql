-- Audited Financial Statements (December 2026). Settings > AFS: administrators
-- upload the cooperative's Audited Financial Statement of each year (the signed
-- AFS, the auditor's report, the notes, any other part) and open or remove them.
-- One row per file; a year may have several files. Only administrators see them.
--
--   year                the year the statement covers (not the upload year)
--   title               what the file is, e.g. "Audited Financial Statement" or
--                       "Notes to Financial Statements"; the file name when blank
--   stored_file_path    "supabase://legal-documents/afs/<uuid>.pdf" (private
--                       bucket, read only through the backend), see storage.js
--   deleted_at          set when removed; the stored file is deleted then too
--
-- Uploads, changes and removals are written to audit_logs (AFS_UPLOADED,
-- AFS_UPDATED, AFS_DELETED). Nothing else reads this table.
--
-- Reversal (manual): DROP TABLE audited_financial_statements;

CREATE TABLE IF NOT EXISTS audited_financial_statements (
  id SERIAL PRIMARY KEY,
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  title VARCHAR(255) NOT NULL,
  original_file_name VARCHAR(255) NOT NULL,
  stored_file_path TEXT NOT NULL,
  mime_type VARCHAR(150) NOT NULL,
  file_size BIGINT NOT NULL DEFAULT 0,
  uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_audited_financial_statements_year ON audited_financial_statements (year DESC) WHERE deleted_at IS NULL;

-- Live updates and row level security, as for every other table (see 012).
DO $$
BEGIN
  DROP TRIGGER IF EXISTS trg_acifac_emit_change ON audited_financial_statements;
  CREATE TRIGGER trg_acifac_emit_change AFTER INSERT OR UPDATE OR DELETE ON audited_financial_statements FOR EACH ROW EXECUTE FUNCTION acifac_emit_change('');
  ALTER TABLE audited_financial_statements ENABLE ROW LEVEL SECURITY;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE audited_financial_statements FROM anon, authenticated;
  END IF;
END $$;
