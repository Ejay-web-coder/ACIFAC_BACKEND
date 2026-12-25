import express from 'express';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { setPcicIncome } from '../controllers/pcicIncomeController.js';

// PCIC income on the Dashboard's Capital: administrators only.
export const pcicIncomeRoutes = express.Router()
  .use(requireAuth, requireAdmin)
  .put('/', setPcicIncome);
