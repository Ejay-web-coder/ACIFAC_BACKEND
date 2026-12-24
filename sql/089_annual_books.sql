-- Annual Book (December 2026). Settings > Annual Book keeps the totals of every
-- year of operations. The operation pages and the dashboard count one year at a
-- time (the current one unless an administrator picks another), so on January 1
-- every operation starts again at zero. Nothing is deleted: the records stay,
-- and members, share capital, savings balances, unpaid loans, the Kadiwa stock
-- and the store capital carry over.
--
-- One row per year, the year's figures as they were when it was saved:
--   figures          the totals (net income of operation and its parts, the Cash
--                    Ledger's overall income, Kadiwa sales, machinery, loans,
--                    savings, share capital, dues, attendance, new members) and
--                    the balances carried into the next year; see
--                    src/annualBook/figures.js
--   auto_saved       TRUE when the system saved it by itself, the first time the
--                    app was used after the year ended; FALSE once an
--                    administrator saved it again (to take in late entries)
--   saved_by/_name   who saved it last (none when the system did), and when
--
-- Only a year that has ended can be saved. Saves are written to audit_logs
-- (ANNUAL_BOOK_SAVED). Nothing else reads this table.
--
-- Reversal (manual): DROP TABLE annual_books;

CREATE TABLE IF NOT EXISTS annual_books (
  year INTEGER PRIMARY KEY CHECK (year BETWEEN 2000 AND 2200),
  figures JSONB NOT NULL,
  auto_saved BOOLEAN NOT NULL DEFAULT TRUE,
  saved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  saved_by_name VARCHAR(200),
  saved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Live updates and row level security, as for every other table (see 012).
DO $$
BEGIN
  DROP TRIGGER IF EXISTS trg_acifac_emit_change ON annual_books;
  CREATE TRIGGER trg_acifac_emit_change AFTER INSERT OR UPDATE OR DELETE ON annual_books FOR EACH ROW EXECUTE FUNCTION acifac_emit_change('');
  ALTER TABLE annual_books ENABLE ROW LEVEL SECURITY;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE annual_books FROM anon, authenticated;
  END IF;
END $$;
