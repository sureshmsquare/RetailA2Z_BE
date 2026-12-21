import { Router } from 'express';
import itemController from '../controllers/itemController.js';
import importController from '../controllers/importController.js';
import { authenticate, authorize, requireStoreAccess } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import upload from '../middleware/upload.js';
import {
  validateCreateItem,
  validateUpdateItem,
  validateSetPrice,
  validateSetStatus,
  validateApproveImport,
  validateCancelImport,
  validateScanBarcode,
  validateGenerateBarcode,
  validateBarcodeLabel,
} from '../validators/itemValidators.js';

const router = Router();

// All item endpoints require authenticated user and verified store context
router.use(authenticate, requireStoreAccess);

// 1. Active Item Search, Barcode Scan (Admin + Salesman) & Preview/Generate Codes (Admin only) - defined BEFORE /:id
router.get('/search', authorize('admin', 'salesman'), itemController.searchItems);
router.get('/scan/:code', authorize('admin', 'salesman'), validateScanBarcode, validate, itemController.scanItem);
router.get('/next-code', authorize('admin'), itemController.getNextProductCode);
router.post('/generate-barcode', authorize('admin'), validateGenerateBarcode, validate, itemController.generateBarcode);

// 2. Staged Import Endpoints (Admin only) - defined BEFORE /:id
router.get(
  '/import/template',
  authorize('admin'),
  importController.downloadTemplate
);

router.post(
  '/import/stage',
  authorize('admin'),
  upload.single('file'),
  importController.stageImport
);

router.get(
  '/import/:batchId',
  authorize('admin'),
  importController.getImportBatch
);

router.post(
  '/import/:batchId/approve',
  authorize('admin'),
  validateApproveImport,
  validate,
  importController.approveImport
);

router.post(
  '/import/:batchId/cancel',
  authorize('admin'),
  validateCancelImport,
  validate,
  importController.cancelImport
);

// 3. Admin Item Master Listing, Export & Creation (export placed before /:id)
router.get('/', authorize('admin'), itemController.listItems);
router.get('/export', authorize('admin'), itemController.exportItems);
router.post('/', authorize('admin'), validateCreateItem, validate, itemController.createItem);

// 4. Item Detail & Sub-resources
router.get('/:id', authorize('admin', 'salesman'), itemController.getItemById);
router.patch('/:id', authorize('admin'), validateUpdateItem, validate, itemController.updateItem);
router.patch('/:id/price', authorize('admin'), validateSetPrice, validate, itemController.setSellingPrice);
router.patch('/:id/status', authorize('admin'), validateSetStatus, validate, itemController.setStatus);
router.get('/:id/price-history', authorize('admin'), itemController.getPriceHistory);
router.get('/:id/stock-movements', authorize('admin'), itemController.getStockMovements);
router.get('/:id/barcode-label', authorize('admin'), validateBarcodeLabel, validate, itemController.downloadBarcodeLabel);

export default router;

