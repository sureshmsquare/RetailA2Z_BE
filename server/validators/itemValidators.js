import { body, param, query } from 'express-validator';
import mongoose from 'mongoose';
import { GST_SUPPLY_TYPES } from '../utils/gstRules.js';

const isValidObjectId = (value) => mongoose.Types.ObjectId.isValid(value);

function resolveBodyMoneyPaise(bodyObj, paiseField, rupeeField) {
  const rawPaise = bodyObj?.[paiseField];
  if (rawPaise !== undefined && rawPaise !== null && rawPaise !== '') {
    const num = Number(rawPaise);
    return Number.isFinite(num) ? Math.round(num) : null;
  }
  const rawRupee = bodyObj?.[rupeeField];
  if (rawRupee !== undefined && rawRupee !== null && rawRupee !== '') {
    const num = Number(rawRupee);
    return Number.isFinite(num) ? Math.round(num * 100) : null;
  }
  return null;
}

export const validateCreateItem = [
  body('productCode')
    .optional({ nullable: true })
    .isString()
    .withMessage('Product code must be a string')
    .trim(),
  body('barcode')
    .optional({ nullable: true, checkFalsy: true })
    .isString()
    .withMessage('Barcode must be a string')
    .trim()
    .isLength({ max: 64 })
    .withMessage('Barcode cannot exceed 64 characters'),
  body('name')
    .trim()
    .notEmpty()
    .withMessage('Item name is required'),
  body('unitsPerPack')
    .optional()
    .isInt({ min: 1 })
    .withMessage('Units per pack must be an integer of at least 1'),
  body('reorderPoint')
    .optional()
    .isFloat({ min: 0 })
    .withMessage('Reorder point must be a non-negative number'),
  body('mrp')
    .optional({ nullable: true })
    .isFloat({ min: 0 })
    .withMessage('MRP must be a non-negative number'),
  body('mrpPaise')
    .optional({ nullable: true })
    .isFloat({ min: 0 })
    .withMessage('MRP in paise must be a non-negative number'),
  body('sellingPrice')
    .optional({ nullable: true })
    .isFloat({ min: 0 })
    .withMessage('Selling price must be a non-negative number'),
  body('sellingPricePaise')
    .optional({ nullable: true })
    .isFloat({ min: 0 })
    .withMessage('Selling price in paise must be a non-negative number'),
  body('purchasePrice')
    .optional({ nullable: true, checkFalsy: true })
    .isFloat({ min: 0 })
    .withMessage('Purchase price must be a non-negative number'),
  body('purchasePricePaise')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 0 })
    .withMessage('Purchase price in paise must be a non-negative integer'),
  body('tax.hsnCode')
    .optional({ nullable: true })
    .isString()
    .withMessage('HSN/SAC code must be a string')
    .trim(),
  body('tax.taxRatePercent')
    .optional()
    .isFloat({ min: 0, max: 100 })
    .withMessage('Tax rate percent must be between 0 and 100'),
  body('tax.supplyType')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .toLowerCase()
    .isIn(GST_SUPPLY_TYPES)
    .withMessage(`Supply type must be one of: ${GST_SUPPLY_TYPES.join(', ')}`),
  body().custom((val, { req }) => {
    const supplyType = req.body?.tax?.supplyType
      ? String(req.body.tax.supplyType).trim().toLowerCase()
      : '';
    const taxRate =
      req.body?.tax?.taxRatePercent !== undefined && req.body?.tax?.taxRatePercent !== ''
        ? Number(req.body.tax.taxRatePercent)
        : 0;
    if (supplyType && ['nil_rated', 'exempt', 'non_gst'].includes(supplyType) && taxRate > 0) {
      throw new Error(`Supply type '${supplyType}' requires 0% tax rate.`);
    }
    const effectiveMrpPaise = resolveBodyMoneyPaise(req.body, 'mrpPaise', 'mrp');
    const effectiveSellingPaise = resolveBodyMoneyPaise(
      req.body,
      'sellingPricePaise',
      'sellingPrice'
    );
    if (
      effectiveMrpPaise !== null &&
      effectiveMrpPaise > 0 &&
      effectiveSellingPaise !== null &&
      effectiveSellingPaise > effectiveMrpPaise
    ) {
      throw new Error('Selling price cannot exceed MRP.');
    }
    return true;
  }),
];

export const validateUpdateItem = [
  param('id')
    .custom(isValidObjectId)
    .withMessage('Invalid item ID format'),
  body('productCode')
    .optional({ nullable: true }),
  body('barcode')
    .optional({ nullable: true, checkFalsy: true })
    .isString()
    .withMessage('Barcode must be a string')
    .trim()
    .isLength({ max: 64 })
    .withMessage('Barcode cannot exceed 64 characters'),
  body('name')
    .optional()
    .trim()
    .notEmpty()
    .withMessage('Item name cannot be empty'),
  body('unitsPerPack')
    .optional()
    .isInt({ min: 1 })
    .withMessage('Units per pack must be at least 1'),
  body('reorderPoint')
    .optional()
    .isFloat({ min: 0 })
    .withMessage('Reorder point must be a non-negative number'),
  body('purchasePrice')
    .optional({ nullable: true, checkFalsy: true })
    .isFloat({ min: 0 })
    .withMessage('Purchase price must be a non-negative number'),
  body('purchasePricePaise')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 0 })
    .withMessage('Purchase price in paise must be a non-negative integer'),
  body('tax.hsnCode')
    .optional({ nullable: true })
    .isString()
    .withMessage('HSN/SAC code must be a string')
    .trim(),
  body('tax.taxRatePercent')
    .optional()
    .isFloat({ min: 0, max: 100 })
    .withMessage('Tax rate percent must be between 0 and 100'),
  body('tax.supplyType')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .toLowerCase()
    .isIn(GST_SUPPLY_TYPES)
    .withMessage(`Supply type must be one of: ${GST_SUPPLY_TYPES.join(', ')}`),
  body('sellingPrice')
    .custom((val) => {
      if (val !== undefined) {
        throw new Error('Selling price cannot be updated via this endpoint. Use PATCH /api/items/:id/price');
      }
      return true;
    }),
  body('mrp')
    .custom((val) => {
      if (val !== undefined) {
        throw new Error('MRP cannot be updated directly. Update via import or dedicated pricing flow');
      }
      return true;
    }),
];

export const validateSetPrice = [
  param('id')
    .custom(isValidObjectId)
    .withMessage('Invalid item ID format'),
  body('price')
    .optional()
    .isFloat({ min: 0 })
    .withMessage('Selling price must be a non-negative number'),
  body('pricePaise')
    .optional()
    .isInt({ min: 0 })
    .withMessage('Selling price in paise must be a non-negative integer'),
  body('sellingPricePaise')
    .optional()
    .isInt({ min: 0 })
    .withMessage('Selling price in paise must be a non-negative integer'),
  body().custom((val, { req }) => {
    const hasPrice =
      (req.body.price !== undefined && req.body.price !== null && req.body.price !== '') ||
      (req.body.pricePaise !== undefined && req.body.pricePaise !== null && req.body.pricePaise !== '') ||
      (req.body.sellingPricePaise !== undefined &&
        req.body.sellingPricePaise !== null &&
        req.body.sellingPricePaise !== '');
    if (!hasPrice) {
      throw new Error('Selling price is required');
    }
    const mrpPaise = resolveBodyMoneyPaise(req.body, 'mrpPaise', 'mrp');
    const sellingPaise =
      resolveBodyMoneyPaise(req.body, 'sellingPricePaise', 'price') ??
      resolveBodyMoneyPaise(req.body, 'pricePaise', 'price');
    if (mrpPaise !== null && mrpPaise > 0 && sellingPaise !== null && sellingPaise > mrpPaise) {
      throw new Error('Selling price cannot exceed MRP.');
    }
    return true;
  }),
  body('reason')
    .optional()
    .trim(),
];

export const validateSetStatus = [
  param('id')
    .custom(isValidObjectId)
    .withMessage('Invalid item ID format'),
  body('status')
    .notEmpty()
    .withMessage('Status is required')
    .isIn(['draft', 'active', 'inactive'])
    .withMessage("Status must be 'draft', 'active', or 'inactive'"),
];

export const validateOpeningStock = [
  body('itemId')
    .notEmpty()
    .withMessage('Item ID is required')
    .custom(isValidObjectId)
    .withMessage('Invalid Item ID format'),
  body('quantity')
    .notEmpty()
    .withMessage('Opening stock quantity is required')
    .isFloat({ min: 0 })
    .withMessage('Opening stock quantity cannot be negative'),
  body('reference')
    .optional()
    .trim(),
];

export const validateStockAdjustment = [
  body('itemId')
    .notEmpty()
    .withMessage('Item ID is required')
    .custom(isValidObjectId)
    .withMessage('Invalid Item ID format'),
  body('quantity')
    .notEmpty()
    .withMessage('Adjustment quantity is required')
    .isFloat()
    .custom((val) => {
      if (Number(val) === 0) {
        throw new Error('Adjustment quantity cannot be zero');
      }
      return true;
    }),
  body('reason')
    .trim()
    .notEmpty()
    .withMessage('Reason is mandatory for stock adjustment'),
  body('reference')
    .optional()
    .trim(),
];

export const validateApproveImport = [
  param('batchId')
    .custom(isValidObjectId)
    .withMessage('Invalid import batch ID'),
  body().custom((val) => {
    if (!val.allValid && (!Array.isArray(val.rowNumbers) || val.rowNumbers.length === 0)) {
      throw new Error("Either 'allValid: true' or a non-empty 'rowNumbers' array must be provided.");
    }
    return true;
  }),
];

export const validateCancelImport = [
  param('batchId')
    .custom(isValidObjectId)
    .withMessage('Invalid import batch ID'),
];

export const validateScanBarcode = [
  param('code')
    .trim()
    .notEmpty()
    .withMessage('Barcode is required')
    .isLength({ max: 64 })
    .withMessage('Barcode cannot exceed 64 characters'),
];

export const validateGenerateBarcode = [
  body('itemId')
    .optional({ values: 'falsy' })
    .custom(isValidObjectId)
    .withMessage('Invalid item ID format'),
  body('confirmReplace')
    .optional()
    .isBoolean()
    .withMessage('confirmReplace must be a boolean'),
];

export const validateBarcodeLabel = [
  param('id')
    .custom(isValidObjectId)
    .withMessage('Invalid item ID format'),
  query('type')
    .optional()
    .trim()
    .toLowerCase()
    .isIn(['png', 'qr', 'zpl'])
    .withMessage('Label type must be png, qr, or zpl'),
  query('size')
    .optional()
    .trim()
    .matches(/^\d{2,3}x\d{2,3}$/i)
    .withMessage('Label size must be in WxH mm format (e.g. 50x30)'),
];

