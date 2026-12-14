import { body, param } from 'express-validator';
import { isValidIndianMobile, normalizeIndianMobile } from '../utils/phone.js';
import { USER_ROLES, MODULE_PERMISSIONS } from '../models/User.js';

const SUPPORTED_CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'AED'];

const collapseSpaces = (value) =>
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value;

export const validateUpdateCompanySettings = [
  body('name')
    .customSanitizer(collapseSpaces)
    .notEmpty()
    .withMessage('Shop name is required')
    .isLength({ max: 120 })
    .withMessage('Shop name must be at most 120 characters'),

  body('legalName')
    .optional({ nullable: true })
    .customSanitizer((val) => (typeof val === 'string' ? collapseSpaces(val) : ''))
    .isLength({ max: 150 })
    .withMessage('Legal name must be at most 150 characters'),

  body('address.line1')
    .customSanitizer(collapseSpaces)
    .notEmpty()
    .withMessage('Address Line 1 is required')
    .isLength({ max: 200 })
    .withMessage('Address Line 1 must be at most 200 characters'),

  body('address.line2')
    .optional({ nullable: true })
    .customSanitizer((val) => (typeof val === 'string' ? collapseSpaces(val) : ''))
    .isLength({ max: 200 })
    .withMessage('Address Line 2 must be at most 200 characters'),

  body('address.pincode')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .custom((val) => {
      if (!val) return true;
      if (!/^\d{6}$/.test(String(val))) {
        throw new Error('PIN code must be a 6-digit number');
      }
      return true;
    }),

  body('address.city')
    .optional({ nullable: true })
    .customSanitizer((val) => (typeof val === 'string' ? collapseSpaces(val) : ''))
    .isLength({ max: 100 })
    .withMessage('City must be at most 100 characters'),

  body('address.state')
    .optional({ nullable: true })
    .customSanitizer((val) => (typeof val === 'string' ? collapseSpaces(val) : ''))
    .isLength({ max: 100 })
    .withMessage('State must be at most 100 characters'),

  body('phone')
    .optional({ nullable: true, checkFalsy: true })
    .custom((val) => {
      if (!val || String(val).trim() === '') return true;
      const trimmed = String(val).trim();
      if (isValidIndianMobile(trimmed)) return true;
      const digitsOnly = trimmed.replace(/\D/g, '');
      if (/^[+]?[\d\s\-().]{7,20}$/.test(trimmed) && digitsOnly.length >= 10 && digitsOnly.length <= 15) {
        return true;
      }
      throw new Error('Please enter a valid phone number (10 to 15 digits)');
    })
    .customSanitizer((val) => {
      if (!val || String(val).trim() === '') return '';
      const trimmed = String(val).trim();
      return normalizeIndianMobile(trimmed) || trimmed;
    }),

  body('email')
    .optional({ nullable: true, checkFalsy: true })
    .isEmail()
    .withMessage('Please enter a valid email address')
    .customSanitizer((val) => (!val || String(val).trim() === '' ? '' : String(val).trim().toLowerCase())),

  body('currency')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .toUpperCase()
    .isIn(SUPPORTED_CURRENCIES)
    .withMessage(`Currency must be one of: ${SUPPORTED_CURRENCIES.join(', ')}`),

  body('lowStockAlert')
    .optional({ nullable: true })
    .custom((val) => {
      if (val === undefined || val === null || val === '') return true;
      const num = Number(val);
      if (!Number.isInteger(num) || num < 0) {
        throw new Error('Low stock alert must be a non-negative whole number');
      }
      return true;
    })
    .customSanitizer((val) => (val === undefined || val === null || val === '' ? 5 : Number(val))),

  body('allowNegativeStock')
    .optional({ nullable: true })
    .custom((val) => {
      if (typeof val === 'boolean' || val === 'true' || val === 'false') return true;
      throw new Error('allowNegativeStock must be a boolean');
    })
    .customSanitizer((val) => val === true || val === 'true'),
];

const VALID_ROLES = Object.values(USER_ROLES);

const staffNameRule = body('name')
  .customSanitizer(collapseSpaces)
  .notEmpty()
  .withMessage('Staff name is required')
  .isLength({ max: 100 })
  .withMessage('Staff name must be at most 100 characters');

const staffRoleRule = body('role')
  .trim()
  .toLowerCase()
  .isIn(VALID_ROLES)
  .withMessage(`Role must be one of: ${VALID_ROLES.join(', ')}`);

const staffPermissionsRule = body('permissions')
  .optional({ nullable: true })
  .custom((val) => {
    if (val === undefined || val === null) return true;
    if (!Array.isArray(val)) {
      throw new Error('Permissions must be an array of module keys');
    }
    for (const perm of val) {
      const clean = String(perm || '').trim().toLowerCase();
      if (!MODULE_PERMISSIONS.includes(clean)) {
        throw new Error(`Invalid module permission: ${perm}`);
      }
    }
    return true;
  })
  .customSanitizer((val) => {
    if (!Array.isArray(val)) return [];
    const unique = new Set(
      val
        .map((p) => String(p || '').trim().toLowerCase())
        .filter((p) => MODULE_PERMISSIONS.includes(p))
    );
    return [...unique];
  });

export const validateCreateStaff = [
  staffNameRule,

  body('email')
    .trim()
    .notEmpty()
    .withMessage('Email is required')
    .isEmail()
    .withMessage('Please enter a valid email address')
    .customSanitizer((val) => String(val).trim().toLowerCase()),

  body('password')
    .isString()
    .withMessage('Password is required')
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters long'),

  staffRoleRule,
  staffPermissionsRule,
];

export const validateUpdateStaff = [
  param('id').isMongoId().withMessage('Invalid staff ID format'),
  staffNameRule,
  staffRoleRule,
  staffPermissionsRule,
];

export const validateToggleStaffStatus = [
  param('id').isMongoId().withMessage('Invalid staff ID format'),
  body('isActive')
    .optional()
    .custom((val) => {
      if (typeof val === 'boolean' || val === 'true' || val === 'false') return true;
      throw new Error('Field "isActive" must be a boolean');
    })
    .customSanitizer((val) => val === true || val === 'true'),
];

const booleanValidator = (fieldLabel) => (val) => {
  if (typeof val === 'boolean' || val === 'true' || val === 'false') return true;
  throw new Error(`${fieldLabel} must be a boolean`);
};

const toBoolean = (val) => val === true || val === 'true';

export const validateUpdatePreferences = [
  body('lowStockAlert')
    .optional({ nullable: true })
    .custom((val) => {
      if (val === undefined || val === null || val === '') return true;
      const num = Number(val);
      if (!Number.isInteger(num) || num < 0) {
        throw new Error('Low stock alert must be a non-negative whole number');
      }
      return true;
    })
    .customSanitizer((val) => (val === undefined || val === null || val === '' ? 5 : Number(val))),

  body('allowNegativeStock')
    .optional({ nullable: true })
    .custom(booleanValidator('allowNegativeStock'))
    .customSanitizer(toBoolean),

  body('taxSettings')
    .optional({ nullable: true })
    .custom((val) => {
      if (typeof val !== 'object' || Array.isArray(val)) {
        throw new Error('taxSettings must be an object');
      }
      return true;
    }),

  body('taxSettings.defaultTaxRate')
    .optional({ nullable: true })
    .custom((val) => {
      const num = Number(val);
      if (!Number.isFinite(num) || num < 0 || num > 100) {
        throw new Error('Default tax rate must be between 0 and 100');
      }
      return true;
    })
    .customSanitizer((val) => Number(val)),

  body('taxSettings.isTaxInclusive')
    .optional({ nullable: true })
    .custom(booleanValidator('isTaxInclusive'))
    .customSanitizer(toBoolean),

  body('paymentModes')
    .optional({ nullable: true })
    .custom((val) => {
      if (typeof val !== 'object' || Array.isArray(val)) {
        throw new Error('paymentModes must be an object');
      }
      return true;
    }),

  body('paymentModes.cash')
    .optional({ nullable: true })
    .custom(booleanValidator('paymentModes.cash'))
    .customSanitizer(toBoolean),

  body('paymentModes.upi')
    .optional({ nullable: true })
    .custom(booleanValidator('paymentModes.upi'))
    .customSanitizer(toBoolean),

  body('paymentModes.card')
    .optional({ nullable: true })
    .custom(booleanValidator('paymentModes.card'))
    .customSanitizer(toBoolean),

  body('paymentModes.credit')
    .optional({ nullable: true })
    .custom(booleanValidator('paymentModes.credit'))
    .customSanitizer(toBoolean),

  body('notifications')
    .optional({ nullable: true })
    .custom((val) => {
      if (typeof val !== 'object' || Array.isArray(val)) {
        throw new Error('notifications must be an object');
      }
      return true;
    }),

  body('notifications.creditAlerts')
    .optional({ nullable: true })
    .custom(booleanValidator('notifications.creditAlerts'))
    .customSanitizer(toBoolean),

  body('notifications.overdueAlerts')
    .optional({ nullable: true })
    .custom(booleanValidator('notifications.overdueAlerts'))
    .customSanitizer(toBoolean),
];

const MAX_SIGNATURE_BYTES = 300 * 1024;
const SIGNATURE_DATA_URL_RE = /^data:image\/(png|jpeg|jpg);base64,([A-Za-z0-9+/=]+)$/i;

export const validateUpdateReceiptSettings = [
  body('receiptSettings')
    .optional({ nullable: true })
    .custom((val) => {
      if (typeof val !== 'object' || Array.isArray(val)) {
        throw new Error('receiptSettings must be an object');
      }
      return true;
    }),

  body('receiptSettings.billLayout')
    .optional({ nullable: true })
    .customSanitizer((val) => (typeof val === 'string' ? val.trim() : val))
    .isIn(['A4', '80mm'])
    .withMessage('Bill layout must be A4 or 80mm'),

  body('receiptSettings.signatoryName')
    .optional({ nullable: true })
    .customSanitizer((val) => (typeof val === 'string' ? collapseSpaces(val) : ''))
    .isLength({ max: 120 })
    .withMessage('Signatory name must be at most 120 characters'),

  body('receiptSettings.terms')
    .optional({ nullable: true })
    .customSanitizer((val) => (typeof val === 'string' ? val.trim() : ''))
    .isLength({ max: 2000 })
    .withMessage('Terms & conditions must be at most 2000 characters'),

  body('authorisedSignature')
    .optional({ nullable: true })
    .custom((val) => {
      if (val === null || val === '') return true;
      if (typeof val !== 'string') {
        throw new Error('Authorised signature must be a Base64 PNG or JPEG image');
      }
      const match = SIGNATURE_DATA_URL_RE.exec(val.trim());
      if (!match) {
        throw new Error('Signature image must be a valid PNG or JPEG Base64 data URL');
      }
      const byteSize = Buffer.byteLength(match[2], 'base64');
      if (byteSize > MAX_SIGNATURE_BYTES) {
        throw new Error('Signature image size must not exceed 300KB');
      }
      return true;
    })
    .customSanitizer((val) => (val === null || val === '' ? null : String(val).trim())),
];

export default {
  validateUpdateCompanySettings,
  validateUpdatePreferences,
  validateUpdateReceiptSettings,
  validateCreateStaff,
  validateUpdateStaff,
  validateToggleStaffStatus,
};

