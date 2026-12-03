import { query } from 'express-validator';

function isValidCalendarDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export const validateDashboardSummary = [
  query('date')
    .optional()
    .trim()
    .custom(isValidCalendarDate)
    .withMessage('date must be a valid calendar date in YYYY-MM-DD format'),
];
