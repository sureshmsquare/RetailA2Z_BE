import mongoose from 'mongoose';
import Invoice from '../models/Invoice.js';
import Receipt from '../models/Receipt.js';
import DiscountRequest from '../models/DiscountRequest.js';
import CreditOverrideRequest from '../models/CreditOverrideRequest.js';
import Store from '../models/Store.js';
import User from '../models/User.js';
import { scopeToStore } from '../middleware/auth.js';
import { toRupees } from '../utils/money.js';
import {
  daysBetweenInStoreTz,
  getStoreDayRangeUtc,
  getStoreToday,
  shiftStoreDateString,
} from '../utils/storeDate.js';

const OPEN_SETTLEMENT_STATUSES = ['unpaid', 'part_paid'];

const COLLECTION_MODE_META = [
  { mode: 'CASH', label: 'Cash' },
  { mode: 'UPI', label: 'UPI' },
  { mode: 'CARD', label: 'Cards' },
  { mode: 'OTHER', label: 'Other' },
];

/**
 * Builds collection mix breakdown from Receipt mode aggregation results.
 */
function buildCollectionMix(collectionsAgg = []) {
  const byMode = new Map();
  let totalPaise = 0;
  let receiptsCount = 0;

  for (const row of collectionsAgg) {
    const mode = String(row._id || 'OTHER').toUpperCase();
    const amountPaise = Math.max(0, Math.round(Number(row.amountPaise) || 0));
    const count = Number(row.count) || 0;
    const prev = byMode.get(mode) || { amountPaise: 0, count: 0 };
    byMode.set(mode, {
      amountPaise: prev.amountPaise + amountPaise,
      count: prev.count + count,
    });
    totalPaise += amountPaise;
    receiptsCount += count;
  }

  const modes = COLLECTION_MODE_META.filter(({ mode }) => {
    if (mode !== 'OTHER') return true;
    return (byMode.get('OTHER')?.amountPaise || 0) > 0;
  }).map(({ mode, label }) => {
    const entry = byMode.get(mode) || { amountPaise: 0, count: 0 };
    const percentage =
      totalPaise > 0
        ? Number(((entry.amountPaise / totalPaise) * 100).toFixed(1))
        : 0;
    return {
      mode,
      label,
      amountPaise: entry.amountPaise,
      amount: toRupees(entry.amountPaise),
      count: entry.count,
      percentage,
    };
  });

  return {
    totalPaise,
    total: toRupees(totalPaise),
    receiptsCount,
    modes,
  };
}

/**
 * Formats a 'YYYY-MM-DD' calendar date into short weekday ('Mon') and day-month ('02 Dec').
 */
function formatSeriesLabels(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utcDate = new Date(Date.UTC(y, m - 1, d));
  const label = new Intl.DateTimeFormat('en-IN', {
    weekday: 'short',
    timeZone: 'UTC',
  }).format(utcDate);
  const shortDate = new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    timeZone: 'UTC',
  }).format(utcDate);
  return { label, shortDate };
}

/**
 * Builds an ordered 7-day Sales & Collections series ending on selectedDate.
 */
function buildSevenDaySeries(selectedDate, dailySalesAgg = [], dailyCollectionsAgg = []) {
  const salesByDate = new Map(
    dailySalesAgg.map((row) => [
      String(row._id),
      Math.max(0, Math.round(Number(row.salesPaise) || 0)),
    ])
  );
  const collectionsByDate = new Map(
    dailyCollectionsAgg.map((row) => [
      String(row._id),
      Math.max(0, Math.round(Number(row.collectionsPaise) || 0)),
    ])
  );

  const series = [];
  for (let offset = -6; offset <= 0; offset += 1) {
    const dateStr = shiftStoreDateString(selectedDate, offset);
    const { label, shortDate } = formatSeriesLabels(dateStr);
    const salesPaise = salesByDate.get(dateStr) || 0;
    const collectionsPaise = collectionsByDate.get(dateStr) || 0;

    series.push({
      date: dateStr,
      label,
      shortDate,
      salesPaise,
      sales: toRupees(salesPaise),
      collectionsPaise,
      collections: toRupees(collectionsPaise),
    });
  }

  return series;
}

/**
 * Merges active store salesmen with daily salesman Invoice aggregation results.
 */
function buildSalesmanPerformance(salesmanAgg = [], storeSalesmen = []) {
  const byId = new Map();

  for (const user of storeSalesmen) {
    const id = String(user._id);
    byId.set(id, {
      id,
      name: user.name || 'Salesman',
      bills: 0,
      salesPaise: 0,
      discountsPaise: 0,
    });
  }

  for (const row of salesmanAgg) {
    const id = row._id ? String(row._id) : `unknown:${row.name || 'staff'}`;
    const existing = byId.get(id);
    const bills = Number(row.bills) || 0;
    const salesPaise = Math.max(0, Math.round(Number(row.salesPaise) || 0));
    const discountsPaise = Math.max(0, Math.round(Number(row.discountsPaise) || 0));

    if (existing) {
      existing.bills += bills;
      existing.salesPaise += salesPaise;
      existing.discountsPaise += discountsPaise;
    } else {
      byId.set(id, {
        id,
        name: row.name || 'Salesman',
        bills,
        salesPaise,
        discountsPaise,
      });
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => {
      if (b.salesPaise !== a.salesPaise) return b.salesPaise - a.salesPaise;
      if (b.bills !== a.bills) return b.bills - a.bills;
      return (a.name || '').localeCompare(b.name || '');
    })
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      bills: entry.bills,
      salesPaise: entry.salesPaise,
      sales: toRupees(entry.salesPaise),
      discountsPaise: entry.discountsPaise,
      discounts: toRupees(entry.discountsPaise),
    }));
}

/**
 * Computes store-wide open receivables and overdue metrics in a single pass.
 */
async function getReceivablesSnapshot(storeObjectId, now, storeTimezone) {
  const openInvoices = await Invoice.find(
    scopeToStore(
      {
        status: 'posted',
        settlementStatus: { $in: OPEN_SETTLEMENT_STATUSES },
        'payment.balancePaise': { $gt: 0 },
      },
      storeObjectId
    )
  )
    .select('customer.customerId dueDate payment.balancePaise')
    .lean();

  let totalOutstandingPaise = 0;
  let openInvoicesCount = 0;
  let overdueAmountPaise = 0;
  const overdueCustomerIds = new Set();

  for (const inv of openInvoices) {
    const balancePaise = Math.max(0, Math.round(Number(inv.payment?.balancePaise) || 0));
    if (balancePaise <= 0) continue;

    totalOutstandingPaise += balancePaise;
    openInvoicesCount += 1;

    if (inv.dueDate) {
      const overdueDays = daysBetweenInStoreTz(inv.dueDate, now, storeTimezone);
      if (overdueDays > 0) {
        overdueAmountPaise += balancePaise;
        if (inv.customer?.customerId) {
          overdueCustomerIds.add(String(inv.customer.customerId));
        }
      }
    }
  }

  return {
    totalOutstandingPaise,
    openInvoicesCount,
    overdueAmountPaise,
    overdueCustomersCount: overdueCustomerIds.size,
  };
}

/**
 * Returns dashboard summary metrics scoped to the authenticated store.
 * Step 2 includes KPI cards (sales, collections, outstanding, overdue) alongside attention counts.
 */
export async function getDashboardSummary({ storeId, date }) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const now = new Date();

  const store = await Store.findById(storeObjectId).select('timezone').lean();
  const storeTimezone = store?.timezone || 'Asia/Kolkata';
  const todayDate = getStoreToday(storeTimezone).isoDateString;
  const selectedDate = date || todayDate;
  const isToday = selectedDate === todayDate;

  const { startUtc, endUtc } = getStoreDayRangeUtc(selectedDate, storeTimezone);
  const windowStartDate = shiftStoreDateString(selectedDate, -6);
  const { startUtc: windowStartUtc } = getStoreDayRangeUtc(windowStartDate, storeTimezone);

  const [
    salesAgg,
    collectionsAgg,
    dailySalesAgg,
    dailyCollectionsAgg,
    salesmanAgg,
    storeSalesmen,
    receivables,
    pendingDiscounts,
    pendingCreditOverrides,
  ] = await Promise.all([
    Invoice.aggregate([
      {
        $match: scopeToStore(
          {
            status: 'posted',
            postingDate: { $gte: startUtc, $lt: endUtc },
          },
          storeObjectId
        ),
      },
      {
        $group: {
          _id: null,
          salesPaise: { $sum: { $ifNull: ['$totals.totalPaise', 0] } },
          billsCount: { $sum: 1 },
        },
      },
    ]),
    Receipt.aggregate([
      {
        $match: scopeToStore(
          {
            status: 'confirmed',
            receiptDate: { $gte: startUtc, $lt: endUtc },
          },
          storeObjectId
        ),
      },
      {
        $group: {
          _id: '$mode',
          amountPaise: { $sum: { $ifNull: ['$amountPaise', 0] } },
          count: { $sum: 1 },
        },
      },
    ]),
    Invoice.aggregate([
      {
        $match: scopeToStore(
          {
            status: 'posted',
            postingDate: { $gte: windowStartUtc, $lt: endUtc },
          },
          storeObjectId
        ),
      },
      {
        $group: {
          _id: {
            $dateToString: {
              format: '%Y-%m-%d',
              date: '$postingDate',
              timezone: storeTimezone,
            },
          },
          salesPaise: { $sum: { $ifNull: ['$totals.totalPaise', 0] } },
        },
      },
    ]),
    Receipt.aggregate([
      {
        $match: scopeToStore(
          {
            status: 'confirmed',
            receiptDate: { $gte: windowStartUtc, $lt: endUtc },
          },
          storeObjectId
        ),
      },
      {
        $group: {
          _id: {
            $dateToString: {
              format: '%Y-%m-%d',
              date: '$receiptDate',
              timezone: storeTimezone,
            },
          },
          collectionsPaise: { $sum: { $ifNull: ['$amountPaise', 0] } },
        },
      },
    ]),
    Invoice.aggregate([
      {
        $match: scopeToStore(
          {
            status: 'posted',
            postingDate: { $gte: startUtc, $lt: endUtc },
            'createdBy.role': 'salesman',
          },
          storeObjectId
        ),
      },
      {
        $group: {
          _id: '$createdBy.id',
          name: { $first: '$createdBy.name' },
          bills: { $sum: 1 },
          salesPaise: { $sum: { $ifNull: ['$totals.totalPaise', 0] } },
          discountsPaise: { $sum: { $ifNull: ['$totals.discountPaise', 0] } },
        },
      },
    ]),
    User.find({
      storeIds: storeObjectId,
      role: 'salesman',
      isActive: true,
    })
      .select('name')
      .lean(),
    getReceivablesSnapshot(storeObjectId, now, storeTimezone),
    DiscountRequest.countDocuments(scopeToStore({ status: 'pending' }, storeObjectId)),
    CreditOverrideRequest.countDocuments(scopeToStore({ status: 'pending' }, storeObjectId)),
  ]);

  const salesPaise = Math.max(0, Math.round(Number(salesAgg[0]?.salesPaise) || 0));
  const billsCount = Number(salesAgg[0]?.billsCount) || 0;
  const collectionMix = buildCollectionMix(collectionsAgg);
  const collectionsPaise = collectionMix.totalPaise;
  const receiptsCount = collectionMix.receiptsCount;
  const salesCollectionsSeries = buildSevenDaySeries(
    selectedDate,
    dailySalesAgg,
    dailyCollectionsAgg
  );
  const salesmanPerformance = buildSalesmanPerformance(salesmanAgg, storeSalesmen);

  return {
    success: true,
    storeId: String(storeObjectId),
    date: selectedDate,
    todayDate,
    isToday,
    timezone: storeTimezone,
    kpis: {
      salesPaise,
      sales: toRupees(salesPaise),
      billsCount,
      collectionsPaise,
      collections: toRupees(collectionsPaise),
      receiptsCount,
      totalOutstandingPaise: receivables.totalOutstandingPaise,
      totalOutstanding: toRupees(receivables.totalOutstandingPaise),
      openInvoicesCount: receivables.openInvoicesCount,
      overdueAmountPaise: receivables.overdueAmountPaise,
      overdueAmount: toRupees(receivables.overdueAmountPaise),
      overdueCustomersCount: receivables.overdueCustomersCount,
    },
    collectionMix: {
      totalPaise: collectionMix.totalPaise,
      total: collectionMix.total,
      modes: collectionMix.modes,
    },
    salesCollectionsSeries,
    salesmanPerformance,
    attention: {
      pendingDiscounts,
      pendingCreditOverrides,
      overdueCustomersCount: receivables.overdueCustomersCount,
    },
  };
}

export default {
  getDashboardSummary,
};
