-- Bag sales by kilograms, with the price typed in (December 2026).
-- The office no longer enters a price per bag: a sale records the bags, how
-- many kilograms they weighed and the price the buyer paid, which the office
-- types in. Nothing is multiplied any more.
--
--   kilograms      new; NULL on the sales recorded before this change
--   amount         was GENERATED (bags x price_per_bag); now a plain column the
--                  office types. Existing sales keep the amount they had.
--   price_per_bag  kept for the older sales; NULL on new ones
--
-- Reversal (manual), once every sale has a price_per_bag again:
--   ALTER TABLE machinery_bag_sales DROP COLUMN kilograms;
--   then recreate amount as GENERATED ALWAYS AS (ROUND(bags * price_per_bag, 2)) STORED.
ALTER TABLE machinery_bag_sales ADD COLUMN IF NOT EXISTS kilograms NUMERIC(12, 2) CHECK (kilograms > 0);
ALTER TABLE machinery_bag_sales ALTER COLUMN amount DROP EXPRESSION IF EXISTS;
UPDATE machinery_bag_sales SET amount = 0 WHERE amount IS NULL;
ALTER TABLE machinery_bag_sales ALTER COLUMN amount SET NOT NULL;
ALTER TABLE machinery_bag_sales ALTER COLUMN price_per_bag DROP NOT NULL;

COMMENT ON TABLE machinery_bag_sales IS
  'Current. Sales of the bags of palay the cooperative earned as harvesting fees (the hunos). Each sale records the bags, the kilograms and the price (amount) the office types in; price_per_bag is only on sales recorded before migration 079. Bags on hand = bags received - bags sold.';
