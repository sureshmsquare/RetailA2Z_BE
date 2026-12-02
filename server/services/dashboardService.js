import mongoose from 'mongoose';
import Invoice from '../models/Invoice.js';
import DiscountRequest from '../models/DiscountRequest.js';
import CreditOverrideRequest from '../models/CreditOverrideRequest.js';
import Store from '../models/Store.js';
import { scopeToStore } from '../middleware/auth.js';
import { daysBetweenInStoreTz, getStoreToday } from '../utils/storeDate.js';

const OPEN_SETTLEMENT_STATUSES = ['unpaid', 'part_paid'];

/**
 * Counts distinct customers with at least one overdue posted invoice in the store.
 */
async function getOverdueCustomersCount(storeObjectId, now, storeTimezone) {
  const openInvoices = await Invoice.find(
    scopeToStore(
      {
        status: 'posted',
        settlementStatus: { $in: OPEN_SETTLEMENT_STATUSES },
        'customer.customerId': { $ne: null },
        dueDate: { $ne: null },
        'payment.balancePaise': { $gt: 0 },
      },
      storeObjectId
    )
  )
    .select('customer.customerId dueDate payment.balancePaise')
    .lean();

  const overdueCustomerIds = new Set();
  for (const inv of openInvoices) {
    const balancePaise = Math.max(0, Math.round(Number(inv.payment?.balancePaise) || 0));
    if (balancePaise <= 0) continue;

    const overdueDays = daysBetweenInStoreTz(inv.dueDate, now, storeTimezone);
    if (overdueDays > 0 && inv.customer?.customerId) {
      overdueCustomerIds.add(String(inv.customer.customerId));
    }
  }

  return overdueCustomerIds.size;
}

/**
 * Returns dashboard summary metrics scoped to the authenticated store.
 * Step 1 provides the Needs Your Attention counts; subsequent steps extend this payload.
 */
export async function getDashboardSummary({ storeId, date }) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const now = new Date();

  const store = await Store.findById(storeObjectId).select('timezone').lean();
  const storeTimezone = store?.timezone || 'Asia/Kolkata';
  const selectedDate = date || getStoreToday(storeTimezone).isoDateString;

  const [pendingDiscounts, pendingCreditOverrides, overdueCustomersCount] = await Promise.all([
    DiscountRequest.countDocuments(scopeToStore({ status: 'pending' }, storeObjectId)),
    CreditOverrideRequest.countDocuments(scopeToStore({ status: 'pending' }, storeObjectId)),
    getOverdueCustomersCount(storeObjectId, now, storeTimezone),
  ]);

  return {
    success: true,
    storeId: String(storeObjectId),
    date: selectedDate,
    timezone: storeTimezone,
    attention: {
      pendingDiscounts,
      pendingCreditOverrides,
      overdueCustomersCount,
    },
  };
}

export default {
  getDashboardSummary,
};
