import { Router } from 'express';
import settingsController from '../controllers/settingsController.js';
import { authenticate, authorize, requireStoreAccess } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  validateUpdateCompanySettings,
  validateUpdatePreferences,
  validateUpdateReceiptSettings,
  validateCreateStaff,
  validateUpdateStaff,
  validateToggleStaffStatus,
} from '../validators/settingsValidators.js';

const router = Router();

// Settings are strictly store-scoped and restricted to admins
router.use(authenticate, requireStoreAccess, authorize('admin'));

// GET /api/settings/company
router.get('/company', settingsController.getCompanySettings);

// PUT /api/settings/company
router.put(
  '/company',
  validateUpdateCompanySettings,
  validate,
  settingsController.updateCompanySettings
);

// PUT /api/settings/preferences
router.put(
  '/preferences',
  validateUpdatePreferences,
  validate,
  settingsController.updatePreferences
);

// GET /api/settings/receipt
router.get('/receipt', settingsController.getReceiptSettings);

// PUT /api/settings/receipt
router.put(
  '/receipt',
  validateUpdateReceiptSettings,
  validate,
  settingsController.updateReceiptSettings
);

// GET /api/settings/staff
router.get('/staff', settingsController.listStaff);

// POST /api/settings/staff
router.post('/staff', validateCreateStaff, validate, settingsController.createStaff);

// PUT /api/settings/staff/:id
router.put('/staff/:id', validateUpdateStaff, validate, settingsController.updateStaff);

// PATCH /api/settings/staff/:id/status
router.patch(
  '/staff/:id/status',
  validateToggleStaffStatus,
  validate,
  settingsController.toggleStaffStatus
);

export default router;

