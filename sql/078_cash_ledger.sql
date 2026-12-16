-- Cash Ledger (December 2026): the office's cash book of receipts and
-- disbursements with a running balance, replacing the Excel file
-- "LEDGER 2026 - Ms.A.xlsx". A module of its own: these tables have no foreign
-- keys to any other table, nothing else reads or writes them, and they have no
-- live-update trigger. Debit, credit, balances and totals are never stored:
-- the web app adds them up from ledger_entry_lines every time.
--
-- Additive only. Reversal (manual), which removes the module's data and nothing else:
--   DROP TABLE ledger_audit, ledger_entry_lines, ledger_entries, ledger_imports, ledger_categories, ledger_years;
CREATE TABLE IF NOT EXISTS ledger_years (
  id SERIAL PRIMARY KEY,
  year INTEGER NOT NULL UNIQUE CHECK (year BETWEEN 2000 AND 2100),
  beginning_balance NUMERIC(15,2) NOT NULL DEFAULT 0,
  is_closed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- income = Receipts (Debit) columns, expense = Disbursements (Credit) columns.
CREATE TABLE IF NOT EXISTS ledger_categories (
  id SERIAL PRIMARY KEY,
  type VARCHAR(10) NOT NULL CHECK (type IN ('income', 'expense')),
  name VARCHAR(100) NOT NULL CHECK (btrim(name) <> ''),
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_categories_name ON ledger_categories (type, lower(name));

-- One import of the Excel file; its entries carry its id so the whole import can be undone.
CREATE TABLE IF NOT EXISTS ledger_imports (
  id SERIAL PRIMARY KEY,
  year_id INTEGER NOT NULL REFERENCES ledger_years(id) ON DELETE RESTRICT,
  file_name VARCHAR(255),
  entry_count INTEGER NOT NULL DEFAULT 0,
  summary JSONB,
  imported_by VARCHAR(200),
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  undone_by VARCHAR(200),
  undone_at TIMESTAMPTZ
);

-- Ordered by entry_date, then id (the order entered) for the running balance.
-- or_no only on receipts, cv_no only on disbursements. Both are unique within
-- the year, whatever their case. created_by/updated_by are the names of the
-- accounts, kept as text (no link to the accounts table).
CREATE TABLE IF NOT EXISTS ledger_entries (
  id SERIAL PRIMARY KEY,
  year_id INTEGER NOT NULL REFERENCES ledger_years(id) ON DELETE RESTRICT,
  entry_date DATE NOT NULL,
  entry_type VARCHAR(12) NOT NULL CHECK (entry_type IN ('receipt', 'disbursement')),
  particulars VARCHAR(300) NOT NULL CHECK (btrim(particulars) <> ''),
  or_no VARCHAR(30) CHECK (or_no IS NULL OR btrim(or_no) <> ''),
  cv_no VARCHAR(30) CHECK (cv_no IS NULL OR btrim(cv_no) <> ''),
  remarks TEXT,
  import_id INTEGER REFERENCES ledger_imports(id) ON DELETE SET NULL,
  created_by VARCHAR(200),
  updated_by VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (entry_type = 'receipt' OR or_no IS NULL),
  CHECK (entry_type = 'disbursement' OR cv_no IS NULL)
);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_year_order ON ledger_entries (year_id, entry_date, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_entries_or ON ledger_entries (year_id, upper(or_no)) WHERE or_no IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_entries_cv ON ledger_entries (year_id, upper(cv_no)) WHERE cv_no IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ledger_entries_import ON ledger_entries (import_id) WHERE import_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ledger_entries_particulars ON ledger_entries (lower(particulars));

-- A category only once per entry; a category with lines cannot be deleted (only deactivated).
CREATE TABLE IF NOT EXISTS ledger_entry_lines (
  id SERIAL PRIMARY KEY,
  entry_id INTEGER NOT NULL REFERENCES ledger_entries(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES ledger_categories(id) ON DELETE RESTRICT,
  amount NUMERIC(15,2) NOT NULL CHECK (amount > 0),
  UNIQUE (entry_id, category_id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_entry_lines_category ON ledger_entry_lines (category_id);

-- Every change to an entry (and to years, categories and imports, with entry_id
-- null). entry_id is not a foreign key so the history outlives a deleted entry.
CREATE TABLE IF NOT EXISTS ledger_audit (
  id SERIAL PRIMARY KEY,
  entry_id INTEGER,
  action VARCHAR(40) NOT NULL,
  old_values JSONB,
  new_values JSONB,
  user_id INTEGER,
  user_name VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ledger_audit_entry ON ledger_audit (entry_id, created_at DESC);

-- Year 2026 as in the Excel file (cell G3).
INSERT INTO ledger_years (year, beginning_balance) VALUES (2026, 142296.00) ON CONFLICT (year) DO NOTHING;

INSERT INTO ledger_categories (type, name, sort_order)
SELECT 'income', name, ord::int * 10
FROM unnest(ARRAY[
  'Share Capital', 'Members Fee', 'Rotor Collection', 'Harvester Collection', 'Tudling',
  'Squadrone', 'Truck Income', 'Other Income', 'PCIC Income', 'Grants', 'Poultry Sales'
]) WITH ORDINALITY AS t(name, ord)
ON CONFLICT DO NOTHING;

INSERT INTO ledger_categories (type, name, sort_order)
SELECT 'expense', name, ord::int * 10
FROM unnest(ARRAY[
  'Representation', 'Transpo', 'Office Supplies', 'Gas, Oil and Lubs', 'Direct Labor',
  'Harvester Supplies', 'Other Supplies', 'Communication', 'Fees & Taxes', 'Misc',
  'Repair & Maintenance', 'Commission', 'Truck Expenses', 'Meeting & Conference', 'Allowance',
  'Power & Light', 'Building', 'Purchases', 'Professional Fee', 'Honorarium', 'Affiliation',
  'Training', 'Tools & Equipment', 'Rent', 'Salaries and Wages', 'Livestock Expenses',
  'Accounts Payable', 'Incentives & Allowances', 'Freight Out', 'Bank Charges',
  'Farm Equipment Loan', 'Transportation Loan', 'Interest & Penalty', 'Traviz Maintenance',
  'Motorcycle Maintenance', 'Members Withdrawal', 'Poultry Expenses', 'Per Diem', 'GA Expenses',
  'Social Community Service'
]) WITH ORDINALITY AS t(name, ord)
ON CONFLICT DO NOTHING;

COMMENT ON TABLE ledger_years IS 'Current. Cash Ledger module: one row per year, with its beginning balance and whether it is closed.';
COMMENT ON TABLE ledger_categories IS 'Current. Cash Ledger module: income (receipt) and expense (disbursement) categories.';
COMMENT ON TABLE ledger_entries IS 'Current. Cash Ledger module: receipts and disbursements; amounts are in ledger_entry_lines, balances are never stored.';
COMMENT ON TABLE ledger_entry_lines IS 'Current. Cash Ledger module: the amount of an entry per category.';
COMMENT ON TABLE ledger_audit IS 'Current. Cash Ledger module: history of changes, kept apart from the system audit log.';
COMMENT ON TABLE ledger_imports IS 'Current. Cash Ledger module: imports of the Excel cash book, each undoable as a whole.';

-- Row level security, as for every other table (see 012): the backend's own
-- connection reads them; Supabase's public roles get nothing. No live-update trigger.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['ledger_years', 'ledger_categories', 'ledger_imports', 'ledger_entries', 'ledger_entry_lines', 'ledger_audit'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON TABLE %I FROM anon, authenticated', t);
      EXECUTE format('REVOKE ALL ON SEQUENCE %I FROM anon, authenticated', t || '_id_seq');
    END IF;
  END LOOP;
END $$;
