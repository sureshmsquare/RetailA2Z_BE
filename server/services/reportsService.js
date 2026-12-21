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
  analyzeTaxPeriod,
  buildTaxExportCsv,
  normalizeExportRequest,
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
 * Strict finite numeric check. Never coerces null, undefined, empty strings, or booleans to 0.
 */
function toFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Resolves immutable historical line unit cost in integer paise (per base selling unit).
 * Never falls back to Item.purchasePrice / Item.purchasePricePaise.
 * Only positive finite snapshots (not marked 'unknown') or explicit 'verified_zero' snapshots
 * count as verified costs. Missing, negative, or ambiguous zero snapshots return verified: false.
 */
function resolveHistoricalLineCost(line) {
  const status = line?.costPriceStatus;
  const rawCost = toFiniteNumber(line?.costPricePaise);

  if (status === 'unknown') {
    return {
      verified: false,
      reason: rawCost === 0 ? 'ambiguous_zero' : 'missing',
      unitCostPaise: null,
    };
  }

  if (rawCost === null) {
    return { verified: false, reason: 'missing', unitCostPaise: null };
  }

  if (rawCost > 0) {
    return { verified: true, reason: 'captured', unitCostPaise: Math.round(rawCost) };
  }

  if (rawCost === 0 && status === 'verified_zero') {
    return { verified: true, reason: 'verified_zero', unitCostPaise: 0 };
  }

  if (rawCost === 0) {
    return { verified: false, reason: 'ambiguous_zero', unitCostPaise: null };
  }

  return { verified: false, reason: 'unverifiable', unitCostPaise: null };
}

/**
 * Resolves post-discount line net sales (excl. GST) and GST in integer paise
 * without applying any default GST rate or deducting tax/discount twice.
 */
function resolveLineTaxAndNet(line, lineNetPaise) {
  const storedTaxable = toFiniteNumber(line?.taxablePaise);
  const storedTax = toFiniteNumber(line?.taxPaise);

  if (storedTaxable !== null && storedTax !== null && storedTaxable >= 0 && storedTax >= 0) {
    const taxableInt = Math.round(storedTaxable);
    const taxInt = Math.round(storedTax);
    const diff = taxableInt + taxInt - lineNetPaise;
    return {
      verified: true,
      netSalesExGstPaise: taxableInt,
      taxPaise: taxInt,
      taxDiscrepancyPaise: diff,
      taxSource: 'stored',
    };
  }

  const rawRate = toFiniteNumber(line?.taxRatePercent);
  if (rawRate !== null && rawRate >= 0 && rawRate <= 100) {
    if (rawRate === 0) {
      return {
        verified: true,
        netSalesExGstPaise: lineNetPaise,
        taxPaise: 0,
        taxDiscrepancyPaise: 0,
        taxSource: 'explicit_zero_rate',
      };
    }
    const taxablePaise = Math.round((lineNetPaise * 100) / (100 + rawRate));
    const taxPaise = lineNetPaise - taxablePaise;
    return {
      verified: true,
      netSalesExGstPaise: taxablePaise,
      taxPaise,
      taxDiscrepancyPaise: 0,
      taxSource: 'derived_from_line_rate',
    };
  }

  return {
    verified: false,
    netSalesExGstPaise: null,
    taxPaise: null,
    taxDiscrepancyPaise: 0,
    taxSource: 'missing',
  };
}

/**
 * Deduplicates invoices defensively by MongoDB _id when present so duplicate rows
 * can never inflate bill counts or totals.
 */
function dedupeInvoicesById(invoices) {
  const seen = new Set();
  const unique = [];
  for (const inv of invoices || []) {
    if (inv?._id) {
      const idStr = String(inv._id);
      if (seen.has(idStr)) continue;
      seen.add(idStr);
    }
    unique.push(inv);
  }
  return unique;
}

/**
 * Exact BigInt half-away-from-zero integer ratio rounding: round(num / den).
 */
export function roundRatioHalfAwayFromZero(num, den) {
  if (typeof num !== 'bigint' || typeof den !== 'bigint' || den <= 0n) return null;
  const abs = num < 0n ? -num : num;
  const rounded = (abs * 2n + den) / (2n * den);
  const signed = num < 0n ? -rounded : rounded;
  const out = Number(signed);
  return Number.isSafeInteger(out) ? out : null;
}

/**
 * Exact 1-decimal half-away-from-zero percentage from BigInt numerator & positive denominator.
 */
export function ratioPercent1dp(num, den) {
  if (typeof num !== 'bigint' || typeof den !== 'bigint' || den <= 0n) return null;
  const tenths = roundRatioHalfAwayFromZero(1000n * num, den);
  if (tenths === null) return null;
  return tenths === 0 ? 0 : tenths / 10;
}

function parseDecimalToBigInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value === 0) return { scaled: 0n, scale: 0 };
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(value));
  if (!match) return null;
  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = match[2];
  const fracPart = match[3] || '';
  const exp = match[4] ? Number(match[4]) : 0;
  const digits = intPart + fracPart;
  const shift = exp - fracPart.length;
  if (shift >= 0) {
    return { scaled: sign * BigInt(digits) * (10n ** BigInt(shift)), scale: 0 };
  }
  return { scaled: sign * BigInt(digits), scale: -shift };
}

/**
 * Computes exact 1dp half-away-from-zero percentage change relative to previous period.
 * Only positive finite previous baselines produce a percentage; otherwise returns null.
 */
export function calcPctChange(currentVal, previousVal) {
  if (
    typeof currentVal !== 'number' ||
    typeof previousVal !== 'number' ||
    !Number.isFinite(currentVal) ||
    !Number.isFinite(previousVal) ||
    previousVal <= 0
  ) {
    return null;
  }
  if (Number.isSafeInteger(currentVal) && Number.isSafeInteger(previousVal)) {
    return ratioPercent1dp(BigInt(currentVal) - BigInt(previousVal), BigInt(previousVal));
  }
  const cp = parseDecimalToBigInt(currentVal);
  const pp = parseDecimalToBigInt(previousVal);
  if (!cp || !pp) return null;
  const maxScale = Math.max(cp.scale, pp.scale);
  const cScaled = cp.scaled * (10n ** BigInt(maxScale - cp.scale));
  const pScaled = pp.scaled * (10n ** BigInt(maxScale - pp.scale));
  if (pScaled <= 0n) return null;
  return ratioPercent1dp(cScaled - pScaled, pScaled);
}

/**
 * Exact average-bill growth % via BigInt cross-multiplication:
 * (currBilled * prevBills - prevBilled * currBills) / (prevBilled * currBills) * 100.
 */
export function calcAverageBillPctChange(currBilledPaise, currBills, prevBilledPaise, prevBills) {
  if (
    ![currBilledPaise, currBills, prevBilledPaise, prevBills].every(Number.isSafeInteger) ||
    currBills <= 0 ||
    prevBills <= 0 ||
    prevBilledPaise <= 0
  ) {
    return null;
  }
  const num = BigInt(currBilledPaise) * BigInt(prevBills);
  const base = BigInt(prevBilledPaise) * BigInt(currBills);
  return ratioPercent1dp(num - base, base);
}

/**
 * Aggregates posted invoices into integer-paise KPIs, daily buckets,
 * category splits (net sales excl. GST), product stats, and data-quality diagnostics.
 * Never substitutes current Item master prices or silently totals partial costs.
 */
function aggregateInvoices(invoices, itemById, tz, dateKeys = []) {
  const uniqueInvoices = dedupeInvoicesById(invoices);

  let totalBilledPaise = 0;
  let roundOffTotalPaise = 0;
  let netSalesKnownSumPaise = 0;
  let taxKnownSumPaise = 0;
  let cogsKnownSumPaise = 0;

  let totalLines = 0;
  let unverifiedCostLineCount = 0;
  let unverifiedCostInvoiceCount = 0;
  let missingCostLineCount = 0;
  let ambiguousZeroCostLineCount = 0;
  let verifiedZeroCostLineCount = 0;
  let unverifiedTaxLineCount = 0;
  let taxDiscrepancyCount = 0;
  let taxDiscrepancyPaise = 0;
  let totalDiscrepancyCount = 0;
  let totalDiscrepancyPaise = 0;

  const dailyMap = new Map(
    dateKeys.map((date) => [
      date,
      {
        totalBilledPaise: 0,
        netSalesPaise: 0,
        taxPaise: 0,
        roundOffPaise: 0,
        taxDataComplete: true,
      },
    ])
  );
  const categoryMap = new Map();
  const productMap = new Map();

  for (const inv of uniqueInvoices) {
    const lines = Array.isArray(inv.lines) ? inv.lines : [];
    const rawDiscountPaise = Number(inv.totals?.discountPaise ?? 0);
    const { subtotalPaise, effectiveDiscount, lineNetList } = allocateLineNetPaise(
      lines,
      rawDiscountPaise
    );

    const invNetAfterDiscountPaise = subtotalPaise - effectiveDiscount;
    const invRoundOffPaise = Math.round(Number(inv.totals?.roundOffPaise ?? 0));
    const expectedInvTotalPaise = invNetAfterDiscountPaise + invRoundOffPaise;
    const invTotalPaise =
      inv.totals?.totalPaise != null && Number.isFinite(Number(inv.totals.totalPaise))
        ? Math.round(Number(inv.totals.totalPaise))
        : expectedInvTotalPaise;

    if (invTotalPaise !== expectedInvTotalPaise) {
      totalDiscrepancyCount += 1;
      totalDiscrepancyPaise += invTotalPaise - expectedInvTotalPaise;
    }

    totalBilledPaise += invTotalPaise;
    roundOffTotalPaise += invRoundOffPaise;

    const dateKey =
      dateKeys.length > 0 && inv.postingDate ? formatStoreDate(inv.postingDate, tz) : null;
    const dailyBucket = dateKey && dailyMap.has(dateKey) ? dailyMap.get(dateKey) : null;
    if (dailyBucket) {
      dailyBucket.totalBilledPaise += invTotalPaise;
      dailyBucket.roundOffPaise += invRoundOffPaise;
    }

    if (lines.length === 0) {
      unverifiedTaxLineCount += 1;
      if (dailyBucket) dailyBucket.taxDataComplete = false;
      const existingCat = categoryMap.get('Uncategorized') || {
        billedPaise: 0,
        netSalesPaise: 0,
        taxPaise: 0,
        taxDataComplete: true,
      };
      existingCat.billedPaise += invTotalPaise;
      existingCat.taxDataComplete = false;
      categoryMap.set('Uncategorized', existingCat);
      continue;
    }

    let invoiceHasUnverifiedCost = false;

    lines.forEach((line, idx) => {
      totalLines += 1;
      const lineNetPaise = lineNetList[idx] ?? 0;
      const itemIdStr = line.itemId ? String(line.itemId) : '';
      const item = itemIdStr ? itemById.get(itemIdStr) : null;

      // 1. Tax & Net sales (excl. GST) resolution
      const taxInfo = resolveLineTaxAndNet(line, lineNetPaise);
      if (taxInfo.verified) {
        netSalesKnownSumPaise += taxInfo.netSalesExGstPaise;
        taxKnownSumPaise += taxInfo.taxPaise;
        if (taxInfo.taxDiscrepancyPaise !== 0) {
          taxDiscrepancyCount += 1;
          taxDiscrepancyPaise += taxInfo.taxDiscrepancyPaise;
        }
        if (dailyBucket) {
          dailyBucket.netSalesPaise += taxInfo.netSalesExGstPaise;
          dailyBucket.taxPaise += taxInfo.taxPaise;
        }
      } else {
        unverifiedTaxLineCount += 1;
        if (dailyBucket) dailyBucket.taxDataComplete = false;
      }

      // 2. Historical cost snapshot resolution (NO Item master price fallback!)
      const rawQtyBase = toFiniteNumber(line.quantityBase ?? line.quantity);
      const validQty = rawQtyBase !== null && rawQtyBase >= 0;
      const milliQty = validQty ? Math.round(rawQtyBase * 1000) : 0;

      const costInfo = resolveHistoricalLineCost(line);
      let lineCogsPaise = null;
      if (costInfo.verified && validQty) {
        lineCogsPaise = Math.round((milliQty * costInfo.unitCostPaise) / 1000);
        cogsKnownSumPaise += lineCogsPaise;
        if (costInfo.reason === 'verified_zero') {
          verifiedZeroCostLineCount += 1;
        }
      } else {
        unverifiedCostLineCount += 1;
        invoiceHasUnverifiedCost = true;
        if (costInfo.reason === 'ambiguous_zero') {
          ambiguousZeroCostLineCount += 1;
        } else {
          missingCostLineCount += 1;
        }
      }

      // 3. Category rollup (Net sales excl. GST basis, NO round-off injected)
      const categoryName = item?.categoryId?.name || 'Uncategorized';
      const catBucket = categoryMap.get(categoryName) || {
        billedPaise: 0,
        netSalesPaise: 0,
        taxPaise: 0,
        taxDataComplete: true,
      };
      catBucket.billedPaise += lineNetPaise;
      if (taxInfo.verified) {
        catBucket.netSalesPaise += taxInfo.netSalesExGstPaise;
        catBucket.taxPaise += taxInfo.taxPaise;
      } else {
        catBucket.taxDataComplete = false;
      }
      categoryMap.set(categoryName, catBucket);

      // 4. Product rollup (Net sales excl. GST basis, immutable historical COGS)
      const productKey = itemIdStr || line.productCode || line.itemName || 'unknown';
      const existing = productMap.get(productKey) || {
        itemId: itemIdStr || null,
        productCode: item?.productCode || line.productCode || '',
        productName: item?.name || line.itemName || line.productCode || 'Unknown Item',
        qtyMilli: 0,
        billedPaise: 0,
        netSalesPaise: 0,
        taxPaise: 0,
        cogsPaise: 0,
        taxDataComplete: true,
        costDataComplete: true,
        unverifiedCostLineCount: 0,
      };
      existing.qtyMilli += milliQty;
      existing.billedPaise += lineNetPaise;
      if (taxInfo.verified) {
        existing.netSalesPaise += taxInfo.netSalesExGstPaise;
        existing.taxPaise += taxInfo.taxPaise;
      } else {
        existing.taxDataComplete = false;
      }
      if (lineCogsPaise !== null) {
        existing.cogsPaise += lineCogsPaise;
      } else {
        existing.costDataComplete = false;
        existing.unverifiedCostLineCount += 1;
      }
      productMap.set(productKey, existing);
    });

    if (invoiceHasUnverifiedCost) {
      unverifiedCostInvoiceCount += 1;
    }
  }

  const totalBills = uniqueInvoices.length;
  const taxDataComplete = unverifiedTaxLineCount === 0;
  const costDataComplete = unverifiedCostLineCount === 0;

  const netSalesPaise = taxDataComplete ? netSalesKnownSumPaise : null;
  const taxTotalPaise = taxDataComplete ? taxKnownSumPaise : null;
  const totalCogsPaise = costDataComplete ? cogsKnownSumPaise : null;

  // Gross profit = Net sales (excl. GST) - historical COGS.
  // Never mix GST-inclusive billed totals or round-off, and never silently total partial costs.
  const grossProfitPaise =
    taxDataComplete && costDataComplete ? netSalesPaise - totalCogsPaise : null;
  const grossMargin =
    grossProfitPaise !== null && netSalesPaise !== null && netSalesPaise > 0
      ? ratioPercent1dp(BigInt(grossProfitPaise), BigInt(netSalesPaise))
      : null;

  const averageBillPaise =
    totalBills > 0 ? roundRatioHalfAwayFromZero(BigInt(totalBilledPaise), BigInt(totalBills)) : null;

  const warnings = [];
  if (unverifiedCostLineCount > 0) {
    const parts = [];
    if (missingCostLineCount > 0) parts.push(`${missingCostLineCount} missing`);
    if (ambiguousZeroCostLineCount > 0) parts.push(`${ambiguousZeroCostLineCount} ambiguous zero`);
    warnings.push(
      `Gross profit and margin are unavailable: ${unverifiedCostLineCount} line(s) across ${unverifiedCostInvoiceCount} bill(s) lack verified historical cost snapshots (${parts.join(', ')}).`
    );
  }
  if (unverifiedTaxLineCount > 0) {
    warnings.push(
      `Net sales (excl. GST) and profit are unavailable: ${unverifiedTaxLineCount} line(s) are missing stored tax amounts and an explicit GST rate.`
    );
  }
  if (taxDiscrepancyCount > 0) {
    warnings.push(
      `Tax discrepancy detected on ${taxDiscrepancyCount} line(s) (delta ${toRupees(taxDiscrepancyPaise)}).`
    );
  }
  if (totalDiscrepancyCount > 0) {
    warnings.push(
      `Invoice total discrepancy detected on ${totalDiscrepancyCount} bill(s) (delta ${toRupees(totalDiscrepancyPaise)}).`
    );
  }

  return {
    totalBilledPaise,
    totalRevenuePaise: totalBilledPaise,
    netSalesPaise,
    taxTotalPaise,
    roundOffTotalPaise,
    totalCogsPaise,
    grossProfitPaise,
    grossMargin,
    totalBills,
    averageBillPaise,
    dailyMap,
    categoryMap,
    productMap,
    dataQuality: {
      costDataComplete,
      taxDataComplete,
      totalLines,
      unverifiedCostLineCount,
      unverifiedCostInvoiceCount,
      missingCostLineCount,
      ambiguousZeroCostLineCount,
      verifiedZeroCostLineCount,
      unverifiedTaxLineCount,
      taxDiscrepancyCount,
      taxDiscrepancyPaise,
      totalDiscrepancyCount,
      totalDiscrepancyPaise,
      warnings,
    },
  };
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
 * Builds normalized comparison metrics using unrounded values and exact
 * positive-baseline percentage rules (null when previous <= 0 or unavailable).
 */
function buildMetricPair(currVal, prevVal, { isMoneyPaise = false } = {}) {
  const currFinite = toFiniteNumber(currVal);
  const prevFinite = toFiniteNumber(prevVal);
  const diffRaw = currFinite !== null && prevFinite !== null ? currFinite - prevFinite : null;
  return {
    currentValue:
      currFinite === null ? null : isMoneyPaise ? toRupees(currFinite) : currFinite,
    previousValue:
      prevFinite === null ? null : isMoneyPaise ? toRupees(prevFinite) : prevFinite,
    ...(isMoneyPaise
      ? {
          currentPaise: currFinite,
          previousPaise: prevFinite,
          differencePaise: diffRaw,
          difference: diffRaw === null ? null : toRupees(diffRaw),
        }
      : {
          difference: diffRaw,
        }),
    pctChange:
      currFinite !== null && prevFinite !== null ? calcPctChange(currFinite, prevFinite) : null,
  };
}

function formatComparisonMetrics(currAgg, prevAgg, meta = {}) {
  const billedPair = buildMetricPair(currAgg.totalBilledPaise, prevAgg.totalBilledPaise, {
    isMoneyPaise: true,
  });
  return {
    ...meta,
    totalBilled: billedPair,
    // Backward-compatible alias for total billed (incl. GST & round-off)
    revenue: billedPair,
    netSales: buildMetricPair(currAgg.netSalesPaise, prevAgg.netSalesPaise, {
      isMoneyPaise: true,
    }),
    grossProfit: buildMetricPair(currAgg.grossProfitPaise, prevAgg.grossProfitPaise, {
      isMoneyPaise: true,
    }),
    bills: buildMetricPair(currAgg.totalBills, prevAgg.totalBills, { isMoneyPaise: false }),
    averageBill: {
      currentValue: currAgg.averageBillPaise === null ? null : toRupees(currAgg.averageBillPaise),
      previousValue: prevAgg.averageBillPaise === null ? null : toRupees(prevAgg.averageBillPaise),
      currentPaise: currAgg.averageBillPaise,
      previousPaise: prevAgg.averageBillPaise,
      differencePaise:
        currAgg.averageBillPaise !== null && prevAgg.averageBillPaise !== null
          ? currAgg.averageBillPaise - prevAgg.averageBillPaise
          : null,
      difference:
        currAgg.averageBillPaise !== null && prevAgg.averageBillPaise !== null
          ? toRupees(currAgg.averageBillPaise - prevAgg.averageBillPaise)
          : null,
      pctChange: calcAverageBillPctChange(
        currAgg.totalBilledPaise,
        currAgg.totalBills,
        prevAgg.totalBilledPaise,
        prevAgg.totalBills
      ),
    },
    costDataComplete: currAgg.dataQuality.costDataComplete && prevAgg.dataQuality.costDataComplete,
    taxDataComplete: currAgg.dataQuality.taxDataComplete && prevAgg.dataQuality.taxDataComplete,
  };
}

/**
 * Reports Service factory to allow clean dependency injection in tests.
 */
export function createReportsService({
  InvoiceModel = Invoice,
  ItemModel = Item,
  StoreModel = Store,
  CreditNoteModel = null,
} = {}) {
  async function resolveStoreContext(storeObjectId, store) {
    let storeDoc = store;
    if (!storeDoc || !storeDoc.timezone || storeDoc.gstCompliance === undefined) {
      storeDoc = await StoreModel.findById(storeObjectId)
        .select('timezone gstin address gstCompliance')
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

  async function loadMonthTaxInputs({ storeObjectId, storeDoc, timezone, month }) {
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
      .select(
        'invoiceNumber postingDate updatedAt status supplierGstin supplierStateCode buyerRegistered buyerStateCode placeOfSupplyCode placeOfSupply isInterState customer walkIn lines totals'
      )
      .lean();

    invoices.sort(
      (a, b) =>
        new Date(a.postingDate).getTime() - new Date(b.postingDate).getTime() ||
        String(a.invoiceNumber || '').localeCompare(String(b.invoiceNumber || ''), undefined, {
          numeric: true,
        })
    );

    let notes = null;
    let originalInvoices = [];
    if (CreditNoteModel && typeof CreditNoteModel.find === 'function') {
      notes = await CreditNoteModel.find(
        scopeToStore(
          {
            issueDate: {
              $gte: window.startUtc,
              $lt: window.endExclusiveUtc,
            },
          },
          storeObjectId
        )
      ).lean();

      if (Array.isArray(notes) && notes.length > 0) {
        const loadedIds = new Set(invoices.map((i) => String(i._id || '')));
        const loadedNums = new Set(invoices.map((i) => String(i.invoiceNumber || '')));
        const missingOrigIds = [];
        const missingOrigNums = [];

        for (const n of notes) {
          if (
            n.originalInvoiceId &&
            !loadedIds.has(String(n.originalInvoiceId)) &&
            mongoose.Types.ObjectId.isValid(String(n.originalInvoiceId))
          ) {
            missingOrigIds.push(new mongoose.Types.ObjectId(String(n.originalInvoiceId)));
          } else if (
            n.originalInvoiceNumber &&
            !loadedNums.has(String(n.originalInvoiceNumber))
          ) {
            missingOrigNums.push(String(n.originalInvoiceNumber));
          }
        }

        if (missingOrigIds.length > 0 || missingOrigNums.length > 0) {
          const orClauses = [];
          if (missingOrigIds.length > 0) orClauses.push({ _id: { $in: missingOrigIds } });
          if (missingOrigNums.length > 0) orClauses.push({ invoiceNumber: { $in: missingOrigNums } });
          originalInvoices = await InvoiceModel.find(
            scopeToStore({ $or: orClauses }, storeObjectId)
          )
            .select(
              'invoiceNumber postingDate supplierGstin supplierStateCode buyerRegistered buyerStateCode placeOfSupplyCode placeOfSupply isInterState customer walkIn totals'
            )
            .lean();
        }
      }
    }

    return {
      window,
      invoices,
      notes,
      originalInvoices,
      storeDoc,
      timezone,
    };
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
        'name productCode categoryId',
        true
      );

      const curr = aggregateInvoices(currInvoices, itemById, window.tz, window.dateKeys);
      const prev = aggregateInvoices(prevInvoices, itemById, window.tz);

      const heatmapData = buildHeatmapData(dedupeInvoicesById(currInvoices), window.tz);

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

      const revenueByDay = window.dateKeys.map((date) => {
        const bucket = curr.dailyMap.get(date) || {
          totalBilledPaise: 0,
          netSalesPaise: 0,
          taxPaise: 0,
          roundOffPaise: 0,
          taxDataComplete: true,
        };
        return {
          date,
          revenue: toRupees(bucket.totalBilledPaise),
          totalBilled: toRupees(bucket.totalBilledPaise),
          totalBilledPaise: bucket.totalBilledPaise,
          netSales: bucket.taxDataComplete ? toRupees(bucket.netSalesPaise) : null,
          netSalesPaise: bucket.taxDataComplete ? bucket.netSalesPaise : null,
          taxTotal: bucket.taxDataComplete ? toRupees(bucket.taxPaise) : null,
          taxTotalPaise: bucket.taxDataComplete ? bucket.taxPaise : null,
          roundOffTotal: toRupees(bucket.roundOffPaise),
          roundOffTotalPaise: bucket.roundOffPaise,
        };
      });

      const categoryEntries = [...curr.categoryMap.entries()];
      const allCategoriesTaxComplete =
        curr.dataQuality.taxDataComplete &&
        categoryEntries.every(([, bucket]) => bucket.taxDataComplete);
      const totalCategoryNetSalesPaise = allCategoriesTaxComplete
        ? categoryEntries.reduce((sum, [, bucket]) => sum + bucket.netSalesPaise, 0)
        : null;

      const byCategory = categoryEntries
        .sort(
          (a, b) =>
            (allCategoriesTaxComplete
              ? b[1].netSalesPaise - a[1].netSalesPaise
              : b[1].billedPaise - a[1].billedPaise) || a[0].localeCompare(b[0])
        )
        .map(([categoryName, bucket]) => {
          const catNetPaise = bucket.taxDataComplete ? bucket.netSalesPaise : null;
          return {
            categoryName,
            // Aligned to Net sales (excl. GST); round-off is never folded into categories.
            revenue: catNetPaise !== null ? toRupees(catNetPaise) : null,
            netSales: catNetPaise !== null ? toRupees(catNetPaise) : null,
            netSalesPaise: catNetPaise,
            totalBilled: toRupees(bucket.billedPaise),
            totalBilledPaise: bucket.billedPaise,
            taxTotal: bucket.taxDataComplete ? toRupees(bucket.taxPaise) : null,
            taxTotalPaise: bucket.taxDataComplete ? bucket.taxPaise : null,
            percentage:
              allCategoriesTaxComplete &&
              catNetPaise !== null &&
              totalCategoryNetSalesPaise !== null &&
              totalCategoryNetSalesPaise > 0
                ? ratioPercent1dp(BigInt(catNetPaise), BigInt(totalCategoryNetSalesPaise))
                : null,
          };
        });

      const allProductsList = [...curr.productMap.values()];
      const topLimit = Math.min(50, Math.max(1, parseInt(limit, 10) || 10));
      const topProducts = allProductsList
        .sort((a, b) => {
          const aSort = a.taxDataComplete ? a.netSalesPaise : a.billedPaise;
          const bSort = b.taxDataComplete ? b.netSalesPaise : b.billedPaise;
          return bSort - aSort || b.qtyMilli - a.qtyMilli || a.productName.localeCompare(b.productName);
        })
        .slice(0, topLimit)
        .map((entry) => {
          const netPaise = entry.taxDataComplete ? entry.netSalesPaise : null;
          const taxPaise = entry.taxDataComplete ? entry.taxPaise : null;
          const cogsPaise = entry.costDataComplete ? entry.cogsPaise : null;
          const profitPaise =
            netPaise !== null && cogsPaise !== null ? netPaise - cogsPaise : null;
          const margin =
            profitPaise !== null && netPaise !== null && netPaise > 0
              ? ratioPercent1dp(BigInt(profitPaise), BigInt(netPaise))
              : null;

          return {
            itemId: entry.itemId,
            productCode: entry.productCode,
            productName: entry.productName,
            qty: Math.round(entry.qtyMilli) / 1000,
            netSales: netPaise !== null ? toRupees(netPaise) : null,
            netSalesPaise: netPaise,
            totalBilled: toRupees(entry.billedPaise),
            totalBilledPaise: entry.billedPaise,
            taxTotal: taxPaise !== null ? toRupees(taxPaise) : null,
            taxTotalPaise: taxPaise,
            cogs: cogsPaise !== null ? toRupees(cogsPaise) : null,
            cogsPaise,
            profit: profitPaise !== null ? toRupees(profitPaise) : null,
            profitPaise,
            margin,
            costDataComplete: entry.costDataComplete,
            unverifiedCostLineCount: entry.unverifiedCostLineCount,
            taxDataComplete: entry.taxDataComplete,
          };
        });

      const fullTotals = {
        distinctBills: curr.totalBills,
        productCount: allProductsList.length,
        topLimit,
        totalBilledPaise: curr.totalBilledPaise,
        totalBilled: toRupees(curr.totalBilledPaise),
        netSalesPaise: curr.netSalesPaise,
        netSales: toRupees(curr.netSalesPaise),
        taxTotalPaise: curr.taxTotalPaise,
        taxTotal: toRupees(curr.taxTotalPaise),
        roundOffTotalPaise: curr.roundOffTotalPaise,
        roundOffTotal: toRupees(curr.roundOffTotalPaise),
        cogsPaise: curr.totalCogsPaise,
        cogs: toRupees(curr.totalCogsPaise),
        grossProfitPaise: curr.grossProfitPaise,
        grossProfit: toRupees(curr.grossProfitPaise),
        grossMargin: curr.grossMargin,
        costDataComplete: curr.dataQuality.costDataComplete,
        taxDataComplete: curr.dataQuality.taxDataComplete,
      };

      const dataQuality = {
        ...curr.dataQuality,
        previousPeriodUnverifiedCostLineCount: prev.dataQuality.unverifiedCostLineCount,
        previousPeriodUnverifiedTaxLineCount: prev.dataQuality.unverifiedTaxLineCount,
      };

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
          // Backward-compatible alias for total billed (incl. GST & round-off)
          totalRevenue: toRupees(curr.totalBilledPaise),
          totalBilled: toRupees(curr.totalBilledPaise),
          totalBilledPaise: curr.totalBilledPaise,
          netSales: toRupees(curr.netSalesPaise),
          netSalesPaise: curr.netSalesPaise,
          taxTotal: toRupees(curr.taxTotalPaise),
          taxTotalPaise: curr.taxTotalPaise,
          roundOffTotal: toRupees(curr.roundOffTotalPaise),
          roundOffTotalPaise: curr.roundOffTotalPaise,
          cogs: toRupees(curr.totalCogsPaise),
          cogsPaise: curr.totalCogsPaise,
          grossProfit: toRupees(curr.grossProfitPaise),
          grossProfitPaise: curr.grossProfitPaise,
          grossMargin: curr.grossMargin,
          totalBills: curr.totalBills,
          averageBill: toRupees(curr.averageBillPaise),
          averageBillPaise: curr.averageBillPaise,
          costDataComplete: curr.dataQuality.costDataComplete,
          taxDataComplete: curr.dataQuality.taxDataComplete,
          previous: {
            totalRevenue: toRupees(prev.totalBilledPaise),
            totalBilled: toRupees(prev.totalBilledPaise),
            totalBilledPaise: prev.totalBilledPaise,
            netSales: toRupees(prev.netSalesPaise),
            netSalesPaise: prev.netSalesPaise,
            taxTotal: toRupees(prev.taxTotalPaise),
            taxTotalPaise: prev.taxTotalPaise,
            roundOffTotal: toRupees(prev.roundOffTotalPaise),
            roundOffTotalPaise: prev.roundOffTotalPaise,
            cogs: toRupees(prev.totalCogsPaise),
            cogsPaise: prev.totalCogsPaise,
            grossProfit: toRupees(prev.grossProfitPaise),
            grossProfitPaise: prev.grossProfitPaise,
            grossMargin: prev.grossMargin,
            totalBills: prev.totalBills,
            averageBill: toRupees(prev.averageBillPaise),
            averageBillPaise: prev.averageBillPaise,
            costDataComplete: prev.dataQuality.costDataComplete,
            taxDataComplete: prev.dataQuality.taxDataComplete,
          },
          changes: {
            totalRevenuePct: calcPctChange(curr.totalBilledPaise, prev.totalBilledPaise),
            totalBilledPct: calcPctChange(curr.totalBilledPaise, prev.totalBilledPaise),
            netSalesPct: calcPctChange(curr.netSalesPaise, prev.netSalesPaise),
            grossProfitPct: calcPctChange(curr.grossProfitPaise, prev.grossProfitPaise),
            totalBillsPct: calcPctChange(curr.totalBills, prev.totalBills),
            averageBillPct: calcAverageBillPctChange(
              curr.totalBilledPaise,
              curr.totalBills,
              prev.totalBilledPaise,
              prev.totalBills
            ),
          },
        },
        revenueByDay,
        byCategory,
        heatmapData,
        comparisonData,
        topProducts,
        fullTotals,
        dataQuality,
      };
    },

    /**
     * Evaluates GSTR-1 section eligibility, historical snapshot completeness warnings,
     * and integer-paise reconciliation for the active store and selected YYYY-MM month.
     */
    async getTaxStatus({ storeId, store = null, month }) {
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const { storeDoc, timezone } = await resolveStoreContext(storeObjectId, store);
      const inputs = await loadMonthTaxInputs({
        storeObjectId,
        storeDoc,
        timezone,
        month,
      });

      const analysis = analyzeTaxPeriod({
        month: inputs.window.month,
        invoices: inputs.invoices,
        notes: inputs.notes,
        originalInvoices: inputs.originalInvoices,
        store: inputs.storeDoc,
        timezone: inputs.timezone,
      });

      return {
        month: analysis.month,
        timezone: analysis.timezone,
        window: analysis.window,
        storeCompliance: analysis.storeCompliance,
        reconciliation: analysis.reconciliation,
        sections: analysis.sections,
        blockers: analysis.blockers,
        warnings: analysis.warnings,
        templateUncertaintyNotes: analysis.templateUncertaintyNotes,
      };
    },

    /**
     * Generates a downloadable CSV string for GSTR-1 sections (B2B, B2CS, HSN, DOCS, CDN)
     * or region-neutral Tax Summary for the active store and selected YYYY-MM month.
     * Prevents misleading filing CSV downloads ONLY for affected/unsupported sections.
     */
    async exportTaxCsv({ storeId, store = null, type, section = null, month }) {
      const { type: canonicalType, section: normalizedSection } = normalizeExportRequest(
        type,
        section
      );
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const { storeDoc, timezone } = await resolveStoreContext(storeObjectId, store);

      const inputs = await loadMonthTaxInputs({
        storeObjectId,
        storeDoc,
        timezone,
        month,
      });

      const result = buildTaxExportCsv({
        type: canonicalType,
        section: normalizedSection,
        month: inputs.window.month,
        invoices: inputs.invoices,
        notes: inputs.notes,
        originalInvoices: inputs.originalInvoices,
        store: inputs.storeDoc,
        timezone: inputs.timezone,
      });

      if (result.blocked) {
        const firstBlocker = result.status?.blockers?.[0];
        const message =
          firstBlocker?.message ||
          `${canonicalType} tax filing export is blocked due to incomplete or unsupported period data.`;
        throw new AppError(message, 422, {
          code: result.status?.unsupported ? 'TAX_SECTION_UNSUPPORTED' : 'TAX_EXPORT_BLOCKED',
          details: {
            type: result.type,
            section: result.section,
            month: result.month,
            status: result.status,
            reconciliation: result.reconciliation,
          },
        });
      }

      return result;
    },
  };
}

export const reportsService = createReportsService();
export default reportsService;

