import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { query } from './config/db.js';
import { isAllowedOrigin, isProduction } from './config/env.js';
import { csrfProtection, noStore, securityHeaders } from './middleware/security.js';
import { errorHandler } from './utils/http.js';
import authRoutes from './routes/authRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import memberRoutes from './routes/memberRoutes.js';
import machineryRoutes from './routes/machineryRoutes.js';
import kadiwaRoutes from './routes/kadiwaRoutes.js';
import vendorRoutes from './routes/vendorRoutes.js';
import ocrRoutes from './routes/ocrRoutes.js';
import loanRoutes from './routes/loanRoutes.js';
import attendanceRoutes from './routes/attendanceRoutes.js';
import orgChartRoutes from './routes/orgChartRoutes.js';
import aboutRoutes from './routes/aboutRoutes.js';
import policyRoutes from './routes/policyRoutes.js';
import { announcementRoutes, eventRoutes, legalDocumentRoutes, notificationRoutes } from './routes/communicationRoutes.js';
import { duesRoutes, pushRoutes } from './routes/duesRoutes.js';
import { otherIncomeRoutes } from './routes/otherIncomeRoutes.js';
import { pcicIncomeRoutes } from './routes/pcicIncomeRoutes.js';
import { paymentChannelRoutes, paymentSubmissionRoutes } from './routes/onlinePaymentRoutes.js';
// Cash Ledger: a module of its own (src/cashLedger, ledger_* tables); removing this import and its app.use removes it.
import { cashLedgerRoutes } from './cashLedger/routes.js';
// Financial Record saved for every administrator (src/financialRecords, financial_record_books).
import { financialRecordBody, financialRecordRoutes } from './financialRecords/routes.js';
// Patronage & Dividends entered per member (src/distributions, member_distribution_years / member_distributions).
import { distributionRoutes } from './distributions/routes.js';
// Annual Book: each year's operations saved (src/annualBook, annual_books).
import { annualBookRoutes } from './annualBook/routes.js';
// Audited Financial Statements uploaded per year (src/afs, audited_financial_statements).
import { afsRoutes } from './afs/routes.js';
import { flushPushOutbox, pushAfterResponse } from './services/pushService.js';
import { refreshDuesReminders } from './services/dues.js';
import { refreshLoyaltyMilestones } from './services/loyalty.js';
import { announceChanges, isListening } from './services/events.js';
import { refreshLoanStatuses } from './services/loanService.js';
import { refreshRentalStatuses } from './controllers/machineryController.js';
import { retryDueScans } from './controllers/ocrController.js';
import { flushSmsOutbox } from './services/smsService.js';

export function createApp() {
  const app = express();
  // Hosting platforms (Render, Railway, Fly, etc.) terminate TLS at a proxy.
  app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS || 1));
  app.disable('x-powered-by');

  app.use(cors({
    origin: (origin, callback) => callback(null, !origin || isAllowedOrigin(origin)),
    credentials: true,
    allowedHeaders: ['Content-Type', 'X-Requested-With', 'X-Session-Activity'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  }));
  app.use(securityHeaders);
  app.use('/api/financial-records', financialRecordBody);
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  app.get('/', (req, res) => {
    res.status(200).json({ name: 'ACIFAC backend', status: 'running', health: '/api/health' });
  });

  app.get('/api/health', async (req, res) => {
    try {
      await query('SELECT 1');
      res.status(200).json({ ok: true, message: 'Backend healthy.', liveUpdates: isListening() });
    } catch (error) {
      console.error('Health check failed:', error.message);
      res.status(500).json({ ok: false, message: 'Database unavailable.' });
    }
  });

  // Vercel Cron replacement for the hourly timer in server.js. Vercel sends
  // "Authorization: Bearer <CRON_SECRET>" with every scheduled invocation.
  // It runs at 00:00 UTC (08:00 in Manila), inside the SMS sending hours, so
  // reminder texts queued overnight go out every morning even if nobody opens
  // the system that day.
  app.get('/api/cron/refresh-loans', async (req, res) => {
    const secret = process.env.CRON_SECRET;
    if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
      return res.status(401).json({ success: false, message: 'Unauthorized.' });
    }
    await Promise.all([refreshLoanStatuses({ force: true }), refreshRentalStatuses(), refreshDuesReminders(), refreshLoyaltyMilestones()]);
    await flushSmsOutbox();
    await flushPushOutbox();
    // Scans still queued for another AI reading (the OCR Scanner page also reads them while it is open).
    await retryDueScans({ limit: 1 }).catch((error) => console.warn('OCR retry queue:', error.message));
    return res.status(200).json({ ok: true });
  });

  app.use('/api', rateLimit({
    windowMs: 60 * 1000,
    max: Number(process.env.API_RATE_LIMIT_PER_MINUTE || 600),
    standardHeaders: true,
    legacyHeaders: false,
    // Live updates and the every-3-seconds change poll.
    skip: (req) => req.path === '/events' || req.path === '/events/changes',
    message: { success: false, message: 'Too many requests. Please slow down.' },
  }));
  app.use('/api', noStore, csrfProtection);
  // Notifications a request created also go to the phones that turned them on.
  app.use('/api', pushAfterResponse);

  app.use('/api/auth', authRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/members', memberRoutes);
  app.use('/api/loans', loanRoutes);
  app.use('/api/machinery', machineryRoutes);
  app.use('/api/kadiwa', kadiwaRoutes);
  app.use('/api/vendor', vendorRoutes);
  app.use('/api/ocr', ocrRoutes);
  app.use('/api/attendance', attendanceRoutes);
  app.use('/api/org-chart', orgChartRoutes);
  app.use('/api/about', aboutRoutes);
  app.use('/api/policies', policyRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/announcements', announcementRoutes);
  app.use('/api/legal-documents', legalDocumentRoutes);
  app.use('/api/events', eventRoutes);
  app.use('/api/dues', duesRoutes);
  app.use('/api/push', pushRoutes);
  app.use('/api/other-income', otherIncomeRoutes);
  app.use('/api/pcic-income', pcicIncomeRoutes);
  app.use('/api/payment-submissions', paymentSubmissionRoutes);
  app.use('/api/payment-channels', paymentChannelRoutes);
  app.use('/api/cash-ledger', announceChanges('cash_ledger'), cashLedgerRoutes);
  app.use('/api/financial-records', financialRecordRoutes);
  app.use('/api/distributions', distributionRoutes);
  app.use('/api/annual-book', annualBookRoutes);
  app.use('/api/afs', afsRoutes);

  app.use('/api', (req, res) => res.status(404).json({ success: false, message: 'Endpoint not found.' }));
  app.use(errorHandler);

  if (!isProduction) app.set('json spaces', 0);
  return app;
}
