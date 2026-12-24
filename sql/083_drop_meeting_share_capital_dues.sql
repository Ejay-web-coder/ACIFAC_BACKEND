-- Share capital is no longer a meeting due (December 2026).
-- Meetings used to add PHP 250 share capital and PHP 50 savings for every
-- member on the list. From now on they add only the savings (and the absence
-- fine for those absent): services/dues.js no longer charges share capital.
--
-- The share capital dues already added and never paid are removed, waived
-- ones included, so Dues shows none and nobody owes them. The members are
-- not notified.
--
-- Kept:
--   paid ones           their money is in the member's share capital
--                       (share_contributions, linked from member_dues_payments).
--   ones in an online   payment_submissions still pending: approving it pays
--   payment not yet     every due it lists, so they stay until the office
--   checked             approves or rejects it.
--
-- The 'share_capital' kind stays allowed in member_dues for the kept rows.
--
-- Reversal (manual): none. The deleted rows are not kept; the meeting and
-- attendance records they came from are unchanged.

DELETE FROM member_dues d
 WHERE d.kind = 'share_capital'
   AND d.payment_id IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM payment_submissions s
      WHERE s.status = 'pending' AND d.id = ANY(s.due_ids)
   );
