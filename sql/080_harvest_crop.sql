-- Harvesting rice or corn (December 2026).
-- A harvester harvests rice (palay) or corn. Each crop has its own harvesting
-- rates, each harvest records the crop, and the hunos of each crop is its own
-- stock: corn bags are never sold as palay.
--
--   machinery_service_rates.crop  'rice' or 'corn' on a harvesting rate (a unit
--                                 in bags); NULL on every other rate
--   machinery_services.crop       the crop harvested; NULL on other work
--   machinery_bag_sales.crop      the crop of the bags sold
--
-- Every harvesting rate, harvest and bag sale recorded before this is rice.
-- A rice rate and a corn rate of the same service may run side by side; rate
-- periods of the same crop (and season) still may not overlap.
--
-- Reversal (manual), once no corn is recorded:
--   DROP TRIGGER trg_machinery_crop_default ON machinery_service_rates;
--   DROP TRIGGER trg_machinery_crop_default ON machinery_services;
--   DROP FUNCTION machinery_crop_default();
--   ALTER TABLE machinery_bag_sales DROP COLUMN crop;
--   ALTER TABLE machinery_services DROP COLUMN crop;
--   ALTER TABLE machinery_service_rates DROP COLUMN crop;
--   then the overlap trigger function of migration 069.

ALTER TABLE machinery_service_rates ADD COLUMN IF NOT EXISTS crop VARCHAR(10);
ALTER TABLE machinery_services ADD COLUMN IF NOT EXISTS crop VARCHAR(10);
ALTER TABLE machinery_bag_sales ADD COLUMN IF NOT EXISTS crop VARCHAR(10) NOT NULL DEFAULT 'rice';

UPDATE machinery_service_rates SET crop = 'rice' WHERE crop IS NULL AND unit IN ('per_100_bags', 'bags_per_ha');
UPDATE machinery_services SET crop = 'rice' WHERE crop IS NULL AND unit IN ('per_100_bags', 'bags_per_ha');

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['machinery_service_rates', 'machinery_services', 'machinery_bag_sales']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = tbl || '_crop_check') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (crop IN (''rice'', ''corn''))', tbl, tbl || '_crop_check');
    END IF;
  END LOOP;
  -- Only harvesting (paid in bags) has a crop, and every harvest has one.
  FOREACH tbl IN ARRAY ARRAY['machinery_service_rates', 'machinery_services']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = tbl || '_crop_unit_check') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK ((crop IS NOT NULL) = (unit IN (''per_100_bags'', ''bags_per_ha'')))', tbl, tbl || '_crop_unit_check');
    END IF;
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_machinery_bag_sales_crop ON machinery_bag_sales (crop);

-- A harvesting rate or harvest saved without a crop (an older client, a seeder)
-- is rice; work that is not harvesting has no crop. Runs before the overlap
-- trigger (triggers of one event fire in name order).
CREATE OR REPLACE FUNCTION machinery_crop_default()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.unit IN ('per_100_bags', 'bags_per_ha') THEN
    NEW.crop := COALESCE(NEW.crop, 'rice');
  ELSE
    NEW.crop := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.machinery_crop_default() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_machinery_crop_default ON machinery_service_rates;
CREATE TRIGGER trg_machinery_crop_default BEFORE INSERT OR UPDATE ON machinery_service_rates
  FOR EACH ROW EXECUTE FUNCTION machinery_crop_default();
DROP TRIGGER IF EXISTS trg_machinery_crop_default ON machinery_services;
CREATE TRIGGER trg_machinery_crop_default BEFORE INSERT OR UPDATE ON machinery_services
  FOR EACH ROW EXECUTE FUNCTION machinery_crop_default();

-- Rate periods of one service on one machine may not overlap, per season and
-- now per crop: a rice and a corn rate may run side by side.
CREATE OR REPLACE FUNCTION machinery_service_rates_no_overlap()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('acifac-machinery-rate:' || NEW.machinery_id || ':' || lower(NEW.service_type)));
  IF EXISTS (
    SELECT 1 FROM machinery_service_rates r
    WHERE r.machinery_id = NEW.machinery_id
      AND lower(r.service_type) = lower(NEW.service_type)
      AND r.id <> NEW.id
      AND (r.season IS NULL OR NEW.season IS NULL OR r.season = NEW.season)
      AND (r.crop IS NULL OR NEW.crop IS NULL OR r.crop = NEW.crop)
      AND daterange(r.effective_from, r.effective_to, '[]') && daterange(NEW.effective_from, NEW.effective_to, '[]')
  ) THEN
    RAISE EXCEPTION 'The % rate for machine % overlaps another rate period.', NEW.service_type, NEW.machinery_id
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.machinery_service_rates_no_overlap() FROM PUBLIC;

COMMENT ON COLUMN machinery_service_rates.crop IS 'rice or corn on a harvesting rate (unit in bags); NULL on other rates. Each crop has its own rates.';
COMMENT ON COLUMN machinery_services.crop IS 'The crop harvested, rice or corn; NULL on work that is not harvesting.';
COMMENT ON COLUMN machinery_bag_sales.crop IS 'The crop of the bags sold: rice (palay) or corn. Each crop is its own stock.';
COMMENT ON TABLE machinery_bag_sales IS
  'Current. Sales of the bags of palay or corn the cooperative earned as harvesting fees (the hunos), each crop its own stock. Each sale records the crop, the bags, the kilograms and the price (amount) the office types in; price_per_bag is only on sales recorded before migration 079. Bags on hand = bags received - bags sold, per crop.';
