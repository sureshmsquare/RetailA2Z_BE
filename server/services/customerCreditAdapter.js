import mongoose from 'mongoose';
import Customer from '../models/Customer.js';
import Invoice from '../models/Invoice.js';
import Store from '../models/Store.js';
import { scopeToStore } from '../middleware/auth.js';
import { toRupees } from '../utils/money.js';
import { daysBetweenInStoreTz } from '../utils/storeDate.js';

/**
 * Aggregates live open invoice balances (outstanding, overdue, oldest overdue days)
 * for one or more customers in a store, or all customers in the store when customerIds is null.
 *
 * @param {string|mongoose.Types.ObjectId} storeId
 * @param {Array<string|mongoose.Types.ObjectId>|null} customerIds
 * @param {mongoose.ClientSession|null} session
 * @returns {Promise<Map<string, { outstandingPaise: number, overduePaise: number, oldestOverdueDays: number }>>}
 */
export async function getCustomerBalancesMap(storeId, customerIds = null, session = null) {
  const balancesMap = new Map();
  if (Array.isArray(customerIds) && customerIds.length === 0) {
    return balancesMap;
  }

  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const invoiceFilter = {
    storeId: storeObjectId,
    settlementStatus: { $in: ['unpaid', 'part_paid'] },
    status: 'posted',
  };

  if (Array.isArray(customerIds)) {
    invoiceFilter['customer.customerId'] = {
      $in: customerIds.map((id) => new mongoose.Types.ObjectId(String(id))),
    };
  } else {
    invoiceFilter['customer.customerId'] = { $ne: null };
  }

  const [openInvoices, storeDoc] = await Promise.all([
    Invoice.find(invoiceFilter)
      .select('customer.customerId payment.balancePaise dueDate')
      .session(session || null)
      .lean(),
    Store.findById(storeObjectId).select('timezone').session(session || null).lean(),
  ]);

  const storeTimezone = storeDoc?.timezone || 'Asia/Kolkata';
  const now = new Date();

  for (const inv of openInvoices) {
    const custId = inv.customer?.customerId ? String(inv.customer.customerId) : null;
    if (!custId) continue;

    const bal = Math.max(0, Math.round(Number(inv.payment?.balancePaise) || 0));
    if (bal <= 0) continue;

    let entry = balancesMap.get(custId);
    if (!entry) {
      entry = { outstandingPaise: 0, overduePaise: 0, oldestOverdueDays: 0 };
      balancesMap.set(custId, entry);
    }

    entry.outstandingPaise += bal;
    if (inv.dueDate) {
      const days = daysBetweenInStoreTz(inv.dueDate, now, storeTimezone);
      if (days > 0) {
        entry.overduePaise += bal;
        if (days > entry.oldestOverdueDays) {
          entry.oldestOverdueDays = days;
        }
      }
    }
  }

  return balancesMap;
}

/**
 * Live invoice balance provider calculated directly from posted open invoices.
 * BR-05 & CR-02: Live sum of unpaid/part_paid invoice balances and derived overdue days
 * based strictly on calendar due date in the store timezone.
 */
async function defaultInvoiceBalanceProvider(storeId, customerId, session = null) {
  try {
    const balancesMap = await getCustomerBalancesMap(storeId, [customerId], session);
    return (
      balancesMap.get(String(customerId)) || {
        outstandingPaise: 0,
        overduePaise: 0,
        oldestOverdueDays: 0,
      }
    );
  } catch {
    return { outstandingPaise: 0, overduePaise: 0, oldestOverdueDays: 0 };
  }
}

let invoiceBalanceProvider = defaultInvoiceBalanceProvider;

/**
 * Test helper to override the balance provider for mocking in tests.
 */
export function setInvoiceBalanceProvider(providerFn) {
  invoiceBalanceProvider = providerFn;
}

/**
 * Test helper to reset the balance provider to its default calculation.
 */
export function resetInvoiceBalanceProvider() {
  invoiceBalanceProvider = defaultInvoiceBalanceProvider;
}

/**
 * Customer Credit Adapter - The ONLY place in billing that knows Customer model field names.
 */
export async function getCreditProfile(storeId, customerId, session = null) {
  if (!customerId) return null;

  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const customerObjectId = new mongoose.Types.ObjectId(String(customerId));

  const customer = await Customer.findOne(
    scopeToStore({ _id: customerObjectId }, storeObjectId)
  ).session(session || null);

  if (!customer) return null;

  const balances = await invoiceBalanceProvider(storeObjectId, customerObjectId, session);

  const creditAllowed = Boolean(customer.creditEnabled);
  const creditLimitPaise =
    creditAllowed && customer.creditLimitPaise !== null && customer.creditLimitPaise !== undefined
      ? Math.max(0, Math.round(Number(customer.creditLimitPaise)))
      : 0;
  const creditDays = creditAllowed && customer.creditDays ? Number(customer.creditDays) : null;
  const creditRestricted = Boolean(customer.creditRestricted);

  return {
    customerId: customer._id.toString(),
    code: customer.customerCode || '',
    name: customer.name || '',
    mobile: customer.mobile || '',
    isActive: Boolean(customer.isActive),
    creditAllowed,
    creditLimitPaise,
    creditDays,
    creditRestricted,
    outstandingPaise: Math.max(0, Math.round(Number(balances?.outstandingPaise) || 0)),
    overduePaise: Math.max(0, Math.round(Number(balances?.overduePaise) || 0)),
    oldestOverdueDays: Math.max(0, Number(balances?.oldestOverdueDays) || 0),
  };
}

/**
 * Returns customer credit details formatted for the billing credit panel.
 */
export async function getCustomerCredit(storeId, customerId, session = null) {
  const profile = await getCreditProfile(storeId, customerId, session);
  if (!profile) return null;

  const terms =
    profile.creditAllowed && profile.creditDays ? `${profile.creditDays} days` : 'No credit';

  let status = 'within_limit';
  if (profile.creditRestricted) {
    status = 'restricted';
  } else if (!profile.creditAllowed) {
    status = 'no_credit';
  } else if (profile.overduePaise > 0) {
    status = 'overdue';
  } else if (profile.outstandingPaise > profile.creditLimitPaise) {
    status = 'over_limit';
  } else {
    status = 'within_limit';
  }

  const availableCreditPaise = Math.max(0, profile.creditLimitPaise - profile.outstandingPaise);

  return {
    ...profile,
    terms,
    status,
    creditLimit: toRupees(profile.creditLimitPaise),
    outstanding: toRupees(profile.outstandingPaise),
    overdue: toRupees(profile.overduePaise),
    availableCredit: toRupees(availableCreditPaise),
  };
}

export default {
  getCustomerBalancesMap,
  getCreditProfile,
  getCustomerCredit,
  setInvoiceBalanceProvider,
  resetInvoiceBalanceProvider,
};
