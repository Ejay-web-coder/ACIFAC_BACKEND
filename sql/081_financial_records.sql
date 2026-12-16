-- Financial Record, saved for every administrator (December 2026).
-- The Financial Record page (harvester ledgers and the trucking record) was kept
-- only in the browser it was typed in. Its Save button now keeps one shared copy
-- of each record here, which every administrator opens:
--
--   kind             'harvesters' (one sheet per machine) or 'trucking' (one per truck)
--   data             the whole record as the web app keeps it (sheets and rows), JSON
--   version          1 on the first save, one more on each save; a save made from an
--                    older version is refused unless the administrator replaces it
--   updated_by/_name who saved it last, and when (updated_at)
--
-- Nothing else reads this table. Each save is also written to audit_logs
-- (FINANCIAL_RECORD_SAVED).
--
-- Reversal (manual): DROP TABLE financial_record_books;

CREATE TABLE IF NOT EXISTS financial_record_books (
  kind VARCHAR(20) PRIMARY KEY CHECK (kind IN ('harvesters', 'trucking')),
  data JSONB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by_name VARCHAR(200),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
