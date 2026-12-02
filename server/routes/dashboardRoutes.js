import express from 'express';
import { authenticate, requireStoreAccess, authorize } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import dashboardController from '../controllers/dashboardController.js';
import { validateDashboardSummary } from '../validators/dashboardValidators.js';

const router = express.Router();

/**
 * Access Control for Admin Dashboard:
 * Authenticate + requireStoreAccess.
 * Allowed roles: "admin" only.
 */
router.use(authenticate, requireStoreAccess, authorize('admin'));

router.get(
  '/summary',
  validateDashboardSummary,
  validate,
  dashboardController.getSummary
);

export default router;
