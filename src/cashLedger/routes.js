import express from 'express';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import {
  createCategory, createEntry, createImport, createYear, deleteCategory, deleteEntry, deleteImport, deleteYear, entryHistory, getEntry, lastEntryOfPayee,
  listCategories, listEntries, listImports, listParticulars, listYears, reorderCategories, undoImport, updateCashInBank, updateCategory, updateEntry, updateYear,
} from './controller.js';
import { getIncome } from './income.js';

// Cash Ledger (the office's cash book): administrators only. The whole module
// is this folder, mounted once in src/app.js, and its ledger_* tables.
export const cashLedgerRoutes = express.Router()
  .use(requireAuth, requireAdmin)
  .get('/years', listYears)
  .get('/income', getIncome)
  .post('/years', createYear)
  .patch('/years/:id', updateYear)
  .put('/years/:id/cash-in-bank', updateCashInBank)
  .delete('/years/:id', deleteYear)
  .get('/years/:id/entries', listEntries)
  .get('/years/:id/imports', listImports)
  .post('/years/:id/imports', createImport)
  .delete('/imports/:id', undoImport)
  .delete('/imports/:id/record', deleteImport)
  .get('/categories', listCategories)
  .post('/categories', createCategory)
  .put('/categories/order', reorderCategories)
  .patch('/categories/:id', updateCategory)
  .delete('/categories/:id', deleteCategory)
  .get('/particulars', listParticulars)
  .get('/last-entry', lastEntryOfPayee)
  .post('/entries', createEntry)
  .get('/entries/:id', getEntry)
  .put('/entries/:id', updateEntry)
  .delete('/entries/:id', deleteEntry)
  .get('/entries/:id/history', entryHistory);
