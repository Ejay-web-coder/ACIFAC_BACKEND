import express from 'express';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { getAnnualBook, listAnnualBooks, saveAnnualBook } from './controller.js';

// Annual Book (Settings): administrators only. The whole module is this folder,
// mounted once in src/app.js, and the annual_books table.
export const annualBookRoutes = express.Router()
  .use(requireAuth, requireAdmin)
  .get('/', listAnnualBooks)
  .get('/:year', getAnnualBook)
  .post('/:year', saveAnnualBook);
