import mongoose from 'mongoose';
import Invoice from '../models/Invoice.js';
import Receipt from '../models/Receipt.js';
import BillDraft from '../models/BillDraft.js';
import Item from '../models/Item.js';
import Customer from '../models/Customer.js';
import Store from '../models/Store.js';
import { scopeToStore } from '../middleware/auth.js';
import { toRupees } from '../utils/money.js';
import stockService from './stockService.js';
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

function buildUserIdFilter(user) {
  const rawId = user?._id || user?.id;
  if (!rawId) return null;
  const idStr = String(rawId);
  if (mongoose.Types.ObjectId.isValid(idStr)) {
    return { $in: [new mongoose.Types.ObjectId(idStr), idStr] };
  }
  return idStr;
}

function buildPaymentMix(receiptAgg = []) {
  const byMode = new Map();
  let totalPaise = 0;
  let receiptsCount = 0;

  for (const row of receiptAgg) {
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
      totalPaise > 0 ? Number(((entry.amountPaise / totalPaise) * 100).toFixed(1)) : 0;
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

function buildSevenDayTrend(todayDate, dailySalesAgg = [], dailyCollectionsAgg = []) {
  const salesMap = new Map(
    dailySalesAgg.map((row) => [
      String(row._id),
      {
        salesPaise: Math.max(0, Math.round(Number(row.salesPaise) || 0)),
        billsCount: Number(row.billsCount) || 0,
      },
    ])
  );
  const collectionsMap = new Map(
    dailyCollectionsAgg.map((row) => [
      String(row._id),
      {
        collectionsPaise: Math.max(0, Math.round(Number(row.collectionsPaise) || 0)),
        receiptsCount: Number(row.receiptsCount) || 0,
      },
    ])
  );

  const series = [];
  for (let offset = -6; offset <= 0; offset += 1) {
    const dateStr = shiftStoreDateString(todayDate, offset);
    const { label, shortDate } = formatSeriesLabels(dateStr);
    const s = salesMap.get(dateStr) || { salesPaise: 0, billsCount: 0 };
    const c = collectionsMap.get(dateStr) || { collectionsPaise: 0, receiptsCount: 0 };

    series.push({
      date: dateStr,
      label,
      shortDate,
      salesPaise: s.salesPaise,
      sales: toRupees(s.salesPaise),
      billsCount: s.billsCount,
      collectionsPaise: c.collectionsPaise,
      collections: toRupees(c.collectionsPaise),
      receiptsCount: c.receiptsCount,
    });
  }
  return series;
}

function computeDeltaPercent(todayVal, yesterdayVal) {
  if (yesterdayVal <= 0) return null;
  return Number((((todayVal - yesterdayVal) / yesterdayVal) * 100).toFixed(1));
}

async function getLowStockWatchlist(storeObjectId, storeAlertThreshold) {
  const items = await Item.find(scopeToStore({ status: 'active' }, storeObjectId))
    .select('name productCode sellingUnit reorderPoint')
    .sort({ name: 1 })
    .lean();

  if (items.length === 0) {
    return { items: [], lowStockCount: 0, outOfStockCount: 0 };
  }

  const itemIds = items.map((i) => i._id);
  const stockMap = await stockService.getStockBalances(storeObjectId, itemIds);

  const lowItems = [];
  let lowStockCount = 0;
  let outOfStockCount = 0;

  for (const item of items) {
    const idStr = String(item._id);
    const currentStock = Number(stockMap[idStr] ?? 0);
    const threshold =
      Number(item.reorderPoint) > 0 ? Number(item.reorderPoint) : storeAlertThreshold;

    if (currentStock <= 0) {
      outOfStockCount += 1;
      lowItems.push({
        id: idStr,
        name: item.name,
        productCode: item.productCode,
        sellingUnit: item.sellingUnit || 'PCS',
        currentStock,
        threshold,
        severity: 'out',
      });
    } else if (currentStock <= threshold) {
      lowStockCount += 1;
      lowItems.push({
        id: idStr,
        name: item.name,
        productCode: item.productCode,
        sellingUnit: item.sellingUnit || 'PCS',
        currentStock,
        threshold,
        severity: 'low',
      });
    }
  }

  lowItems.sort((a, b) => a.currentStock - b.currentStock || a.name.localeCompare(b.name));

  return {
    items: lowItems.slice(0, 6),
    lowStockCount,
    outOfStockCount,
  };
}

async function getCollectionsSnapshot(storeObjectId, now, storeTimezone) {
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
    .select('customer payment.balancePaise dueDate')
    .lean();

  let totalOutstandingPaise = 0;
  let openInvoicesCount = 0;
  let overdueAmountPaise = 0;
  const customerMap = new Map();

  for (const inv of openInvoices) {
    const balancePaise = Math.max(0, Math.round(Number(inv.payment?.balancePaise) || 0));
    if (balancePaise <= 0) continue;

    totalOutstandingPaise += balancePaise;
    openInvoicesCount += 1;

    const overdueDays = inv.dueDate ? daysBetweenInStoreTz(inv.dueDate, now, storeTimezone) : 0;
    const isOverdue = overdueDays > 0;
    if (isOverdue) {
      overdueAmountPaise += balancePaise;
    }

    const custId = inv.customer?.customerId ? String(inv.customer.customerId) : null;
    if (!custId) continue;

    let entry = customerMap.get(custId);
    if (!entry) {
      entry = {
        customerId: custId,
        name: inv.customer?.name || 'Customer',
        mobile: inv.customer?.mobile || '',
        customerCode: inv.customer?.customerCode || '',
        totalOutstandingPaise: 0,
        totalOverduePaise: 0,
        oldestOverdueDays: 0,
        invoiceCount: 0,
      };
      customerMap.set(custId, entry);
    }

    entry.totalOutstandingPaise += balancePaise;
    entry.invoiceCount += 1;
    if (isOverdue) {
      entry.totalOverduePaise += balancePaise;
      if (overdueDays > entry.oldestOverdueDays) {
        entry.oldestOverdueDays = overdueDays;
      }
    }
  }

  const overdueList = Array.from(customerMap.values())
    .filter((c) => c.totalOverduePaise > 0)
    .sort(
      (a, b) =>
        b.totalOverduePaise - a.totalOverduePaise || b.oldestOverdueDays - a.oldestOverdueDays
    )
    .slice(0, 6)
    .map((c) => ({
      ...c,
      totalOutstanding: toRupees(c.totalOutstandingPaise),
      totalOverdue: toRupees(c.totalOverduePaise),
    }));

  const overdueCustomersCount = Array.from(customerMap.values()).filter(
    (c) => c.totalOverduePaise > 0
  ).length;

  return {
    totalOutstandingPaise,
    openInvoicesCount,
    overdueAmountPaise,
    overdueCustomersCount,
    topOverdueCustomers: overdueList,
  };
}

function buildApprovalPriority(draft) {
  const statuses = [draft.discountStatus, draft.creditOverrideStatus];
  if (statuses.includes('approved')) return 0;
  if (statuses.includes('rejected')) return 1;
  if (statuses.includes('pending')) return 2;
  return 3;
}

/**
 * Returns role-scoped Overview summary data for the authenticated user & active store.
 * - salesman: personal sales, bill splits, open drafts, approval alerts, recent bills, 7-day trend, low stock.
 * - collections: personal & store collections, overdue priority accounts, recent receipts, 7-day trend.
 * - admin: store-wide overview using the salesman layout shape.
 */
export async function getOverviewSummary({ storeId, user }) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const role = user?.role || 'salesman';
  const isAdmin = role === 'admin';
  const isCollections = role === 'collections';
  const permissions = Array.isArray(user?.permissions) ? user.permissions : [];
  const hasPerm = (p) => isAdmin || permissions.includes(p);

  const now = new Date();
  const store = await Store.findById(storeObjectId).select('name timezone lowStockAlert').lean();
  const storeTimezone = store?.timezone || 'Asia/Kolkata';
  const storeAlertThreshold = Number.isFinite(Number(store?.lowStockAlert))
    ? Number(store.lowStockAlert)
    : 5;

  const todayDate = getStoreToday(storeTimezone).isoDateString;
  const yesterdayDate = shiftStoreDateString(todayDate, -1);
  const windowStartDate = shiftStoreDateString(todayDate, -6);

  const { startUtc: todayStartUtc, endUtc: todayEndUtc } = getStoreDayRangeUtc(
    todayDate,
    storeTimezone
  );
  const { startUtc: yesterdayStartUtc, endUtc: yesterdayEndUtc } = getStoreDayRangeUtc(
    yesterdayDate,
    storeTimezone
  );
  const { startUtc: windowStartUtc } = getStoreDayRangeUtc(windowStartDate, storeTimezone);

  const userIdFilter = buildUserIdFilter(user);

  if (isCollections) {
    const myReceiptFilter = userIdFilter ? { 'collectedBy.id': userIdFilter } : {};

    const [
      myTodayReceiptsAgg,
      storeTodayReceiptsAgg,
      dailyReceiptsAgg,
      recentReceiptsDocs,
      collectionsSnap,
    ] = await Promise.all([
      Receipt.aggregate([
        {
          $match: scopeToStore(
            {
              ...myReceiptFilter,
              status: 'confirmed',
              receiptDate: { $gte: todayStartUtc, $lt: todayEndUtc },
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
      Receipt.aggregate([
        {
          $match: scopeToStore(
            {
              status: 'confirmed',
              receiptDate: { $gte: todayStartUtc, $lt: todayEndUtc },
            },
            storeObjectId
          ),
        },
        {
          $group: {
            _id: null,
            amountPaise: { $sum: { $ifNull: ['$amountPaise', 0] } },
            count: { $sum: 1 },
          },
        },
      ]),
      Receipt.aggregate([
        {
          $match: scopeToStore(
            {
              ...myReceiptFilter,
              status: 'confirmed',
              receiptDate: { $gte: windowStartUtc, $lt: todayEndUtc },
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
            receiptsCount: { $sum: 1 },
          },
        },
      ]),
      Receipt.find(scopeToStore({ ...myReceiptFilter, status: 'confirmed' }, storeObjectId))
        .select('receiptNumber receiptDate amountPaise mode invoiceNumber customerId')
        .populate('customerId', 'name mobile')
        .sort({ receiptDate: -1, createdAt: -1 })
        .limit(5)
        .lean(),
      getCollectionsSnapshot(storeObjectId, now, storeTimezone),
    ]);

    const paymentMix = buildPaymentMix(myTodayReceiptsAgg);
    const storeTodayCollectionsPaise = Math.max(
      0,
      Math.round(Number(storeTodayReceiptsAgg[0]?.amountPaise) || 0)
    );
    const storeTodayReceiptsCount = Number(storeTodayReceiptsAgg[0]?.count) || 0;
    const sevenDaySeries = buildSevenDayTrend(todayDate, [], dailyReceiptsAgg);

    const recentReceipts = recentReceiptsDocs.map((r) => ({
      id: String(r._id),
      receiptNumber: r.receiptNumber,
      receiptDate: r.receiptDate,
      amountPaise: r.amountPaise,
      amount: toRupees(r.amountPaise),
      mode: r.mode,
      invoiceNumber: r.invoiceNumber || '',
      customerName: r.customerId?.name || 'Customer',
      customerMobile: r.customerId?.mobile || '',
    }));

    return {
      success: true,
      role,
      storeId: String(storeObjectId),
      storeName: store?.name || 'Store',
      todayDate,
      timezone: storeTimezone,
      kpis: {
        myTodayCollectionsPaise: paymentMix.totalPaise,
        myTodayCollections: paymentMix.total,
        myTodayReceiptsCount: paymentMix.receiptsCount,
        storeTodayCollectionsPaise,
        storeTodayCollections: toRupees(storeTodayCollectionsPaise),
        storeTodayReceiptsCount,
        totalOutstandingPaise: collectionsSnap.totalOutstandingPaise,
        totalOutstanding: toRupees(collectionsSnap.totalOutstandingPaise),
        openInvoicesCount: collectionsSnap.openInvoicesCount,
        overdueAmountPaise: collectionsSnap.overdueAmountPaise,
        overdueAmount: toRupees(collectionsSnap.overdueAmountPaise),
        overdueCustomersCount: collectionsSnap.overdueCustomersCount,
      },
      paymentMix,
      sevenDaySeries,
      overdueCustomers: collectionsSnap.topOverdueCustomers,
      recentReceipts,
    };
  }

  // Salesman (personal scope) or Admin previewing /overview (store scope)
  const invoiceOwnerMatch = !isAdmin && userIdFilter ? { 'createdBy.id': userIdFilter } : {};
  const receiptOwnerMatch = !isAdmin && userIdFilter ? { 'collectedBy.id': userIdFilter } : {};
  const draftOwnerMatch = !isAdmin && user?._id ? { ownerId: user._id } : {};

  const shouldLoadLowStock = hasPerm('inventory') || hasPerm('billing');

  const [
    todaySalesByTypeAgg,
    yesterdaySalesAgg,
    todayReceiptsAgg,
    dailySalesAgg,
    dailyCollectionsAgg,
    openDraftDocs,
    recentInvoiceDocs,
    lowStockWatchlist,
    overdueCountAgg,
  ] = await Promise.all([
    Invoice.aggregate([
      {
        $match: scopeToStore(
          {
            ...invoiceOwnerMatch,
            status: 'posted',
            postingDate: { $gte: todayStartUtc, $lt: todayEndUtc },
          },
          storeObjectId
        ),
      },
      {
        $group: {
          _id: '$billType',
          salesPaise: { $sum: { $ifNull: ['$totals.totalPaise', 0] } },
          billsCount: { $sum: 1 },
        },
      },
    ]),
    Invoice.aggregate([
      {
        $match: scopeToStore(
          {
            ...invoiceOwnerMatch,
            status: 'posted',
            postingDate: { $gte: yesterdayStartUtc, $lt: yesterdayEndUtc },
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
            ...receiptOwnerMatch,
            status: 'confirmed',
            receiptDate: { $gte: todayStartUtc, $lt: todayEndUtc },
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
            ...invoiceOwnerMatch,
            status: 'posted',
            postingDate: { $gte: windowStartUtc, $lt: todayEndUtc },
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
          billsCount: { $sum: 1 },
        },
      },
    ]),
    Receipt.aggregate([
      {
        $match: scopeToStore(
          {
            ...receiptOwnerMatch,
            status: 'confirmed',
            receiptDate: { $gte: windowStartUtc, $lt: todayEndUtc },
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
          receiptsCount: { $sum: 1 },
        },
      },
    ]),
    BillDraft.find(
      scopeToStore(
        {
          ...draftOwnerMatch,
          status: 'open',
        },
        storeObjectId
      )
    )
      .select(
        'draftNumber billType customerId walkIn lines totalPaise discountStatus discountReason creditOverrideStatus creditOverrideReason updatedAt'
      )
      .populate('customerId', 'name mobile')
      .sort({ updatedAt: -1 })
      .limit(20)
      .lean(),
    Invoice.find(
      scopeToStore(
        {
          ...invoiceOwnerMatch,
          status: 'posted',
        },
        storeObjectId
      )
    )
      .select(
        'invoiceNumber postingDate billType settlementStatus customer walkIn totals.totalPaise totals.itemCount payment.mode payment.paidPaise payment.balancePaise'
      )
      .sort({ postingDate: -1, createdAt: -1 })
      .limit(5)
      .lean(),
    shouldLoadLowStock
      ? getLowStockWatchlist(storeObjectId, storeAlertThreshold)
      : Promise.resolve({ items: [], lowStockCount: 0, outOfStockCount: 0 }),
    Customer.countDocuments(
      scopeToStore({ isActive: true, creditEnabled: true }, storeObjectId)
    ),
  ]);

  let todaySalesPaise = 0;
  let todayBillsCount = 0;
  let cashSalesPaise = 0;
  let cashBillsCount = 0;
  let creditSalesPaise = 0;
  let creditBillsCount = 0;

  for (const row of todaySalesByTypeAgg) {
    const amount = Math.max(0, Math.round(Number(row.salesPaise) || 0));
    const count = Number(row.billsCount) || 0;
    todaySalesPaise += amount;
    todayBillsCount += count;
    if (row._id === 'credit') {
      creditSalesPaise += amount;
      creditBillsCount += count;
    } else {
      cashSalesPaise += amount;
      cashBillsCount += count;
    }
  }

  const yesterdaySalesPaise = Math.max(
    0,
    Math.round(Number(yesterdaySalesAgg[0]?.salesPaise) || 0)
  );
  const avgTicketPaise =
    todayBillsCount > 0 ? Math.round(todaySalesPaise / todayBillsCount) : 0;

  const paymentMix = buildPaymentMix(todayReceiptsAgg);
  const sevenDaySeries = buildSevenDayTrend(todayDate, dailySalesAgg, dailyCollectionsAgg);

  let pendingApprovalsCount = 0;
  let readyApprovalsCount = 0;
  const approvalAlerts = [];

  const openDrafts = openDraftDocs.map((d) => {
    const lineCount = Array.isArray(d.lines) ? d.lines.length : 0;
    const unclearCount = Array.isArray(d.lines)
      ? d.lines.filter((l) => l.status === 'unclear').length
      : 0;
    const customerName = d.customerId?.name || d.walkIn?.name || 'Walk-in Customer';
    const customerMobile = d.customerId?.mobile || d.walkIn?.mobile || '';

    const hasPending =
      d.discountStatus === 'pending' || d.creditOverrideStatus === 'pending';
    const hasApproved =
      d.discountStatus === 'approved' || d.creditOverrideStatus === 'approved';
    const hasRejected =
      d.discountStatus === 'rejected' || d.creditOverrideStatus === 'rejected';

    if (hasPending) pendingApprovalsCount += 1;
    if (hasApproved) readyApprovalsCount += 1;

    const item = {
      id: String(d._id),
      draftNumber: d.draftNumber,
      billType: d.billType,
      customerName,
      customerMobile,
      lineCount,
      unclearCount,
      totalPaise: Math.max(0, Math.round(Number(d.totalPaise) || 0)),
      total: toRupees(d.totalPaise),
      discountStatus: d.discountStatus || 'none',
      creditOverrideStatus: d.creditOverrideStatus || 'none',
      updatedAt: d.updatedAt,
    };

    if (hasPending || hasApproved || hasRejected) {
      approvalAlerts.push({
        ...item,
        priority: buildApprovalPriority(d),
      });
    }

    return item;
  });

  approvalAlerts.sort((a, b) => a.priority - b.priority);

  const recentInvoices = recentInvoiceDocs.map((inv) => ({
    id: String(inv._id),
    invoiceNumber: inv.invoiceNumber,
    postingDate: inv.postingDate,
    billType: inv.billType,
    settlementStatus: inv.settlementStatus,
    customerName: inv.customer?.name || inv.walkIn?.name || 'Walk-in Customer',
    customerMobile: inv.customer?.mobile || inv.walkIn?.mobile || '',
    totalPaise: Math.max(0, Math.round(Number(inv.totals?.totalPaise) || 0)),
    total: toRupees(inv.totals?.totalPaise),
    itemCount: inv.totals?.itemCount || 0,
    paymentMode: inv.payment?.mode || 'CASH',
    paidPaise: Math.max(0, Math.round(Number(inv.payment?.paidPaise) || 0)),
    balancePaise: Math.max(0, Math.round(Number(inv.payment?.balancePaise) || 0)),
  }));

  return {
    success: true,
    role,
    storeId: String(storeObjectId),
    storeName: store?.name || 'Store',
    todayDate,
    timezone: storeTimezone,
    kpis: {
      todaySalesPaise,
      todaySales: toRupees(todaySalesPaise),
      yesterdaySalesPaise,
      salesDeltaPercent: computeDeltaPercent(todaySalesPaise, yesterdaySalesPaise),
      todayBillsCount,
      avgTicketPaise,
      avgTicket: toRupees(avgTicketPaise),
      cashBillsCount,
      creditBillsCount,
      cashSalesPaise,
      creditSalesPaise,
      todayCollectionsPaise: paymentMix.totalPaise,
      todayCollections: paymentMix.total,
      todayReceiptsCount: paymentMix.receiptsCount,
      openDraftsCount: openDrafts.length,
      pendingApprovalsCount,
      readyApprovalsCount,
      creditCustomersCount: overdueCountAgg,
    },
    openDrafts: openDrafts.slice(0, 5),
    approvalAlerts: approvalAlerts.slice(0, 5),
    recentInvoices,
    paymentMix,
    sevenDaySeries,
    lowStock: lowStockWatchlist,
  };
}

export default {
  getOverviewSummary,
};
