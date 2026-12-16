import express from 'express';
import {
  addShareContribution,
  archiveMember,
  createMember,
  createSavingsRecord,
  createSavingsWithdrawal,
  deleteShareContribution,
  importMembers,
  downloadMemberDocument,
  getMember,
  getMemberSavings,
  getLoyaltyReport,
  getMemberStatistics,
  getMyMemberData,
  listArchivedMembers,
  listMembers,
  listSavingsMembers,
  listSavingsRecords,
  replaceMemberDocuments,
  restoreMember,
  updateMember,
  updateShareContribution,
} from '../controllers/memberController.js';
import { createMemberLoanRequestWithIds } from '../controllers/loanIdController.js';
import { getMemberDividend } from '../controllers/dividendController.js';
import { getMyLoanHistory } from '../controllers/loanController.js';
import { previewMemberIdChecks, readMemberId } from '../controllers/memberIdController.js';
import { getMyActivity } from '../controllers/memberActivityController.js';
import { getMyAttendance } from '../controllers/attendanceController.js';
import { findMemberByQr, getMemberIdCard, getMyIdCard, listMemberIdCards, reissueMemberIdCard } from '../controllers/idCardController.js';
import { requireAdmin, requireAuth, requireMember } from '../middleware/auth.js';
import { loanApplicationUpload, memberDocumentUpload, memberFileUpload } from '../middleware/upload.js';

const router = express.Router();

router.use(requireAuth);

// Member self-service: always scoped to the signed-in member's own record.
router.get('/me', requireMember, getMyMemberData);
// An application comes with the borrower's and the co-maker's valid IDs.
router.post('/me/loan-requests', requireMember, loanApplicationUpload, createMemberLoanRequestWithIds);
router.get('/me/documents/:kind', requireMember, downloadMemberDocument);
router.get('/me/loan-history', requireMember, getMyLoanHistory);
router.get('/me/activity', requireMember, getMyActivity);
// Their attendance at cooperative activities (read-only) and the upcoming activities.
router.get('/me/attendance', requireMember, getMyAttendance);
// Their member ID card, to show its QR on the phone or download it.
router.get('/me/id-card', requireMember, getMyIdCard);

// Everything below is admin-only: member lists expose personal data.
router.use(requireAdmin);
router.get('/', listMembers);
// Member ID cards: several for the batch print, and the member a scanned card belongs to.
router.get('/id-cards', listMemberIdCards);
router.get('/by-qr/:code', findMemberByQr);
router.get('/statistics', getMemberStatistics);
router.get('/archived', listArchivedMembers);
// Loyalty awards: active members by full years of membership on the award date.
router.get('/loyalty', getLoyaltyReport);
router.get('/savings', listSavingsRecords);
router.post('/savings', createSavingsRecord);
router.post('/savings/withdrawals', createSavingsWithdrawal);
router.get('/savings/members', listSavingsMembers);
router.post('/import', importMembers);
// The applicant's valid ID (a back-to-back copy with 3 specimen signatures):
// AI reads it as it is picked, then the form shows how it compares with the applicant.
router.post('/id-reading', memberDocumentUpload.single('idDocument'), readMemberId);
router.post('/id-checks', previewMemberIdChecks);
// Add Member sends id_document_reading (the reading of idDocument) and acknowledge_id_warnings.
router.post('/', memberFileUpload.fields([
  { name: 'idDocument', maxCount: 1 },
  { name: 'profilePhoto', maxCount: 1 },
  { name: 'signatures', maxCount: 3 },
  { name: 'rsbsaDocument', maxCount: 1 },
]), createMember);
router.get('/:id', getMember);
router.get('/:id/id-card', getMemberIdCard);
// A new code for a lost or damaged card: the old card stops working.
router.post('/:id/id-card/reissue', reissueMemberIdCard);
router.get('/:id/savings', getMemberSavings);
// A member's dividend and patronage refund for a year: confidential, so the office only (shown under Savings).
router.get('/:id/dividend', getMemberDividend);
router.get('/:id/documents/:kind', downloadMemberDocument);
router.post('/:id/documents', memberFileUpload.fields([
  { name: 'idDocument', maxCount: 1 },
  { name: 'profilePhoto', maxCount: 1 },
  { name: 'signature1', maxCount: 1 },
  { name: 'signature2', maxCount: 1 },
  { name: 'signature3', maxCount: 1 },
  { name: 'rsbsaDocument', maxCount: 1 },
]), replaceMemberDocuments);
router.post('/:id/share-contributions', addShareContribution);
// Correct or delete one recorded by mistake (e.g. saved twice); not one from dues or a loan.
router.put('/:id/share-contributions/:contributionId', updateShareContribution);
router.delete('/:id/share-contributions/:contributionId', deleteShareContribution);
router.put('/:id', updateMember);
router.patch('/:id/archive', archiveMember);
router.patch('/:id/restore', restoreMember);

export default router;
