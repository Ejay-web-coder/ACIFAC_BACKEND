-- Groceries and Goods, December 2026: the Kadiwa store keeps two inventories,
-- each with its own products, stock and totals, shown with their own button on
-- the Kadiwa page:
--   * 'groceries': the store items (canned goods, toyo, rice by the pack ...);
--     every product entered before this migration is one;
--   * 'goods': the goods of the daily sales form kept in stock (pork, eggs,
--     vegetables ...).
-- Only the inventory is split. Sales, the sale totals, the net income and the
-- Kadiwa sales report do not look at it: a product sold from either inventory
-- is counted as before (by its category, and under GROCERIES on the report).
ALTER TABLE kadiwa_inventory ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'groceries';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'kadiwa_inventory_kind_check') THEN
    ALTER TABLE kadiwa_inventory ADD CONSTRAINT kadiwa_inventory_kind_check CHECK (kind IN ('groceries', 'goods'));
  END IF;
END $$;
COMMENT ON COLUMN kadiwa_inventory.kind IS 'Which inventory of the store the product is in: groceries (store items) or goods. Sales and the sales report do not use it.';
