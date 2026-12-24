-- Cash Ledger: the ending balance of a year is the beginning balance of the next
-- (December 2026). A year's beginning balance is now either
--   carried   (beginning_carried TRUE) the ending balance of the year before in the
--             ledger, kept in step: when an entry, an import or the beginning
--             balance of the year before changes, it changes too (unless the year
--             is closed). A year the system adds on January 1, or one added without
--             a beginning balance, is carried.
--   typed     (FALSE) the amount an administrator typed in or an import set; it
--             stays as typed. Settings > Years can make it carried again.
-- Changes made by carrying are written to ledger_audit (BEGINNING_CARRIED).
--
-- Years already in the ledger whose beginning balance is the ending balance of
-- the year before are marked carried; the others (the first year) stay typed.
--
-- Reversal (manual): ALTER TABLE ledger_years DROP COLUMN beginning_carried;

ALTER TABLE ledger_years ADD COLUMN IF NOT EXISTS beginning_carried BOOLEAN NOT NULL DEFAULT FALSE;

WITH totals AS (
  SELECT y.id, y.year, y.beginning_balance,
         y.beginning_balance + COALESCE(SUM(l.amount) FILTER (WHERE e.entry_type = 'receipt'), 0)
           - COALESCE(SUM(l.amount) FILTER (WHERE e.entry_type = 'disbursement'), 0) AS ending
  FROM ledger_years y
  LEFT JOIN ledger_entries e ON e.year_id = y.id
  LEFT JOIN ledger_entry_lines l ON l.entry_id = e.id
  GROUP BY y.id
), ordered AS (
  SELECT id, beginning_balance, LAG(ending) OVER (ORDER BY year) AS previous_ending FROM totals
)
UPDATE ledger_years y SET beginning_carried = TRUE
FROM ordered o
WHERE o.id = y.id AND o.previous_ending IS NOT NULL AND o.beginning_balance = o.previous_ending;
