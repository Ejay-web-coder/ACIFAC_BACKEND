-- Live updates for the tables that never had them: the saved Harvesters
-- and Trucking records, Kadiwa branches and member points, the
-- org chart, the About page, policies and legal documents. Pages showing them
-- now refresh within 3 seconds of a change, as the others do (see 012 and 027).
--
-- The Cash Ledger is left out on purpose: its tables have no triggers (see 078),
-- so the app announces its changes instead (announceChanges in services/events.js).
--
-- One signal per statement instead of per row: the pages only need to know the
-- table changed.
-- No owning member or user is sent, so services/events.js decides who may hear
-- of each table. Safe to run again.
CREATE OR REPLACE FUNCTION acifac_emit_table_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  PERFORM pg_notify('acifac_events', jsonb_build_object('table', TG_TABLE_NAME, 'op', TG_OP)::text);
  INSERT INTO data_changes (table_name, op) VALUES (TG_TABLE_NAME, TG_OP);
  RETURN NULL;
END;
$$;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'financial_record_books', 'kadiwa_branches', 'kadiwa_sale_members',
    'org_chart_entries', 'org_chart_committees', 'about_content', 'policies', 'legal_documents'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_acifac_emit_change ON %I', tbl);
    EXECUTE format('CREATE TRIGGER trg_acifac_emit_change AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH STATEMENT EXECUTE FUNCTION acifac_emit_table_change()', tbl);
  END LOOP;
END $$;
