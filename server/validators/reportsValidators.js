import { query } from 'express-validator';
import { EXPORT_TYPE_ALIASES } from '../utils/taxExportCsv.js';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function isValidIsoDate(val) {
  if (!ISO_DATE_RE.test(String(val))) {
    throw new Error('Date must be in YYYY-MM-DD format');
  }
  const [y, m, d] = String(val).split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() + 1 !== m || utc.getUTCDate() !== d) {
    throw new Error('Date is not a valid calendar date');
  }
  return true;
}

export const validateReportsSummaryQuery = [
  query('range')
    .optional({ values: 'falsy' })
    .isIn(['7d', '30d', '90d'])
    .withMessage('range must be one of 7d, 30d, or 90d'),
  query('startDate')
    .optional({ values: 'falsy' })
    .custom(isValidIsoDate),
  query('endDate')
    .optional({ values: 'falsy' })
    .custom(isValidIsoDate),
  query('limit')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 50 })
    .withMessage('limit must be an integer between 1 and 50'),
];

export const validateTaxStatusQuery = [
  query('month')
    .optional({ values: 'falsy' })
    .custom((val) => {
      if (!MONTH_RE.test(String(val))) {
        throw new Error('month must be in YYYY-MM format');
      }
      return true;
    }),
];

export const validateTaxExportQuery = [
  query('type')
    .notEmpty()
    .withMessage('type is required')
    .custom((val) => {
      const normalized = String(val || '').trim().toUpperCase();
      if (!EXPORT_TYPE_ALIASES[normalized]) {
        throw new Error('type must be one of B2B, B2CS, HSN, DOCS, CDN, or TAX_SUMMARY');
      }
      return true;
    }),
  query('section')
    .optional({ values: 'falsy' })
    .trim()
    .toUpperCase()
    .isIn(['B2B', 'B2C'])
    .withMessage('section must be B2B or B2C'),
  query('month')
    .optional({ values: 'falsy' })
    .custom((val) => {
      if (!MONTH_RE.test(String(val))) {
        throw new Error('month must be in YYYY-MM format');
      }
      return true;
    }),
];
