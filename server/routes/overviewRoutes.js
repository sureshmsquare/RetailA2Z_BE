import express from 'express';
import { authenticate, requireStoreAccess, authorize } from '../middleware/auth.js';
import overviewController from '../controllers/overviewController.js';

const router = express.Router();

/**
 * Access Control for Role Overview Summary:
 * Authenticate + requireStoreAccess.
 * Allowed roles: "admin", "salesman", "collections".
 */
router.use(authenticate, requireStoreAccess, authorize('admin', 'salesman', 'collections'));

router.get('/summary', overviewController.getSummary);

export default router;
