-- Patronage refunds and dividends the office enters per member (December 2026).
-- Under Patronage & Dividends an administrator picks a member, then Patronage
-- refund or Dividends, and types two figures for a year:
--   all_members_total   the total of all members (the same for every member that year)
--   member_total        this member's own total
-- The pool comes from the system: 35% of the year's net income for each kind
-- (net surplus = 70% of net income; half of it for dividends, half for
-- patronage refunds; see src/services/dividends.js). Then:
--   rate             = pool / all_members_total
--   member's amount  = rate x member_total   (computed when read, to the centavo)
-- The member sees their amounts on their dashboard.
--
--   member_distribution_years  one row per kind and year: the pool as the system
--                              gave it at the last save of that year and kind,
--                              and the all-members total typed in. Every save
--                              updates both, so every member of that year and
--                              kind is worked out from the same figures.
--   member_distributions       one row per kind, year and member: the member's total.
--
-- Saves and deletes are written to audit_logs (DISTRIBUTION_SAVED, DISTRIBUTION_DELETED).
--
-- Reversal (manual): DROP TABLE member_distributions; DROP TABLE member_distribution_years;

CREATE TABLE IF NOT EXISTS member_distribution_years (
  kind VARCHAR(20) NOT NULL CHECK (kind IN ('patronage', 'dividends')),
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  system_pool NUMERIC(14, 2) NOT NULL CHECK (system_pool >= 0),
  all_members_total NUMERIC(14, 2) NOT NULL CHECK (all_members_total > 0),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by_name VARCHAR(200),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (kind, year)
);

CREATE TABLE IF NOT EXISTS member_distributions (
  id SERIAL PRIMARY KEY,
  kind VARCHAR(20) NOT NULL,
  year INTEGER NOT NULL,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  member_total NUMERIC(14, 2) NOT NULL CHECK (member_total >= 0),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by_name VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (kind, year, member_id),
  FOREIGN KEY (kind, year) REFERENCES member_distribution_years (kind, year) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_member_distributions_member ON member_distributions (member_id, year DESC);

-- Live updates (a member hears of their own rows) and row level security, as for every other table (see 012).
DO $$
BEGIN
  DROP TRIGGER IF EXISTS trg_acifac_emit_change ON member_distribution_years;
  CREATE TRIGGER trg_acifac_emit_change AFTER INSERT OR UPDATE OR DELETE ON member_distribution_years FOR EACH ROW EXECUTE FUNCTION acifac_emit_change('');
  DROP TRIGGER IF EXISTS trg_acifac_emit_change ON member_distributions;
  CREATE TRIGGER trg_acifac_emit_change AFTER INSERT OR UPDATE OR DELETE ON member_distributions FOR EACH ROW EXECUTE FUNCTION acifac_emit_change('member_id');
  ALTER TABLE member_distribution_years ENABLE ROW LEVEL SECURITY;
  ALTER TABLE member_distributions ENABLE ROW LEVEL SECURITY;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE member_distribution_years FROM anon, authenticated;
    REVOKE ALL ON TABLE member_distributions FROM anon, authenticated;
  END IF;
END $$;
