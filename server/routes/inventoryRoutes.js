import { Router } from 'express';
import inventoryController from '../controllers/inventoryController.js';
import { authenticate, authorize, requireStoreAccess, requirePermission } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  validateListInventory,
  validateExportInventory,
  validateInventoryItemId,
  validateAdjustInventory,
} from '../validators/inventoryValidators.js';

const router = Router();

// All inventory routes require authenticated user, verified store access, valid role, and inventory permission (admins bypass)
router.use(
  authenticate,
  requireStoreAccess,
  authorize('admin', 'salesman', 'collections'),
  requirePermission('inventory')
);

// GET /api/inventory & /api/inventory/export (Admin only)
router.get('/', validateListInventory, validate, inventoryController.listInventory);
router.get(
  '/export',
  authorize('admin'),
  validateExportInventory,
  validate,
  inventoryController.exportInventory
);

// POST /api/inventory/:itemId/adjust
router.post(
  '/:itemId/adjust',
  validateAdjustInventory,
  validate,
  inventoryController.adjustStock
);

// GET /api/inventory/:itemId/history
router.get(
  '/:itemId/history',
  validateInventoryItemId,
  validate,
  inventoryController.getItemHistory
);

export default router;

