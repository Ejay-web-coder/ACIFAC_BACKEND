import express from 'express';
import { requireAdmin, requireAuth, requireMember } from '../middleware/auth.js';
import { deleteMemberDistribution, getDistributions, getMyDistributions, saveDistributionYear, saveMemberDistribution } from './controller.js';

// Patronage & Dividends: the member reads their own; everything else is for
// administrators. The whole module is this folder, mounted once in src/app.js,
// and the member_distribution_years / member_distributions tables.
export const distributionRoutes = express.Router()
  .use(requireAuth)
  .get('/me', requireMember, getMyDistributions)
  .use(requireAdmin)
  .get('/', getDistributions)
  .put('/:kind/:year', saveDistributionYear)
  .put('/:kind/:year/members/:memberId', saveMemberDistribution)
  .delete('/:kind/:year/members/:memberId', deleteMemberDistribution);
