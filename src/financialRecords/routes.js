import express from 'express';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { getFinancialRecord, saveFinancialRecord } from './controller.js';

// Financial Record (harvester ledgers, trucking record): administrators only.
// The whole module is this folder, mounted once in src/app.js, and the
// financial_record_books table.
export const financialRecordRoutes = express.Router()
  .use(requireAuth, requireAdmin)
  .get('/:kind', getFinancialRecord)
  .put('/:kind', saveFinancialRecord);

// A record of a season can be larger than the 1 MB every other request is held
// to; Vercel takes at most 4.5 MB. Mounted before the app's own JSON parser.
export const financialRecordBody = express.json({ limit: '4mb' });
