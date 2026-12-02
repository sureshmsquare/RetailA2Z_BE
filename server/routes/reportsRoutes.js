import { Router } from 'express';
import reportsController from '../controllers/reportsController.js';
import { authenticate, authorize, requireStoreAccess } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  validateReportsSummaryQuery,
  validateTaxExportQuery,
} from '../validators/reportsValidators.js';

const router = Router();

// Reports are store-scoped and restricted to admins
router.use(authenticate, requireStoreAccess, authorize('admin'));

// GET /api/reports/summary
router.get('/summary', validateReportsSummaryQuery, validate, reportsController.getSummary);

// GET /api/reports/tax-export
router.get('/tax-export', validateTaxExportQuery, validate, reportsController.exportTaxCsv);

export default router;
