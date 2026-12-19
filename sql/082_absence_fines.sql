-- Absence fines the office can change (December 2026).
-- The fine for missing a meeting without a valid reason was fixed in the code
-- at PHP 250. It is now PHP 400, and PHP 1,000 for missing a General Assembly,
-- and an administrator changes either amount under Attendance > Fines.
--
--   dues_rates            the amounts the office sets, one row per kind:
--                           absence_fine           a meeting (PHP 400)
--                           assembly_absence_fine  a General Assembly (PHP 1,000)
--                         0 means no fine. Changed only from Attendance > Fines
--                         (audit_logs ABSENCE_FINES_CHANGED).
--   activities.general_assembly
--                         the meeting is a General Assembly (meetings only).
--   activities.absence_fine
--                         the fine charged to the members absent from this
--                         meeting, fixed when its dues are first added, so a
--                         later correction charges the same amount as the
--                         others got. Ticking or clearing General Assembly on
--                         a meeting whose dues were added sets it again from
--                         dues_rates and changes the fines not paid or waived.
--
-- A fine already charged keeps its amount when the rates change, as every due
-- does (member_dues.amount). Meetings charged before this file get the fine
-- they were charged (PHP 250 when nobody was absent).
--
-- Meetings not finalized yet whose title says "General Assembly" are marked
-- as one, so they charge PHP 1,000; untick it in the activity if one is not.
--
-- Reversal (manual):
--   ALTER TABLE activities DROP CONSTRAINT activities_assembly_is_meeting;
--   ALTER TABLE activities DROP COLUMN general_assembly, DROP COLUMN absence_fine;
--   DROP TABLE dues_rates;

ALTER TABLE activities ADD COLUMN IF NOT EXISTS general_assembly BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE activities ADD COLUMN IF NOT EXISTS absence_fine NUMERIC(12, 2) CHECK (absence_fine >= 0);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'activities_assembly_is_meeting') THEN
    ALTER TABLE activities ADD CONSTRAINT activities_assembly_is_meeting CHECK (NOT general_assembly OR category = 'meeting');
  END IF;
END $$;
COMMENT ON COLUMN activities.general_assembly IS 'The meeting is a General Assembly: absence from it has the General Assembly fine (dues_rates.assembly_absence_fine).';
COMMENT ON COLUMN activities.absence_fine IS 'The absence fine charged at this meeting, fixed when its dues were first added (null until then).';

CREATE TABLE IF NOT EXISTS dues_rates (
  kind VARCHAR(30) PRIMARY KEY CHECK (kind IN ('absence_fine', 'assembly_absence_fine')),
  amount NUMERIC(12, 2) NOT NULL CHECK (amount >= 0 AND amount <= 100000),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO dues_rates (kind, amount) VALUES ('absence_fine', 400.00), ('assembly_absence_fine', 1000.00)
ON CONFLICT (kind) DO NOTHING;
COMMENT ON TABLE dues_rates IS
  'Current. The absence fines the office sets under Attendance > Fines; each new fine is charged at these amounts.';

-- Meetings already charged keep the fine they were charged.
UPDATE activities a
   SET absence_fine = COALESCE((SELECT MAX(d.amount) FROM member_dues d WHERE d.activity_id = a.id AND d.kind = 'absence_fine'), 250.00)
 WHERE a.category = 'meeting' AND a.dues_charged_at IS NOT NULL AND a.absence_fine IS NULL;

UPDATE activities
   SET general_assembly = TRUE
 WHERE category = 'meeting' AND attendance_finalized_at IS NULL AND status <> 'cancelled' AND title ILIKE '%general assembly%';

-- Live updates (administrators only) and row level security, as for every other table (see 012).
DO $$
BEGIN
  DROP TRIGGER IF EXISTS trg_acifac_emit_change ON dues_rates;
  CREATE TRIGGER trg_acifac_emit_change AFTER INSERT OR UPDATE OR DELETE ON dues_rates FOR EACH ROW EXECUTE FUNCTION acifac_emit_change('');
  ALTER TABLE dues_rates ENABLE ROW LEVEL SECURITY;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE dues_rates FROM anon, authenticated;
  END IF;
END $$;
