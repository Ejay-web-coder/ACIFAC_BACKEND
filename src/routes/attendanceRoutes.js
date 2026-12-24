import express from 'express';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import {
  cancelActivity,
  createActivity,
  deleteActivity,
  deleteAttendanceRecord,
  finalizeAttendance,
  getActivity,
  getActivityHistory,
  getAttendanceDashboard,
  getFines,
  getMemberParticipation,
  getParticipationReport,
  listActivities,
  listActivityMembers,
  listAttendanceRecords,
  saveAttendance,
  saveFines,
  scanCheckIn,
  updateActivity,
} from '../controllers/attendanceController.js';

// Member attendance monitoring, for the office only. Members read their own
// records through GET /api/members/me/attendance.
const router = express.Router();

router.use(requireAuth, requireAdmin);
router.get('/dashboard', getAttendanceDashboard);
router.get('/activities', listActivities);
router.post('/activities', createActivity);
router.get('/activities/:id', getActivity);
router.put('/activities/:id', updateActivity);
// Removes the activity with its attendance and unpaid meeting dues (refused once any due was paid).
router.delete('/activities/:id', deleteActivity);
router.patch('/activities/:id/cancel', cancelActivity);
router.get('/activities/:id/members', listActivityMembers);
router.put('/activities/:id/attendance', saveAttendance);
// Check-in at the door: a scanned member ID marks the member present (or late).
router.post('/activities/:id/scan', scanCheckIn);
router.post('/activities/:id/finalize', finalizeAttendance);
router.get('/activities/:id/history', getActivityHistory);
router.get('/records', listAttendanceRecords);
// One member's attendance record (edited through PUT /activities/:id/attendance).
router.delete('/records/:id', deleteAttendanceRecord);
router.get('/reports/participation', getParticipationReport);
router.get('/members/:memberId', getMemberParticipation);
// The absence fines (meeting and General Assembly) the office sets.
router.get('/fines', getFines);
router.put('/fines', saveFines);

export default router;
