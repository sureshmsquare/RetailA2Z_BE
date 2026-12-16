import { body, param, query } from 'express-validator';
import mongoose from 'mongoose';

const isValidObjectId = (value) => mongoose.Types.ObjectId.isValid(String(value));

const inventoryFilterValidators = [
  query('categoryId')
    .optional({ values: 'falsy' })
    .custom((val) => val === 'all' || isValidObjectId(val))
    .withMessage('Invalid category ID format'),
];

export const validateListInventory = [
  query('page')
    .optional()
    .isInt({ min: 1 })
    .withMessage('Page must be a positive integer'),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 })
    .withMessage('Limit must be between 1 and 100'),
  ...inventoryFilterValidators,
];

export const validateExportInventory = [...inventoryFilterValidators];

export const validateInventoryItemId = [
  param('itemId')
    .notEmpty()
    .withMessage('Item ID is required')
    .custom(isValidObjectId)
    .withMessage('Invalid item ID format'),
];

export const validateAdjustInventory = [
  ...validateInventoryItemId,
  body('quantity')
    .notEmpty()
    .withMessage('Adjustment quantity is required')
    .isFloat()
    .withMessage('Adjustment quantity must be a valid number')
    .custom((val) => {
      const num = Number(val);
      if (!Number.isFinite(num) || num === 0) {
        throw new Error('Adjustment quantity must be a non-zero number');
      }
      return true;
    }),
  body('reason')
    .trim()
    .notEmpty()
    .withMessage('Reason is mandatory for stock adjustment'),
  body('notes')
    .optional({ nullable: true })
    .isString()
    .withMessage('Notes must be a string')
    .trim()
    .isLength({ max: 500 })
    .withMessage('Notes cannot exceed 500 characters'),
];

