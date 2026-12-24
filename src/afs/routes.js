import express from 'express';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { deleteStatement, downloadStatement, listStatements, updateStatement, uploadStatement } from './controller.js';
import { afsUpload } from './upload.js';

// Audited Financial Statements (Settings > AFS), for administrators only. The
// whole module is this folder, mounted once in src/app.js, and the
// audited_financial_statements table (sql/090).
export const afsRoutes = express.Router()
  .use(requireAuth, requireAdmin)
  .get('/', listStatements)
  .post('/', afsUpload, uploadStatement)
  .get('/:id/file', downloadStatement)
  .patch('/:id', updateStatement)
  .delete('/:id', deleteStatement);
