import { query } from 'express-validator';

export const validateDashboardSummary = [
  query('date')
    .optional()
    .trim()
    .matches(/^\d{4}-\d{2}-\d{2}$/)
    .withMessage('date must be in YYYY-MM-DD format'),
];
