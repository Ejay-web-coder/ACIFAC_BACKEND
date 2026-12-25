import express from 'express';
import { requireAdmin, requireAuth, requireAdminOrVendor } from '../middleware/auth.js';
import {
  createInventoryItem,
  createKadiwaBranch,
  createKadiwaSale,
  deleteInventoryItem,
  deleteKadiwaMemberPoints,
  deleteKadiwaSale,
  getKadiwaAnalytics,
  getKadiwaMemberPoints,
  listKadiwaMemberPoints,
  listKadiwaBranches,
  listKadiwaData,
  listKadiwaSales,
  restockInventoryItem,
  returnKadiwaBranchCapital,
  transferInventoryItem,
  reviewKadiwaSale,
  reviewKadiwaSales,
  searchKadiwaMembers,
  updateInventoryItem,
  updateKadiwaBranch,
  updateKadiwaBranchCapital,
  updateKadiwaSale,
} from '../controllers/kadiwaController.js';

const router = express.Router();

// Members for the New Sale's member purchases (Kadiwa points), by member ID
// or name: the office's form and the Kadiwa vendor's.
router.get('/members', requireAuth, requireAdminOrVendor, searchKadiwaMembers);

router.use(requireAuth, requireAdmin);
router.get('/', listKadiwaData);
// The store's branches: each with its own stock and sales.
router.get('/branches', listKadiwaBranches);
router.post('/branches', createKadiwaBranch);
router.patch('/branches/:id', updateKadiwaBranch);
// The branch's capital (puhunan): given to the store out of the cooperative's capital, and returned.
router.patch('/branches/:id/capital', updateKadiwaBranchCapital);
router.post('/branches/:id/capital/return', returnKadiwaBranchCapital);
router.get('/sales', listKadiwaSales);
// The members who bought at the store and their Kadiwa points (1 per PHP 100; not the patronage refund).
router.get('/member-points', listKadiwaMemberPoints);
router.get('/member-points/:memberId', getKadiwaMemberPoints);
// A member's points taken off, for the period shown or for one sale (?sale=).
router.delete('/member-points/:memberId', deleteKadiwaMemberPoints);
// The Kadiwa chart and products of one branch or all.
router.get('/analytics', getKadiwaAnalytics);
router.post('/sales', createKadiwaSale);
// A sale typed wrong: corrected, or deleted with its stock put back.
router.patch('/sales/:id', updateKadiwaSale);
router.delete('/sales/:id', deleteKadiwaSale);
// A vendor's sale: confirmed (then counted) or rejected with the reason.
router.post('/sales/:id/review', reviewKadiwaSale);
// A vendor's report for a day sent in several parts, reviewed together.
router.post('/sales/review', reviewKadiwaSales);
router.post('/inventory', createInventoryItem);
router.patch('/inventory/:id', updateInventoryItem);
router.delete('/inventory/:id', deleteInventoryItem);
router.patch('/inventory/:id/restock', restockInventoryItem);
// Stock sent from one branch (the main store) to another.
router.post('/inventory/:id/transfer', transferInventoryItem);

export default router;
