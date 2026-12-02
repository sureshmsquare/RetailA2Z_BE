import mongoose from 'mongoose';
import Invoice from '../models/Invoice.js';
import Item from '../models/Item.js';
import Store from '../models/Store.js';
import '../models/Category.js';
import { scopeToStore } from '../middleware/auth.js';
import { AppError } from '../utils/AppError.js';
import { toRupees } from '../utils/money.js';
import {
  getStoreToday,
  addDaysInStoreTz,
  formatStoreDate,
  daysBetweenInStoreTz,
} from '../utils/storeDate.js';
import {
  allocateLineNetPaise,
  buildTaxExportCsv,
  normalizeExportType,
  resolveMonthWindow,
} from '../utils/taxExportCsv.js';

const PRESET_DAYS = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
};

const MAX_REPORT_DAYS = 366;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates YYYY-MM-DD syntax and ensures calendar validity (e.g. rejects 2026-02-30).
 */
function assertValidIsoDate(value, label) {
  if (!ISO_DATE_RE.test(String(value || ''))) {
    throw new AppError(`${label} must be in YYYY-MM-DD format.`, 400);
  }
  const [y, m, d] = value.split('-').map(Number);
  const utcCheck = new Date(Date.UTC(y, m - 1, d));
  if (
    utcCheck.getUTCFullYear() !== y ||
    utcCheck.getUTCMonth() + 1 !== m ||
    utcCheck.getUTCDate() !== d
  ) {
    throw new AppError(`${label} is not a valid calendar date.`, 400);
  }
}

/**
 * Resolves inclusive start/end ISO date strings, UTC query windows, and previous
 * equal-length comparison window in the store's configured timezone.
 */
function resolveDateWindow({ startDate, endDate, range, timezone }) {
  const tz = timezone || 'Asia/Kolkata';
  const todayIso = getStoreToday(tz).isoDateString;

  let startIso;
  let endIso;
  let preset = '30d';

  if (startDate || endDate) {
    if (startDate) assertValidIsoDate(startDate, 'startDate');
    if (endDate) assertValidIsoDate(endDate, 'endDate');

    if (startDate && endDate) {
      startIso = startDate;
      endIso = endDate;
      preset = 'custom';
    } else if (startDate) {
      startIso = startDate;
      endIso = todayIso;
      preset = 'custom';
    } else {
      const rangeKey = PRESET_DAYS[range] ? range : '30d';
      endIso = endDate;
      startIso = formatStoreDate(addDaysInStoreTz(endIso, -(PRESET_DAYS[rangeKey] - 1), tz), tz);
      preset = rangeKey;
    }
  } else {
    const rangeKey = range || '30d';
    if (!PRESET_DAYS[rangeKey]) {
      throw new AppError('range must be one of 7d, 30d, or 90d.', 400);
    }
    preset = rangeKey;
    endIso = todayIso;
    startIso = formatStoreDate(addDaysInStoreTz(endIso, -(PRESET_DAYS[rangeKey] - 1), tz), tz);
  }

  const diffDays = daysBetweenInStoreTz(startIso, endIso, tz);
  if (diffDays < 0) {
    throw new AppError('startDate must be on or before endDate.', 400);
  }

  const periodDays = diffDays + 1;
  if (periodDays > MAX_REPORT_DAYS) {
    throw new AppError(`Date range cannot exceed ${MAX_REPORT_DAYS} days.`, 400);
  }

  const currStartUtc = addDaysInStoreTz(startIso, 0, tz);
  const currEndExclusiveUtc = addDaysInStoreTz(endIso, 1, tz);
  const prevStartUtc = addDaysInStoreTz(startIso, -periodDays, tz);
  const prevStartIso = formatStoreDate(prevStartUtc, tz);
  const prevEndIso = formatStoreDate(addDaysInStoreTz(startIso, -1, tz), tz);

  // Build ordered list of every date key in the active window for zero-filled charts
  const dateKeys = [];
  for (let offset = 0; offset < periodDays; offset += 1) {
    dateKeys.push(formatStoreDate(addDaysInStoreTz(startIso, offset, tz), tz));
  }

  return {
    tz,
    preset,
    startIso,
    endIso,
    prevStartIso,
    prevEndIso,
    periodDays,
    currStartUtc,
    currEndExclusiveUtc,
    prevStartUtc,
    dateKeys,
  };
}

/**
 * Extracts integer unit cost in paise from an Item document.
 */
function resolveItemCostPaise(item) {
  if (!item) return 0;
  if (
    item.purchasePricePaise != null &&
    Number.isFinite(Number(item.purchasePricePaise)) &&
    Number(item.purchasePricePaise) > 0
  ) {
    return Math.round(Number(item.purchasePricePaise));
  }
  if (
    item.purchasePrice != null &&
    Number.isFinite(Number(item.purchasePrice)) &&
    Number(item.purchasePrice) > 0
  ) {
    return Math.round(Number(item.purchasePrice) * 100);
  }
  return 0;
}

/**
 * Resolves historical line unit cost in integer paise.
 * Prefers a positive costPricePaise snapshot captured on the invoice line at posting time;
 * falls back to Item.purchasePricePaise / Item.purchasePrice when missing, null, or 0.
 */
function resolveLineCostPaise(line, item) {
  if (
    line?.costPricePaise !== undefined &&
    line?.costPricePaise !== null &&
    Number.isFinite(Number(line.costPricePaise)) &&
    Number(line.costPricePaise) > 0
  ) {
    return Math.round(Number(line.costPricePaise));
  }
  return resolveItemCostPaise(item);
}

/**
 * Aggregates posted invoices into integer-paise KPIs, daily buckets,
 * category splits, and product stats.
 */
function aggregateInvoices(invoices, itemById, tz, dateKeys = []) {
  let totalRevenuePaise = 0;
  let totalCogsPaise = 0;
  const dailyPaiseMap = new Map(dateKeys.map((date) => [date, 0]));
  const categoryPaiseMap = new Map();
  const productMap = new Map();

  for (const inv of invoices) {
    const lines = Array.isArray(inv.lines) ? inv.lines : [];
    const rawDiscountPaise = Number(inv.totals?.discountPaise ?? 0);
    const { subtotalPaise, effectiveDiscount, lineNetList } = allocateLineNetPaise(
      lines,
      rawDiscountPaise
    );

    const invNetSalesPaise = subtotalPaise - effectiveDiscount;
    const invRoundOffPaise = Math.round(Number(inv.totals?.roundOffPaise ?? 0));
    const invTotalPaise =
      inv.totals?.totalPaise != null && Number.isFinite(Number(inv.totals.totalPaise))
        ? Math.round(Number(inv.totals.totalPaise))
        : invNetSalesPaise + invRoundOffPaise;

    totalRevenuePaise += invTotalPaise;

    if (dateKeys.length > 0 && inv.postingDate) {
      const dateKey = formatStoreDate(inv.postingDate, tz);
      if (dailyPaiseMap.has(dateKey)) {
        dailyPaiseMap.set(dateKey, dailyPaiseMap.get(dateKey) + invTotalPaise);
      }
    }

    if (lines.length === 0) {
      categoryPaiseMap.set(
        'Uncategorized',
        (categoryPaiseMap.get('Uncategorized') ?? 0) + invTotalPaise
      );
      continue;
    }

    // Track first/largest category on this invoice so any roundOffPaise reconciles
    // total category revenue to match the exact sum of posted invoices.
    let primaryCategoryName = null;
    let primaryCategoryLineNet = -1;

    lines.forEach((line, idx) => {
      const lineNetPaise = lineNetList[idx] ?? 0;
      const itemIdStr = line.itemId ? String(line.itemId) : '';
      const item = itemIdStr ? itemById.get(itemIdStr) : null;
      const unitCostPaise = resolveLineCostPaise(line, item);

      const qtyUnits = Number(line.quantityBase ?? line.quantity ?? 0);
      const milliQty = Math.round((Number.isFinite(qtyUnits) ? qtyUnits : 0) * 1000);
      const lineCogsPaise = Math.round((milliQty * unitCostPaise) / 1000);

      totalCogsPaise += lineCogsPaise;

      const categoryName = item?.categoryId?.name || 'Uncategorized';
      categoryPaiseMap.set(
        categoryName,
        (categoryPaiseMap.get(categoryName) ?? 0) + lineNetPaise
      );
      if (lineNetPaise > primaryCategoryLineNet) {
        primaryCategoryLineNet = lineNetPaise;
        primaryCategoryName = categoryName;
      }

      const productKey = itemIdStr || line.productCode || line.itemName || 'unknown';
      const existing = productMap.get(productKey) || {
        itemId: itemIdStr || null,
        productCode: item?.productCode || line.productCode || '',
        productName: item?.name || line.itemName || line.productCode || 'Unknown Item',
        qtyMilli: 0,
        netSalesPaise: 0,
        cogsPaise: 0,
      };
      existing.qtyMilli += milliQty;
      existing.netSalesPaise += lineNetPaise;
      existing.cogsPaise += lineCogsPaise;
      productMap.set(productKey, existing);
    });

    const invRoundOffDelta = invTotalPaise - invNetSalesPaise;
    if (invRoundOffDelta !== 0 && primaryCategoryName) {
      categoryPaiseMap.set(
        primaryCategoryName,
        (categoryPaiseMap.get(primaryCategoryName) ?? 0) + invRoundOffDelta
      );
    }
  }

  const totalBills = invoices.length;
  const grossProfitPaise = totalRevenuePaise - totalCogsPaise;
  const averageBillPaise = totalBills > 0 ? Math.round(totalRevenuePaise / totalBills) : 0;

  return {
    totalRevenuePaise,
    grossProfitPaise,
    totalCogsPaise,
    totalBills,
    averageBillPaise,
    dailyPaiseMap,
    categoryPaiseMap,
    productMap,
  };
}

/**
 * Computes percentage change relative to previous period with clean zero/negative handling.
 */
function calcPctChange(currentVal, previousVal) {
  if (previousVal === 0) {
    if (currentVal > 0) return 100;
    if (currentVal < 0) return -100;
    return 0;
  }
  return Number((((currentVal - previousVal) / Math.abs(previousVal)) * 100).toFixed(1));
}

const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/**
 * Extracts local weekday (0=Sun..6=Sat) and hour (0..23) in store timezone.
 */
function getStoreWeekdayAndHour(dateValue, tz = 'Asia/Kolkata') {
  const d = new Date(dateValue);
  if (isNaN(d.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);
    const wkStr = parts.find((p) => p.type === 'weekday')?.value;
    const hrStr = parts.find((p) => p.type === 'hour')?.value;
    const dayOfWeek = WEEKDAY_INDEX[wkStr];
    let hour = Number(hrStr);
    if (hour === 24) hour = 0;
    if (dayOfWeek === undefined || !Number.isInteger(hour) || hour < 0 || hour > 23) {
      return null;
    }
    return { dayOfWeek, hour };
  } catch {
    return { dayOfWeek: d.getUTCDay(), hour: d.getUTCHours() };
  }
}

/**
 * Builds the 7x24 heatmap grid array [{ dayOfWeek, hour, billCount }] in store timezone.
 */
function buildHeatmapData(invoices, tz) {
  const counts = Array.from({ length: 7 }, () => new Array(24).fill(0));
  for (const inv of invoices) {
    if (!inv?.postingDate) continue;
    const slot = getStoreWeekdayAndHour(inv.postingDate, tz);
    if (slot) {
      counts[slot.dayOfWeek][slot.hour] += 1;
    }
  }
  const result = [];
  for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek += 1) {
    for (let hour = 0; hour < 24; hour += 1) {
      result.push({ dayOfWeek, hour, billCount: counts[dayOfWeek][hour] });
    }
  }
  return result;
}

/**
 * Filters invoices matching [startMs, endExclusiveMs) by postingDate.
 */
function filterInvoicesInWindow(invoices, startMs, endExclusiveMs) {
  return invoices.filter((inv) => {
    const ms = new Date(inv.postingDate).getTime();
    return ms >= startMs && ms < endExclusiveMs;
  });
}

/**
 * Builds normalized comparison metrics { currentValue, previousValue, pctChange }
 * for Revenue, Gross Profit, and Bills.
 */
function formatComparisonMetrics(currAgg, prevAgg, meta = {}) {
  return {
    ...meta,
    revenue: {
      currentValue: toRupees(currAgg.totalRevenuePaise),
      previousValue: toRupees(prevAgg.totalRevenuePaise),
      pctChange: calcPctChange(currAgg.totalRevenuePaise, prevAgg.totalRevenuePaise),
    },
    grossProfit: {
      currentValue: toRupees(currAgg.grossProfitPaise),
      previousValue: toRupees(prevAgg.grossProfitPaise),
      pctChange: calcPctChange(currAgg.grossProfitPaise, prevAgg.grossProfitPaise),
    },
    bills: {
      currentValue: currAgg.totalBills,
      previousValue: prevAgg.totalBills,
      pctChange: calcPctChange(currAgg.totalBills, prevAgg.totalBills),
    },
  };
}

/**
 * Reports Service factory to allow clean dependency injection in tests.
 */
export function createReportsService({
  InvoiceModel = Invoice,
  ItemModel = Item,
  StoreModel = Store,
} = {}) {
  async function resolveStoreContext(storeObjectId, store) {
    let storeDoc = store;
    if (!storeDoc || !storeDoc.timezone) {
      storeDoc = await StoreModel.findById(storeObjectId)
        .select('timezone gstin address')
        .lean();
    }
    return {
      storeDoc: storeDoc || {},
      timezone: storeDoc?.timezone || 'Asia/Kolkata',
    };
  }

  async function loadItemsMap(invoices, storeObjectId, selectFields, populateCategory = false) {
    const itemIdSet = new Set();
    for (const inv of invoices) {
      for (const line of inv.lines || []) {
        if (line.itemId && mongoose.Types.ObjectId.isValid(String(line.itemId))) {
          itemIdSet.add(String(line.itemId));
        }
      }
    }

    const itemById = new Map();
    if (itemIdSet.size === 0) return itemById;

    const itemIds = [...itemIdSet].map((id) => new mongoose.Types.ObjectId(id));
    let query = ItemModel.find(scopeToStore({ _id: { $in: itemIds } }, storeObjectId));
    if (populateCategory) {
      query = query.populate('categoryId', 'name');
    }
    const items = await query.select(selectFields).lean();

    for (const item of items) {
      itemById.set(String(item._id), item);
    }
    return itemById;
  }

  return {
    /**
     * Aggregates revenue KPIs, daily trend, category split, and top products
     * for the active store across the chosen date range.
     */
    async getSummary({ storeId, store = null, startDate, endDate, range = '30d', limit = 10 }) {
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const { timezone } = await resolveStoreContext(storeObjectId, store);

      const window = resolveDateWindow({ startDate, endDate, range, timezone });

      // Granular Compare periods anchored to endIso (day: 1d vs 1d, week: 7d vs 7d, month: 30d vs 30d)
      const granularSpecs = [
        { key: 'day', days: 1, label: 'Yesterday' },
        { key: 'week', days: 7, label: 'Previous 7 days' },
        { key: 'month', days: 30, label: 'Previous 30 days' },
      ];
      const granularWindows = granularSpecs.map(({ key, days, label }) => {
        const gCurrStartUtc = addDaysInStoreTz(window.endIso, -(days - 1), window.tz);
        const gPrevStartUtc = addDaysInStoreTz(window.endIso, -(2 * days - 1), window.tz);
        return {
          key,
          label,
          currStartMs: gCurrStartUtc.getTime(),
          currEndMs: window.currEndExclusiveUtc.getTime(),
          prevStartMs: gPrevStartUtc.getTime(),
          prevStartUtc: gPrevStartUtc,
          currStartIso: formatStoreDate(gCurrStartUtc, window.tz),
          currEndIso: window.endIso,
          prevStartIso: formatStoreDate(gPrevStartUtc, window.tz),
          prevEndIso: formatStoreDate(addDaysInStoreTz(window.endIso, -days, window.tz), window.tz),
        };
      });

      const earliestQueryUtc = granularWindows.reduce(
        (minDate, gw) => (gw.prevStartUtc < minDate ? gw.prevStartUtc : minDate),
        window.prevStartUtc
      );

      const invoiceQuery = scopeToStore(
        {
          status: 'posted',
          postingDate: {
            $gte: earliestQueryUtc,
            $lt: window.currEndExclusiveUtc,
          },
        },
        storeObjectId
      );

      const allInvoices = await InvoiceModel.find(invoiceQuery)
        .select('postingDate totals lines status')
        .lean();

      const currStartMs = window.currStartUtc.getTime();
      const currEndMs = window.currEndExclusiveUtc.getTime();
      const prevStartMs = window.prevStartUtc.getTime();

      const currInvoices = filterInvoicesInWindow(allInvoices, currStartMs, currEndMs);
      const prevInvoices = filterInvoicesInWindow(allInvoices, prevStartMs, currStartMs);

      const itemById = await loadItemsMap(
        allInvoices,
        storeObjectId,
        'name productCode categoryId purchasePrice purchasePricePaise',
        true
      );

      const curr = aggregateInvoices(currInvoices, itemById, window.tz, window.dateKeys);
      const prev = aggregateInvoices(prevInvoices, itemById, window.tz);

      const heatmapData = buildHeatmapData(currInvoices, window.tz);

      const comparisonPeriods = {};
      for (const gw of granularWindows) {
        const gCurrInvs = filterInvoicesInWindow(allInvoices, gw.currStartMs, gw.currEndMs);
        const gPrevInvs = filterInvoicesInWindow(allInvoices, gw.prevStartMs, gw.currStartMs);
        const gCurrAgg = aggregateInvoices(gCurrInvs, itemById, window.tz);
        const gPrevAgg = aggregateInvoices(gPrevInvs, itemById, window.tz);
        comparisonPeriods[gw.key] = formatComparisonMetrics(gCurrAgg, gPrevAgg, {
          label: gw.label,
          currentStartDate: gw.currStartIso,
          currentEndDate: gw.currEndIso,
          previousStartDate: gw.prevStartIso,
          previousEndDate: gw.prevEndIso,
        });
      }

      const comparisonData = formatComparisonMetrics(curr, prev, {
        previousPeriodLabel: `${window.prevStartIso} → ${window.prevEndIso}`,
        currentStartDate: window.startIso,
        currentEndDate: window.endIso,
        previousStartDate: window.prevStartIso,
        previousEndDate: window.prevEndIso,
        periods: comparisonPeriods,
      });

      const revenueByDay = window.dateKeys.map((date) => ({
        date,
        revenue: toRupees(curr.dailyPaiseMap.get(date) ?? 0),
      }));

      const totalCategoryPaise = [...curr.categoryPaiseMap.values()].reduce(
        (sum, val) => sum + val,
        0
      );

      const byCategory = [...curr.categoryPaiseMap.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([categoryName, paise]) => ({
          categoryName,
          revenue: toRupees(paise),
          percentage:
            totalCategoryPaise > 0
              ? Number(((paise / totalCategoryPaise) * 100).toFixed(1))
              : 0,
        }));

      const topLimit = Math.min(50, Math.max(1, parseInt(limit, 10) || 10));
      const topProducts = [...curr.productMap.values()]
        .sort(
          (a, b) =>
            b.netSalesPaise - a.netSalesPaise ||
            b.qtyMilli - a.qtyMilli ||
            a.productName.localeCompare(b.productName)
        )
        .slice(0, topLimit)
        .map((entry) => {
          const profitPaise = entry.netSalesPaise - entry.cogsPaise;
          return {
            itemId: entry.itemId,
            productCode: entry.productCode,
            productName: entry.productName,
            qty: Math.round(entry.qtyMilli) / 1000,
            netSales: toRupees(entry.netSalesPaise),
            profit: toRupees(profitPaise),
            margin:
              entry.netSalesPaise > 0
                ? Number(((profitPaise / entry.netSalesPaise) * 100).toFixed(1))
                : 0,
          };
        });

      return {
        range: {
          preset: window.preset,
          startDate: window.startIso,
          endDate: window.endIso,
          previousStartDate: window.prevStartIso,
          previousEndDate: window.prevEndIso,
          days: window.periodDays,
          timezone: window.tz,
        },
        kpis: {
          totalRevenue: toRupees(curr.totalRevenuePaise),
          grossProfit: toRupees(curr.grossProfitPaise),
          totalBills: curr.totalBills,
          averageBill: toRupees(curr.averageBillPaise),
          previous: {
            totalRevenue: toRupees(prev.totalRevenuePaise),
            grossProfit: toRupees(prev.grossProfitPaise),
            totalBills: prev.totalBills,
            averageBill: toRupees(prev.averageBillPaise),
          },
          changes: {
            totalRevenuePct: calcPctChange(curr.totalRevenuePaise, prev.totalRevenuePaise),
            grossProfitPct: calcPctChange(curr.grossProfitPaise, prev.grossProfitPaise),
            totalBillsPct: calcPctChange(curr.totalBills, prev.totalBills),
            averageBillPct: calcPctChange(curr.averageBillPaise, prev.averageBillPaise),
          },
        },
        revenueByDay,
        byCategory,
        heatmapData,
        comparisonData,
        topProducts,
      };
    },

    /**
     * Generates a downloadable CSV string for GSTR-1 sections (B2B, B2CS, HSN, DOCS, CDN)
     * or region-neutral Tax Summary for the active store and selected YYYY-MM month.
     */
    async exportTaxCsv({ storeId, store = null, type, month }) {
      const canonicalType = normalizeExportType(type);
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const { storeDoc, timezone } = await resolveStoreContext(storeObjectId, store);

      const window = resolveMonthWindow(month, timezone);

      const invoices = await InvoiceModel.find(
        scopeToStore(
          {
            status: { $in: ['posted', 'cancelled'] },
            postingDate: {
              $gte: window.startUtc,
              $lt: window.endExclusiveUtc,
            },
          },
          storeObjectId
        )
      )
        .select('invoiceNumber postingDate updatedAt status customer walkIn lines totals')
        .lean();

      invoices.sort(
        (a, b) =>
          new Date(a.postingDate).getTime() - new Date(b.postingDate).getTime() ||
          String(a.invoiceNumber || '').localeCompare(String(b.invoiceNumber || ''), undefined, {
            numeric: true,
          })
      );

      const itemById = await loadItemsMap(
        invoices,
        storeObjectId,
        'name productCode sellingUnit tax',
        false
      );

      return buildTaxExportCsv({
        type: canonicalType,
        month: window.month,
        invoices,
        itemById,
        store: storeDoc,
        timezone,
      });
    },
  };
}

export const reportsService = createReportsService();
export default reportsService;

