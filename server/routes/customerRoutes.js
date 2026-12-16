import { Router } from 'express';
import customerController from '../controllers/customerController.js';
import { authenticate, authorize, requireStoreAccess, requirePermission } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import upload from '../middleware/upload.js';
import {
  validateCreateCustomer,
  validateUpdateCustomer,
  validateUpdateCreditTerms,
  validateSetCustomerStatus,
  validateLookupCustomer,
  validateCustomerImportBatchId,
  validateApproveCustomerImport,
  validateCancelCustomerImport,
} from '../validators/customerValidators.js';

const router = Router();

// All customer endpoints require authenticated user, verified store access, and customers permission (admins bypass)
router.use(authenticate, requireStoreAccess, requirePermission('customers'));

// 1. Mobile lookup suggestions (Admin, Salesman, Collections) - MUST be defined BEFORE /:id
router.get(
  '/lookup',
  authorize('admin', 'salesman', 'collections'),
  validateLookupCustomer,
  validate,
  customerController.lookupCustomers
);

// 1b. Staged Customer Import Endpoints (Admin only) - MUST be defined BEFORE /:id
router.get(
  '/import/template',
  authorize('admin'),
  customerController.downloadImportTemplate
);

router.post(
  '/import/stage',
  authorize('admin'),
  upload.single('file'),
  customerController.stageImport
);

router.get(
  '/import/:batchId',
  authorize('admin'),
  validateCustomerImportBatchId,
  validate,
  customerController.getImportBatch
);

router.post(
  '/import/:batchId/approve',
  authorize('admin'),
  validateApproveCustomerImport,
  validate,
  customerController.approveImport
);

router.post(
  '/import/:batchId/cancel',
  authorize('admin'),
  validateCancelCustomerImport,
  validate,
  customerController.cancelImport
);

// 2. Customer Directory Listing, Export & Creation (export placed before /:id)
router.get(
  '/',
  authorize('admin', 'salesman', 'collections'),
  customerController.listCustomers
);

router.get(
  '/export',
  authorize('admin'),
  customerController.exportCustomers
);

router.post(
  '/',
  authorize('admin', 'salesman'),
  validateCreateCustomer,
  validate,
  customerController.createCustomer
);

// 3. Customer Detail & Actions
router.get(
  '/:id',
  authorize('admin', 'salesman', 'collections'),
  customerController.getCustomerById
);

router.put(
  '/:id',
  authorize('admin', 'salesman'),
  validateUpdateCustomer,
  validate,
  customerController.updateCustomer
);

router.put(
  '/:id/credit-terms',
  authorize('admin'),
  validateUpdateCreditTerms,
  validate,
  customerController.updateCreditTerms
);

router.patch(
  '/:id/status',
  authorize('admin'),
  validateSetCustomerStatus,
  validate,
  customerController.setCustomerStatus
);

router.get(
  '/:id/credit-history',
  authorize('admin', 'collections'),
  customerController.getCreditHistory
);

export default router;
