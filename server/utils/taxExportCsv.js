import { formatStoreDate, getStoreToday, addDaysInStoreTz } from './storeDate.js';
import { AppError } from './AppError.js';
import {
  GST_SUPPLY_TYPES,
  TURNOVER_TIERS,
  checkHsnTurnoverCompliance,
  formatPlaceOfSupply,
  getB2clThresholdPaise,
  isValidNonEmptyGstin,
  requiresSplitTable12Hsn,
  resolveGstStateCode,
  resolveGstUqc,
} from './gstRules.js';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const MONTH_SHORT_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

export const EXPORT_TYPE_ALIASES = {
  B2B: 'B2B',
  B2CS: 'B2CS',
  HSN: 'HSN',
  HSN_B2B: 'HSN',
  'HSN-B2B': 'HSN',
  'HSN(B2B)': 'HSN',
  HSN_B2C: 'HSN',
  'HSN-B2C': 'HSN',
  'HSN(B2C)': 'HSN',
  DOCS: 'DOCS',
  CDN: 'CDN',
  CDNR: 'CDN',
  TAX_SUMMARY: 'TAX_SUMMARY',
  'TAX-SUMMARY': 'TAX_SUMMARY',
  SUMMARY: 'TAX_SUMMARY',
};

const TYPE_TO_DEFAULT_SECTION = {
  HSN_B2B: 'B2B',
  'HSN-B2B': 'B2B',
  'HSN(B2B)': 'B2B',
  HSN_B2C: 'B2C',
  'HSN-B2C': 'B2C',
  'HSN(B2C)': 'B2C',
};

/**
 * Normalizes export type & optional section query parameter.
 */
export function normalizeExportRequest(rawType, rawSection = null) {
  const key = String(rawType || '').trim().toUpperCase();
  const type = EXPORT_TYPE_ALIASES[key];
  if (!type) {
    throw new AppError(
      'type must be one of B2B, B2CS, HSN, DOCS, CDN, or TAX_SUMMARY.',
      400
    );
  }

  let section = TYPE_TO_DEFAULT_SECTION[key] || null;
  if (rawSection !== undefined && rawSection !== null && String(rawSection).trim() !== '') {
    const cleanSection = String(rawSection).trim().toUpperCase();
    if (!['B2B', 'B2C'].includes(cleanSection)) {
      throw new AppError('section must be B2B or B2C.', 400);
    }
    if (type !== 'HSN') {
      throw new AppError('section filter is only supported for HSN exports.', 400);
    }
    section = cleanSection;
  }

  return { type, section };
}

/**
 * Normalizes export type query parameter to canonical key.
 */
export function normalizeExportType(rawType) {
  return normalizeExportRequest(rawType).type;
}

/**
 * Resolves YYYY-MM into exact UTC bounds in store timezone (exclusive next-month boundary).
 */
export function resolveMonthWindow(rawMonth, timezone = 'Asia/Kolkata') {
  const tz = timezone || 'Asia/Kolkata';
  const monthStr = rawMonth ? String(rawMonth).trim() : getStoreToday(tz).isoDateString.slice(0, 7);

  if (!MONTH_RE.test(monthStr)) {
    throw new AppError('month must be in YYYY-MM format.', 400);
  }

  const [yearNum, monthNum] = monthStr.split('-').map(Number);
  const lastDay = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
  const startIso = `${monthStr}-01`;
  const endIso = `${monthStr}-${String(lastDay).padStart(2, '0')}`;

  return {
    month: monthStr,
    startIso,
    endIso,
    startUtc: addDaysInStoreTz(startIso, 0, tz),
    endExclusiveUtc: addDaysInStoreTz(endIso, 1, tz),
  };
}

function formatPaiseDecimal(paise) {
  const safe = Math.round(Number(paise) || 0);
  return (safe / 100).toFixed(2);
}

function formatGstrDate(dateValue, tz) {
  const iso = formatStoreDate(dateValue, tz);
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  const monthLabel = MONTH_SHORT_NAMES[Number(m) - 1] || m;
  return `${d}-${monthLabel}-${y}`;
}

function isSignedDecimalLiteral(str) {
  return /^-?\d+(\.\d+)?$/.test(str);
}

function escapeCsvCell(val) {
  let str = val === null || val === undefined ? '' : String(val);
  // Neutralize spreadsheet formula prefixes on text values while preserving negative decimals cleanly
  if (str.length > 0 && /^[=+\-@\t\r]/.test(str) && !isSignedDecimalLiteral(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function serializeCsv(headers, rows) {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return lines.join('\r\n');
}

/**
 * Computes exact integer gross paise for an invoice or note line.
 */
export function getLineGrossPaise(line) {
  if (line.amountPaise != null && Number.isFinite(Number(line.amountPaise))) {
    return Math.round(Number(line.amountPaise));
  }
  const milliQty = Math.round(Number(line.quantityBase ?? line.quantity ?? 0) * 1000);
  const ratePaise = Math.round(Number(line.rateSnapshotPaise ?? 0));
  return Math.round((milliQty * ratePaise) / 1000);
}

/**
 * Allocates document-level discountPaise proportionally across lines in integer paise,
 * giving any integer division remainder to the final line so line net sums stay exact.
 */
export function allocateLineNetPaise(lines, invDiscountPaise) {
  const grossList = lines.map(getLineGrossPaise);
  const subtotalPaise = grossList.reduce((acc, g) => acc + g, 0);
  const effectiveDiscount = Math.max(
    0,
    Math.min(Math.round(Number(invDiscountPaise || 0)), subtotalPaise)
  );

  if (effectiveDiscount === 0 || subtotalPaise === 0 || lines.length === 0) {
    return { grossList, subtotalPaise, effectiveDiscount, lineNetList: grossList };
  }

  let remainingDiscount = effectiveDiscount;
  const lineNetList = grossList.map((gross, index) => {
    let lineDiscount = 0;
    if (index === grossList.length - 1) {
      lineDiscount = Math.min(gross, Math.max(0, remainingDiscount));
    } else {
      lineDiscount = Math.min(
        gross,
        Math.max(0, Math.round((gross * effectiveDiscount) / subtotalPaise))
      );
      remainingDiscount -= lineDiscount;
    }
    return gross - lineDiscount;
  });

  return { grossList, subtotalPaise, effectiveDiscount, lineNetList };
}

function toFiniteNumberStrict(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function dedupeDocsByIdentity(docs = [], numberField = 'invoiceNumber') {
  const seenKeys = new Set();
  const seenNumbers = new Map();
  const unique = [];
  let duplicateIdCount = 0;
  const duplicateNumbers = [];

  for (let idx = 0; idx < docs.length; idx += 1) {
    const doc = docs[idx];
    if (!doc) continue;
    const rawNum = String(doc[numberField] || '').trim();
    const docIdStr = doc._id ? String(doc._id) : doc.id ? String(doc.id) : '';
    const identityKey = docIdStr
      ? `id:${docIdStr}`
      : rawNum
        ? `num:${rawNum}`
        : `idx:${idx}`;

    if (seenKeys.has(identityKey)) {
      duplicateIdCount += 1;
      continue;
    }
    seenKeys.add(identityKey);

    if (rawNum) {
      if (seenNumbers.has(rawNum)) {
        duplicateNumbers.push(rawNum);
      } else {
        seenNumbers.set(rawNum, identityKey);
      }
    }
    unique.push(doc);
  }

  return { unique, duplicateIdCount, duplicateNumbers: [...new Set(duplicateNumbers)] };
}

function resolveDocumentHeaderTaxContext(doc, store) {
  const lines = Array.isArray(doc.lines) ? doc.lines : [];
  const rawBuyerGstin = String(doc.customer?.gstNumber || '').trim().toUpperCase();
  const hasBuyerGstinText = rawBuyerGstin.length > 0;
  const buyerGstinValid = hasBuyerGstinText ? isValidNonEmptyGstin(rawBuyerGstin) : null;
  const explicitBuyerReg = typeof doc.buyerRegistered === 'boolean' ? doc.buyerRegistered : null;

  let invalidBuyerGstin = false;
  if (hasBuyerGstinText && !buyerGstinValid) {
    invalidBuyerGstin = true;
  } else if (explicitBuyerReg === true && !buyerGstinValid) {
    invalidBuyerGstin = true;
  }

  const buyerRegistered = invalidBuyerGstin
    ? null
    : hasBuyerGstinText
      ? Boolean(buyerGstinValid)
      : false;

  const invSupplierGstin = String(doc.supplierGstin || '').trim().toUpperCase();
  const storeGstin = String(store?.gstin || '').trim().toUpperCase();
  const effectiveSupplierGstin = invSupplierGstin || storeGstin;
  const supplierGstinValid = effectiveSupplierGstin
    ? isValidNonEmptyGstin(effectiveSupplierGstin)
    : false;

  const supplierStateCode =
    resolveGstStateCode(doc.supplierStateCode) ||
    resolveGstStateCode(invSupplierGstin) ||
    resolveGstStateCode(storeGstin) ||
    resolveGstStateCode(store?.address?.state);

  const hasIgstOnLines = lines.some((l) => Number(l?.igstPaise || 0) > 0);
  const hasIntraTaxOnLines = lines.some(
    (l) => Number(l?.cgstPaise || 0) > 0 || Number(l?.sgstPaise || 0) > 0
  );
  const hasAnyPositiveTaxOnLines = lines.some(
    (l) => Number(l?.taxPaise || 0) > 0 || Number(l?.taxRatePercent || 0) > 0
  );

  // Resolve immutable POS strictly from posted invoice/note fields first
  let placeOfSupplyCode =
    resolveGstStateCode(doc.placeOfSupplyCode) ||
    resolveGstStateCode(doc.placeOfSupply) ||
    resolveGstStateCode(doc.buyerStateCode) ||
    resolveGstStateCode(doc.customer?.stateCode || doc.customer?.state) ||
    resolveGstStateCode(doc.walkIn?.stateCode || doc.walkIn?.state);

  let posSource = placeOfSupplyCode ? 'invoice_snapshot' : '';

  if (!placeOfSupplyCode && buyerRegistered === true && buyerGstinValid) {
    placeOfSupplyCode = rawBuyerGstin.slice(0, 2);
    posSource = 'buyer_gstin';
  }

  let posMissingReason = null;
  let usedLegacyStorePosFallback = false;

  if (!placeOfSupplyCode && buyerRegistered === false) {
    if (hasIgstOnLines) {
      posMissingReason = 'MISSING_INTERSTATE_POS';
    } else if ((hasIntraTaxOnLines || hasAnyPositiveTaxOnLines) && supplierStateCode) {
      // Legacy positive-tax invoice without explicit POS header snapshot and no IGST
      placeOfSupplyCode = supplierStateCode;
      posSource = 'legacy_store_fallback';
      usedLegacyStorePosFallback = true;
    } else {
      posMissingReason = supplierStateCode ? 'MISSING_ZERO_RATE_POS' : 'MISSING_POS_AND_STORE_STATE';
    }
  }

  const placeOfSupply = formatPlaceOfSupply(placeOfSupplyCode);
  let isInterState = null;
  if (typeof doc.isInterState === 'boolean') {
    isInterState = doc.isInterState;
  } else if (supplierStateCode && placeOfSupplyCode) {
    isInterState = supplierStateCode !== placeOfSupplyCode;
  } else if (hasIgstOnLines) {
    isInterState = true;
  } else if (hasIntraTaxOnLines) {
    isInterState = false;
  }

  let taxPosMismatch = false;
  if (isInterState === true && hasIntraTaxOnLines) {
    taxPosMismatch = true;
  } else if (isInterState === false && hasIgstOnLines) {
    taxPosMismatch = true;
  }

  const receiverName = String(
    doc.customer?.businessName || doc.customer?.name || doc.walkIn?.name || ''
  ).trim();

  return {
    rawBuyerGstin,
    buyerGstinValid,
    invalidBuyerGstin,
    buyerRegistered,
    receiverName,
    supplierGstinPresent: Boolean(effectiveSupplierGstin),
    supplierGstinValid,
    supplierStateCode,
    placeOfSupplyCode,
    placeOfSupply,
    posSource,
    posMissingReason,
    usedLegacyStorePosFallback,
    isInterState,
    taxPosMismatch,
  };
}

/**
 * Resolves a single posted invoice or note line strictly from its immutable snapshot fields
 * (NEVER falls back to live Item master fields).
 */
function resolveImmutableLine(line, netPaise, headerCtx) {
  const rawRate = toFiniteNumberStrict(line?.taxRatePercent);
  const validRate = rawRate !== null && rawRate >= 0 && rawRate <= 100 ? rawRate : null;

  const storedTaxable = toFiniteNumberStrict(line?.taxablePaise);
  const storedTax = toFiniteNumberStrict(line?.taxPaise);
  const storedCgst = toFiniteNumberStrict(line?.cgstPaise);
  const storedSgst = toFiniteNumberStrict(line?.sgstPaise);
  const storedIgst = toFiniteNumberStrict(line?.igstPaise);

  let taxablePaise = netPaise;
  let taxPaise = 0;
  let taxResolved = false;
  let taxDiscrepancyPaise = 0;

  const hasStoredPair =
    storedTaxable !== null && storedTax !== null && storedTaxable >= 0 && storedTax >= 0;

  if (hasStoredPair) {
    const txb = Math.round(storedTaxable);
    const tx = Math.round(storedTax);
    if (txb + tx === netPaise) {
      taxablePaise = txb;
      taxPaise = tx;
      taxResolved = true;
    } else if (
      txb === 0 &&
      tx === 0 &&
      validRate !== null &&
      validRate > 0 &&
      netPaise > 0
    ) {
      // Legacy/test line left default 0 taxable/tax alongside explicit >0 taxRatePercent
      taxablePaise = Math.round((netPaise * 100) / (100 + validRate));
      taxPaise = netPaise - taxablePaise;
      taxResolved = true;
    } else {
      taxDiscrepancyPaise = txb + tx - netPaise;
    }
  } else if (validRate !== null) {
    if (validRate === 0) {
      taxablePaise = netPaise;
      taxPaise = 0;
      taxResolved = true;
    } else {
      taxablePaise = Math.round((netPaise * 100) / (100 + validRate));
      taxPaise = netPaise - taxablePaise;
      taxResolved = true;
    }
  }

  let cgstPaise = 0;
  let sgstPaise = 0;
  let igstPaise = 0;
  if (taxResolved) {
    const splitSum =
      storedCgst !== null && storedSgst !== null && storedIgst !== null
        ? Math.round(storedCgst) + Math.round(storedSgst) + Math.round(storedIgst)
        : null;
    if (splitSum === taxPaise) {
      cgstPaise = Math.round(storedCgst);
      sgstPaise = Math.round(storedSgst);
      igstPaise = Math.round(storedIgst);
    } else if (headerCtx.isInterState === true) {
      igstPaise = taxPaise;
    } else {
      cgstPaise = Math.floor(taxPaise / 2);
      sgstPaise = taxPaise - cgstPaise;
    }
  }

  const rawSupply = line?.supplyType ? String(line.supplyType).trim().toLowerCase() : '';
  const explicitSupplyType = GST_SUPPLY_TYPES.includes(rawSupply) ? rawSupply : null;

  let effectiveSupplyType = explicitSupplyType;
  let unresolvedReason = null;

  if (!taxResolved) {
    unresolvedReason = taxDiscrepancyPaise !== 0 ? 'TAX_DISCREPANCY' : 'MISSING_TAX_RATE';
  } else if (validRate === null && !explicitSupplyType) {
    unresolvedReason = 'MISSING_TAX_RATE';
  } else if (
    explicitSupplyType &&
    ['nil_rated', 'exempt', 'non_gst'].includes(explicitSupplyType)
  ) {
    if ((validRate !== null && validRate > 0) || taxPaise > 0) {
      unresolvedReason = 'CONFLICTING_SUPPLY_TYPE_AND_RATE';
      effectiveSupplyType = null;
    }
  } else if (!explicitSupplyType) {
    if (validRate !== null && validRate > 0) {
      effectiveSupplyType = 'taxable';
    } else {
      // Never infer nil-rated/exempt/non-GST/0%-taxable from 0% alone
      unresolvedReason = 'UNCLASSIFIED_ZERO_RATE';
    }
  }

  const hsnCode = String(line?.hsnCode ?? '').trim();
  const uqc = resolveGstUqc(line?.uqc || line?.unitLabel || '');
  const description = String(line?.itemName || '').trim();
  const qtyNum = Number(line?.quantityBase ?? line?.quantity ?? 0);
  const milliQty = Number.isFinite(qtyNum) ? Math.round(qtyNum * 1000) : 0;

  return {
    taxRatePercent: validRate,
    taxablePaise: taxResolved ? taxablePaise : netPaise,
    taxPaise: taxResolved ? taxPaise : 0,
    cgstPaise,
    sgstPaise,
    igstPaise,
    netPaise,
    taxResolved,
    taxDiscrepancyPaise,
    explicitSupplyType,
    effectiveSupplyType,
    unresolvedReason,
    hsnCode,
    uqc,
    description,
    milliQty,
  };
}

function parseSerialToken(rawNumber) {
  const numStr = String(rawNumber || '').trim();
  if (!numStr) return null;
  const match = /^(.*?)(\d+)$/.exec(numStr);
  if (!match) {
    return { unparsed: true, raw: numStr, seriesKey: `UNPARSED::${numStr}`, prefix: numStr, padWidth: 0, seq: null };
  }
  const prefix = match[1];
  const digits = match[2];
  return {
    unparsed: false,
    raw: numStr,
    seriesKey: `${prefix}::${digits.length}`,
    prefix,
    padWidth: digits.length,
    seq: Number(digits),
  };
}

function buildDocsRangesForNature(docs, natureLabel) {
  const seriesMap = new Map();
  const unparsedDocs = [];
  const gaps = [];
  const duplicateNumbers = [];

  const seenNums = new Set();
  for (const doc of docs) {
    const rawNum = String(doc.docNumber || '').trim();
    if (!rawNum) continue;
    if (seenNums.has(rawNum)) {
      duplicateNumbers.push(rawNum);
      continue;
    }
    seenNums.add(rawNum);

    const parsed = parseSerialToken(rawNum);
    if (!parsed || parsed.unparsed || !Number.isSafeInteger(parsed.seq)) {
      unparsedDocs.push({ rawNum, isCancelled: Boolean(doc.isCancelled) });
      continue;
    }

    const existing = seriesMap.get(parsed.seriesKey) || [];
    existing.push({ ...parsed, isCancelled: Boolean(doc.isCancelled) });
    seriesMap.set(parsed.seriesKey, existing);
  }

  const rows = [];
  const seriesList = [...seriesMap.values()].sort(
    (a, b) => a[0].prefix.localeCompare(b[0].prefix) || a[0].padWidth - b[0].padWidth
  );

  for (const entries of seriesList) {
    entries.sort((a, b) => a.seq - b.seq);
    let runStart = entries[0];
    let runEnd = entries[0];
    let runTotal = 1;
    let runCancelled = entries[0].isCancelled ? 1 : 0;

    for (let i = 1; i < entries.length; i += 1) {
      const curr = entries[i];
      if (curr.seq === runEnd.seq + 1) {
        runEnd = curr;
        runTotal += 1;
        if (curr.isCancelled) runCancelled += 1;
      } else {
        rows.push([
          natureLabel,
          runStart.raw,
          runEnd.raw,
          runTotal,
          runCancelled,
        ]);

        const missingCount = curr.seq - runEnd.seq - 1;
        if (missingCount > 0) {
          const sampleMissing = [];
          const cap = Math.min(missingCount, 5);
          for (let offset = 1; offset <= cap; offset += 1) {
            sampleMissing.push(
              `${runEnd.prefix}${String(runEnd.seq + offset).padStart(runEnd.padWidth, '0')}`
            );
          }
          gaps.push({
            nature: natureLabel,
            seriesPrefix: runEnd.prefix,
            afterNumber: runEnd.raw,
            beforeNumber: curr.raw,
            missingCount,
            sampleMissing,
          });
        }

        runStart = curr;
        runEnd = curr;
        runTotal = 1;
        runCancelled = curr.isCancelled ? 1 : 0;
      }
    }

    rows.push([
      natureLabel,
      runStart.raw,
      runEnd.raw,
      runTotal,
      runCancelled,
    ]);
  }

  for (const u of unparsedDocs.sort((a, b) => a.rawNum.localeCompare(b.rawNum))) {
    rows.push([natureLabel, u.rawNum, u.rawNum, 1, u.isCancelled ? 1 : 0]);
  }

  return {
    rows,
    seriesCount: seriesList.length + (unparsedDocs.length > 0 ? 1 : 0),
    gaps,
    unparsedCount: unparsedDocs.length,
    duplicateNumbers: [...new Set(duplicateNumbers)],
  };
}

function createEmptyTable8Bucket() {
  return { nilRatedPaise: 0, exemptPaise: 0, nonGstPaise: 0, totalPaise: 0 };
}

function addToTable8Bucket(table8, bucketKey, supplyType, netPaise) {
  const b = table8[bucketKey];
  if (!b) return;
  if (supplyType === 'nil_rated') b.nilRatedPaise += netPaise;
  else if (supplyType === 'exempt') b.exemptPaise += netPaise;
  else if (supplyType === 'non_gst') b.nonGstPaise += netPaise;
  b.totalPaise += netPaise;
  table8.totalNetPaise += netPaise;
}

function addIssueTracker(map, key, invoiceRef, netPaise) {
  let entry = map.get(key);
  if (!entry) {
    entry = { lineCount: 0, netPaise: 0, invoiceRefsMap: new Map() };
    map.set(key, entry);
  }
  entry.lineCount += 1;
  entry.netPaise += netPaise;
  if (invoiceRef) {
    const idKey = String(invoiceRef.invoiceId || invoiceRef.invoiceNumber || '');
    const existing = entry.invoiceRefsMap.get(idKey) || {
      invoiceId: invoiceRef.invoiceId || null,
      invoiceNumber: invoiceRef.invoiceNumber || '',
      postingDate: invoiceRef.postingDate || null,
      lineCount: 0,
      netPaise: 0,
    };
    existing.lineCount += 1;
    existing.netPaise += netPaise;
    entry.invoiceRefsMap.set(idKey, existing);
  }
}

function finalizeTracker(entry) {
  if (!entry) {
    return { lineCount: 0, invoiceCount: 0, netPaise: 0, invoiceRefs: [] };
  }
  const refs = [...entry.invoiceRefsMap.values()].sort((a, b) =>
    String(a.invoiceNumber || '').localeCompare(String(b.invoiceNumber || ''), undefined, {
      numeric: true,
    })
  );
  return {
    lineCount: entry.lineCount,
    invoiceCount: refs.length,
    netPaise: entry.netPaise,
    invoiceRefs: refs,
  };
}

function resolveNoteTypeCode(note) {
  const raw = String(note?.noteType || note?.type || '').trim().toUpperCase();
  if (raw === 'C' || raw === 'CN' || raw === 'CREDIT' || raw === 'CREDIT_NOTE') return 'C';
  if (raw === 'D' || raw === 'DN' || raw === 'DEBIT' || raw === 'DEBIT_NOTE') return 'D';
  return null;
}

/**
 * Authoritative GSTR-1 / Tax period analyzer.
 * Evaluates immutable invoice & note snapshots, reconciles all sales once in integer paise,
 * enforces Table 12 B2B/B2C & AATO rules, separates Table 8 / unresolved / B2CL / B2CS / B2B,
 * and computes per-section filing eligibility without live master fallbacks.
 */
export function analyzeTaxPeriod({
  month,
  invoices = [],
  notes = null,
  originalInvoices = [],
  store = {},
  timezone = 'Asia/Kolkata',
} = {}) {
  const tz = timezone || store?.timezone || 'Asia/Kolkata';
  const window = resolveMonthWindow(month, tz);
  const startMs = window.startUtc.getTime();
  const endMs = window.endExclusiveUtc.getTime();
  const b2clThresholdPaise = getB2clThresholdPaise(window.month);
  const splitTable12 = requiresSplitTable12Hsn(window.month);

  const rawTier = store?.gstCompliance?.precedingFyTurnoverTier ?? null;
  const turnoverTier = TURNOVER_TIERS.includes(rawTier) ? rawTier : null;
  const storeGstin = String(store?.gstin || '').trim().toUpperCase();
  const storeGstinValid = storeGstin ? isValidNonEmptyGstin(storeGstin) : false;
  const storeStateCode =
    resolveGstStateCode(storeGstin) || resolveGstStateCode(store?.address?.state);

  // Deduplicate and enforce exact calendar month [startUtc, endExclusiveUtc) boundary
  const dedupedAll = dedupeDocsByIdentity(invoices, 'invoiceNumber');
  const monthInvoices = dedupedAll.unique.filter((inv) => {
    const ms = new Date(inv.postingDate).getTime();
    return Number.isFinite(ms) && ms >= startMs && ms < endMs;
  });

  const postedInvoices = monthInvoices.filter((inv) => inv.status === 'posted');
  const cancelledInvoices = monthInvoices.filter((inv) => inv.status === 'cancelled');
  const otherStatusInvoices = monthInvoices.filter(
    (inv) => inv.status !== 'posted' && inv.status !== 'cancelled'
  );

  // Build lookup of original invoices (only for note buyer/POS metadata if linked)
  const originalInvoiceById = new Map();
  const originalInvoiceByNumber = new Map();
  for (const inv of [...dedupedAll.unique, ...(originalInvoices || [])]) {
    if (!inv) continue;
    if (inv._id) originalInvoiceById.set(String(inv._id), inv);
    if (inv.invoiceNumber) originalInvoiceByNumber.set(String(inv.invoiceNumber), inv);
  }

  // Output row collections
  const b2bRows = [];
  const b2csMap = new Map();
  const hsnB2bMap = new Map();
  const hsnB2cMap = new Map();
  const rateSummaryMap = new Map();

  // Reconciliation accumulators (strict integer paise, before adjustments)
  let totalLines = 0;
  let totalBilledPaise = 0;
  let totalRoundOffPaise = 0;
  let totalDiscountPaise = 0;
  let netSalesExGstPaise = 0;
  let taxTotalPaise = 0;
  let cgstTotalPaise = 0;
  let sgstTotalPaise = 0;
  let igstTotalPaise = 0;

  let b2bTaxableNetPaise = 0;
  let b2bTaxPaise = 0;
  let b2bInvoiceCount = 0;

  let b2csTaxableNetBeforeAdjPaise = 0;
  let b2csTaxBeforeAdjPaise = 0;

  let b2clUnsupportedNetPaise = 0;
  let b2clUnsupportedTaxPaise = 0;
  let b2clUnsupportedCount = 0;

  const table8 = {
    totalNetPaise: 0,
    registeredIntra: createEmptyTable8Bucket(),
    registeredInter: createEmptyTable8Bucket(),
    unregisteredIntra: createEmptyTable8Bucket(),
    unregisteredInter: createEmptyTable8Bucket(),
  };

  let unresolvedNetPaise = 0;
  let unresolvedTaxPaise = 0;
  let unresolvedLineCount = 0;

  let invoiceTotalDiscrepancyCount = 0;
  let invoiceTotalDiscrepancyPaise = 0;

  // Diagnostic trackers (with authorised invoice references)
  const issueTrackers = new Map();
  let legacyStorePosFallbackCount = 0;
  let missingHsnLineCount = 0;
  let missingTurnoverEvidence4DigitCount = 0;
  let nonGstExcludedFromHsnCount = 0;

  for (const inv of postedInvoices) {
    const lines = Array.isArray(inv.lines) ? inv.lines : [];
    const { subtotalPaise, effectiveDiscount, lineNetList } = allocateLineNetPaise(
      lines,
      inv.totals?.discountPaise ?? 0
    );

    const invRoundOffPaise = Math.round(Number(inv.totals?.roundOffPaise ?? 0));
    const expectedInvTotalPaise = subtotalPaise - effectiveDiscount + invRoundOffPaise;
    const invTotalPaise =
      inv.totals?.totalPaise != null && Number.isFinite(Number(inv.totals.totalPaise))
        ? Math.round(Number(inv.totals.totalPaise))
        : expectedInvTotalPaise;

    if (invTotalPaise !== expectedInvTotalPaise) {
      invoiceTotalDiscrepancyCount += 1;
      invoiceTotalDiscrepancyPaise += invTotalPaise - expectedInvTotalPaise;
    }

    totalBilledPaise += invTotalPaise;
    totalRoundOffPaise += invRoundOffPaise;
    totalDiscountPaise += effectiveDiscount;

    const invRef = {
      invoiceId: inv._id ? String(inv._id) : null,
      invoiceNumber: inv.invoiceNumber || '',
      postingDate: inv.postingDate || null,
    };

    const headerCtx = resolveDocumentHeaderTaxContext(inv, store);
    if (headerCtx.usedLegacyStorePosFallback) {
      legacyStorePosFallbackCount += 1;
    }

    const invIdStr = String(inv._id || inv.invoiceNumber || Math.random());

    // B2CL classification check for unregistered inter-state invoice > period threshold
    const isUnregInterState =
      headerCtx.buyerRegistered === false &&
      headerCtx.isInterState === true &&
      !headerCtx.posMissingReason;
    const isInvoiceB2cl = isUnregInterState && invTotalPaise > b2clThresholdPaise;
    if (isInvoiceB2cl) {
      b2clUnsupportedCount += 1;
    }

    const invB2bBuckets = new Map();
    let invHasB2bLine = false;

    for (let idx = 0; idx < lines.length; idx += 1) {
      totalLines += 1;
      const line = lines[idx];
      const netPaise = lineNetList[idx] ?? 0;
      const resolved = resolveImmutableLine(line, netPaise, headerCtx);

      netSalesExGstPaise += resolved.taxablePaise;
      taxTotalPaise += resolved.taxPaise;
      cgstTotalPaise += resolved.cgstPaise;
      sgstTotalPaise += resolved.sgstPaise;
      igstTotalPaise += resolved.igstPaise;

      // Internal TAX_SUMMARY accumulation (retains all posted lines)
      const rateBucketKey =
        resolved.taxRatePercent !== null ? String(resolved.taxRatePercent) : 'MISSING';
      const taxEntry = rateSummaryMap.get(rateBucketKey) || {
        rateLabel: resolved.taxRatePercent !== null ? resolved.taxRatePercent : 'Unresolved',
        sortKey: resolved.taxRatePercent !== null ? resolved.taxRatePercent : 999,
        invoiceIds: new Set(),
        lineItems: 0,
        taxablePaise: 0,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 0,
        taxPaise: 0,
        grossPaise: 0,
      };
      taxEntry.invoiceIds.add(invIdStr);
      taxEntry.lineItems += 1;
      taxEntry.taxablePaise += resolved.taxablePaise;
      taxEntry.cgstPaise += resolved.cgstPaise;
      taxEntry.sgstPaise += resolved.sgstPaise;
      taxEntry.igstPaise += resolved.igstPaise;
      taxEntry.taxPaise += resolved.taxPaise;
      taxEntry.grossPaise += resolved.netPaise;
      rateSummaryMap.set(rateBucketKey, taxEntry);

      // Header-level blockers impacting GST classification
      let classificationError = resolved.unresolvedReason;
      if (!classificationError) {
        if (headerCtx.invalidBuyerGstin) {
          classificationError = 'INVALID_BUYER_GSTIN';
        } else if (headerCtx.buyerRegistered === false && headerCtx.posMissingReason) {
          classificationError = headerCtx.posMissingReason;
        } else if (headerCtx.buyerRegistered === true && !headerCtx.placeOfSupply) {
          classificationError = 'MISSING_BUYER_POS';
        } else if (headerCtx.taxPosMismatch) {
          classificationError = 'GST_TYPE_POS_MISMATCH';
        }
      }

      if (classificationError) {
        unresolvedLineCount += 1;
        unresolvedNetPaise += resolved.taxablePaise;
        unresolvedTaxPaise += resolved.taxPaise;
        const errScope =
          headerCtx.buyerRegistered === true
            ? 'B2B'
            : headerCtx.invalidBuyerGstin
              ? 'INVALID_REG'
              : 'B2C';
        addIssueTracker(issueTrackers, classificationError, invRef, resolved.taxablePaise);
        addIssueTracker(
          issueTrackers,
          `${classificationError}:${errScope}`,
          invRef,
          resolved.taxablePaise
        );
        continue;
      }

      // Check Table 8 (confirmed nil_rated, exempt, non_gst)
      if (['nil_rated', 'exempt', 'non_gst'].includes(resolved.effectiveSupplyType)) {
        const regPrefix = headerCtx.buyerRegistered ? 'registered' : 'unregistered';
        const stateSuffix = headerCtx.isInterState ? 'Inter' : 'Intra';
        addToTable8Bucket(
          table8,
          `${regPrefix}${stateSuffix}`,
          resolved.effectiveSupplyType,
          resolved.netPaise
        );

        if (resolved.effectiveSupplyType === 'non_gst') {
          nonGstExcludedFromHsnCount += 1;
          continue; // Non-GST excluded from GST Table 12 HSN
        }
      } else if (headerCtx.buyerRegistered) {
        // Taxable B2B
        invHasB2bLine = true;
        b2bTaxableNetPaise += resolved.taxablePaise;
        b2bTaxPaise += resolved.taxPaise;

        if (!headerCtx.supplierGstinValid) {
          addIssueTracker(issueTrackers, 'MISSING_OR_INVALID_SUPPLIER_GSTIN_B2B', invRef, resolved.taxablePaise);
        }

        const rBucket = invB2bBuckets.get(resolved.taxRatePercent) || {
          ratePercent: resolved.taxRatePercent,
          taxablePaise: 0,
        };
        rBucket.taxablePaise += resolved.taxablePaise;
        invB2bBuckets.set(resolved.taxRatePercent, rBucket);
      } else if (isInvoiceB2cl) {
        // Taxable Inter-state Unregistered > threshold -> Unsupported B2CL (flagged separately, excluded from B2CS)
        b2clUnsupportedNetPaise += resolved.taxablePaise;
        b2clUnsupportedTaxPaise += resolved.taxPaise;
        addIssueTracker(issueTrackers, 'UNSUPPORTED_B2CL', invRef, resolved.taxablePaise);
      } else {
        // Taxable B2CS
        b2csTaxableNetBeforeAdjPaise += resolved.taxablePaise;
        b2csTaxBeforeAdjPaise += resolved.taxPaise;

        if (!headerCtx.supplierGstinValid) {
          addIssueTracker(issueTrackers, 'MISSING_OR_INVALID_SUPPLIER_GSTIN_B2CS', invRef, resolved.taxablePaise);
        }

        const b2csKey = `${headerCtx.placeOfSupply}::${resolved.taxRatePercent}`;
        const b2csEntry = b2csMap.get(b2csKey) || {
          placeOfSupply: headerCtx.placeOfSupply,
          ratePercent: resolved.taxRatePercent,
          taxablePaise: 0,
        };
        b2csEntry.taxablePaise += resolved.taxablePaise;
        b2csMap.set(b2csKey, b2csEntry);
      }

      // Table 12 HSN Evaluation (B2B vs B2C separated; never guess HSN or emit 'N/A')
      const supplyCat = headerCtx.buyerRegistered ? 'B2B' : 'B2C';
      const hsnCheck = checkHsnTurnoverCompliance({
        hsn: resolved.hsnCode,
        turnoverTier,
        supplyCategory: supplyCat,
      });

      if (!hsnCheck.compliant) {
        if (['MISSING_HSN', 'INVALID_HSN_FORMAT', 'INVALID_HSN_LENGTH'].includes(hsnCheck.code)) {
          missingHsnLineCount += 1;
        }
        if (hsnCheck.code === 'UNCONFIRMED_TURNOVER_FOR_4_DIGIT_HSN') {
          missingTurnoverEvidence4DigitCount += 1;
          addIssueTracker(issueTrackers, `UNCONFIRMED_TURNOVER_4DIGIT:${supplyCat}`, invRef, resolved.taxablePaise);
        } else {
          addIssueTracker(issueTrackers, `${hsnCheck.code}:${supplyCat}`, invRef, resolved.taxablePaise);
        }
      } else if (hsnCheck.missingTurnoverEvidence) {
        if (hsnCheck.code === 'UNCONFIRMED_TURNOVER_FOR_4_DIGIT_HSN') {
          missingTurnoverEvidence4DigitCount += 1;
          addIssueTracker(issueTrackers, `UNCONFIRMED_TURNOVER_4DIGIT:${supplyCat}`, invRef, resolved.taxablePaise);
        }
      }

      if (!resolved.uqc) {
        addIssueTracker(issueTrackers, `MISSING_UQC:${supplyCat}`, invRef, resolved.taxablePaise);
      }
      if (!resolved.description) {
        addIssueTracker(issueTrackers, `MISSING_DESCRIPTION:${supplyCat}`, invRef, resolved.taxablePaise);
      }

      if (!hsnCheck.blocking && resolved.uqc && resolved.description) {
        const targetMap = supplyCat === 'B2B' ? hsnB2bMap : hsnB2cMap;
        const hsnKey = `${resolved.hsnCode}::${resolved.uqc}::${resolved.taxRatePercent}`;
        const hsnBucket = targetMap.get(hsnKey) || {
          hsnCode: resolved.hsnCode,
          description: resolved.description,
          uqc: resolved.uqc,
          ratePercent: resolved.taxRatePercent,
          milliQty: 0,
          totalPaise: 0,
          taxablePaise: 0,
          igstPaise: 0,
          cgstPaise: 0,
          sgstPaise: 0,
        };
        if (resolved.description.localeCompare(hsnBucket.description) < 0) {
          hsnBucket.description = resolved.description;
        }
        hsnBucket.milliQty += resolved.milliQty;
        hsnBucket.totalPaise += resolved.netPaise;
        hsnBucket.taxablePaise += resolved.taxablePaise;
        hsnBucket.igstPaise += resolved.igstPaise;
        hsnBucket.cgstPaise += resolved.cgstPaise;
        hsnBucket.sgstPaise += resolved.sgstPaise;
        targetMap.set(hsnKey, hsnBucket);
      }
    }

    if (invHasB2bLine && !headerCtx.invalidBuyerGstin) {
      b2bInvoiceCount += 1;
      const byRate = [...invB2bBuckets.values()].sort((a, b) => a.ratePercent - b.ratePercent);
      for (const bucket of byRate) {
        b2bRows.push([
          headerCtx.rawBuyerGstin,
          headerCtx.receiverName,
          inv.invoiceNumber,
          formatGstrDate(inv.postingDate, tz),
          formatPaiseDecimal(invTotalPaise),
          headerCtx.placeOfSupply,
          'N',
          '',
          'Regular',
          '',
          bucket.ratePercent,
          formatPaiseDecimal(bucket.taxablePaise),
          '0.00',
        ]);
      }
    }
  }

  // Process Credit / Debit Notes (NEVER synthesized from cancelled invoices)
  const noteSourceSupported = Array.isArray(notes);
  const cdnRows = [];
  const monthNotesForDocs = [];
  let eligibleNoteCount = 0;
  let b2csAdjustmentNetPaise = 0;
  let b2csAdjustmentTaxPaise = 0;
  let b2bAdjustmentNetPaise = 0;
  let b2bAdjustmentTaxPaise = 0;

  if (noteSourceSupported) {
    const dedupedNotes = dedupeDocsByIdentity(notes, 'noteNumber');
    for (const note of dedupedNotes.unique) {
      const noteStatus = String(note.status || '').trim().toLowerCase();
      if (noteStatus === 'draft' || noteStatus === 'void') continue;

      const rawIssueDate = note.issueDate || note.noteDate || null;
      if (!rawIssueDate) {
        if (noteStatus === 'issued' || noteStatus === 'posted') {
          addIssueTracker(
            issueTrackers,
            'MISSING_NOTE_ISSUE_DATE',
            { invoiceNumber: note.noteNumber || 'UNKNOWN_NOTE' },
            0
          );
        }
        continue;
      }

      const issueMs = new Date(rawIssueDate).getTime();
      if (!Number.isFinite(issueMs)) {
        addIssueTracker(
          issueTrackers,
          'MISSING_NOTE_ISSUE_DATE',
          { invoiceNumber: note.noteNumber || 'UNKNOWN_NOTE' },
          0
        );
        continue;
      }

      // Enforce note issueDate within selected calendar month
      if (issueMs < startMs || issueMs >= endMs) {
        continue;
      }

      const noteTypeCode = resolveNoteTypeCode(note);
      const noteNumber = String(note.noteNumber || '').trim();
      const isCancelledNote = noteStatus === 'cancelled';

      if (noteNumber && noteTypeCode) {
        monthNotesForDocs.push({
          docNumber: noteNumber,
          noteTypeCode,
          isCancelled: isCancelledNote,
        });
      }

      if (isCancelledNote || !['issued', 'posted'].includes(noteStatus)) {
        continue;
      }

      if (!noteNumber || !noteTypeCode) {
        addIssueTracker(
          issueTrackers,
          'INVALID_NOTE_METADATA',
          { invoiceNumber: noteNumber || 'UNKNOWN_NOTE' },
          0
        );
        continue;
      }

      const signMultiplier = noteTypeCode === 'C' ? -1 : 1;
      eligibleNoteCount += 1;

      const origInv =
        (note.originalInvoiceId && originalInvoiceById.get(String(note.originalInvoiceId))) ||
        (note.originalInvoiceNumber &&
          originalInvoiceByNumber.get(String(note.originalInvoiceNumber))) ||
        note.originalInvoice ||
        null;

      // Inherit ONLY registration/POS/threshold metadata from original invoice when absent on note
      // (NEVER original invoice postingDate or updatedAt as note issue date)
      const noteWithMeta = {
        ...note,
        customer: note.customer || origInv?.customer || null,
        walkIn: note.walkIn || origInv?.walkIn || null,
        buyerRegistered:
          typeof note.buyerRegistered === 'boolean'
            ? note.buyerRegistered
            : origInv?.buyerRegistered,
        supplierGstin: note.supplierGstin || origInv?.supplierGstin,
        supplierStateCode: note.supplierStateCode || origInv?.supplierStateCode,
        placeOfSupplyCode: note.placeOfSupplyCode || origInv?.placeOfSupplyCode,
        placeOfSupply: note.placeOfSupply || origInv?.placeOfSupply,
        isInterState:
          typeof note.isInterState === 'boolean' ? note.isInterState : origInv?.isInterState,
      };

      const noteCtx = resolveDocumentHeaderTaxContext(noteWithMeta, store);
      if (noteCtx.invalidBuyerGstin || !noteCtx.placeOfSupply) {
        addIssueTracker(
          issueTrackers,
          'NOTE_MISSING_REGISTRATION_OR_POS',
          { invoiceNumber: noteNumber },
          0
        );
        continue;
      }

      const origMonthStr = origInv?.postingDate
        ? formatStoreDate(origInv.postingDate, tz)?.slice(0, 7)
        : window.month;
      const origB2clThreshold = getB2clThresholdPaise(origMonthStr || window.month);
      const origTotalPaise = Math.round(
        Number(origInv?.totals?.totalPaise ?? note.originalInvoiceTotalPaise ?? 0)
      );
      const isNoteB2cl =
        Boolean(note.isB2cl) ||
        (noteCtx.buyerRegistered === false &&
          noteCtx.isInterState === true &&
          origTotalPaise > origB2clThreshold);

      if (isNoteB2cl) {
        addIssueTracker(
          issueTrackers,
          'CDNUR_UNSUPPORTED',
          { invoiceNumber: noteNumber },
          0
        );
        continue;
      }

      const noteLines = Array.isArray(note.lines) ? note.lines : [];
      const { subtotalPaise, effectiveDiscount, lineNetList } = allocateLineNetPaise(
        noteLines,
        note.totals?.discountPaise ?? 0
      );
      const noteRoundOff = Math.round(Number(note.totals?.roundOffPaise ?? 0));
      const expectedNoteTotal = subtotalPaise - effectiveDiscount + noteRoundOff;
      const noteTotalPaise =
        note.totals?.totalPaise != null && Number.isFinite(Number(note.totals.totalPaise))
          ? Math.round(Number(note.totals.totalPaise))
          : expectedNoteTotal;

      const noteRateBuckets = new Map();
      for (let i = 0; i < noteLines.length; i += 1) {
        const netPaise = lineNetList[i] ?? 0;
        const resolved = resolveImmutableLine(noteLines[i], netPaise, noteCtx);
        if (resolved.unresolvedReason) {
          addIssueTracker(
            issueTrackers,
            noteCtx.buyerRegistered ? 'NOTE_UNRESOLVED_TAX_B2B' : 'NOTE_UNRESOLVED_TAX_B2CS',
            { invoiceNumber: noteNumber },
            resolved.taxablePaise
          );
          continue;
        }
        if (resolved.effectiveSupplyType !== 'taxable') {
          continue;
        }

        if (noteCtx.buyerRegistered) {
          b2bAdjustmentNetPaise += signMultiplier * resolved.taxablePaise;
          b2bAdjustmentTaxPaise += signMultiplier * resolved.taxPaise;

          const rb = noteRateBuckets.get(resolved.taxRatePercent) || {
            ratePercent: resolved.taxRatePercent,
            taxablePaise: 0,
          };
          rb.taxablePaise += resolved.taxablePaise;
          noteRateBuckets.set(resolved.taxRatePercent, rb);
        } else {
          // B2CS unregistered adjustment: net ONCE inside B2CS Table 7
          b2csAdjustmentNetPaise += signMultiplier * resolved.taxablePaise;
          b2csAdjustmentTaxPaise += signMultiplier * resolved.taxPaise;

          const b2csKey = `${noteCtx.placeOfSupply}::${resolved.taxRatePercent}`;
          const b2csEntry = b2csMap.get(b2csKey) || {
            placeOfSupply: noteCtx.placeOfSupply,
            ratePercent: resolved.taxRatePercent,
            taxablePaise: 0,
            hadAdjustment: false,
          };
          b2csEntry.taxablePaise += signMultiplier * resolved.taxablePaise;
          b2csEntry.hadAdjustment = true;
          b2csMap.set(b2csKey, b2csEntry);
        }

        // Reflect issued note in Table 12 HSN summary if HSN metadata exists
        const supplyCat = noteCtx.buyerRegistered ? 'B2B' : 'B2C';
        const hsnCheck = checkHsnTurnoverCompliance({
          hsn: resolved.hsnCode,
          turnoverTier,
          supplyCategory: supplyCat,
        });
        if (!hsnCheck.compliant) {
          addIssueTracker(
            issueTrackers,
            `${hsnCheck.code}:${supplyCat}`,
            { invoiceNumber: noteNumber },
            resolved.taxablePaise
          );
        } else if (resolved.uqc && resolved.description) {
          const targetMap = supplyCat === 'B2B' ? hsnB2bMap : hsnB2cMap;
          const hsnKey = `${resolved.hsnCode}::${resolved.uqc}::${resolved.taxRatePercent}`;
          const hsnBucket = targetMap.get(hsnKey) || {
            hsnCode: resolved.hsnCode,
            description: resolved.description,
            uqc: resolved.uqc,
            ratePercent: resolved.taxRatePercent,
            milliQty: 0,
            totalPaise: 0,
            taxablePaise: 0,
            igstPaise: 0,
            cgstPaise: 0,
            sgstPaise: 0,
          };
          hsnBucket.milliQty += signMultiplier * resolved.milliQty;
          hsnBucket.totalPaise += signMultiplier * resolved.netPaise;
          hsnBucket.taxablePaise += signMultiplier * resolved.taxablePaise;
          hsnBucket.igstPaise += signMultiplier * resolved.igstPaise;
          hsnBucket.cgstPaise += signMultiplier * resolved.cgstPaise;
          hsnBucket.sgstPaise += signMultiplier * resolved.sgstPaise;
          targetMap.set(hsnKey, hsnBucket);
        }
      }

      if (noteCtx.buyerRegistered) {
        const sortedRates = [...noteRateBuckets.values()].sort(
          (a, b) => a.ratePercent - b.ratePercent
        );
        for (const rb of sortedRates) {
          cdnRows.push([
            noteCtx.rawBuyerGstin,
            noteCtx.receiverName || 'Registered Buyer',
            noteNumber,
            formatGstrDate(rawIssueDate, tz),
            noteTypeCode,
            noteCtx.placeOfSupply,
            'N',
            note.noteSupplyType || 'Regular B2B',
            formatPaiseDecimal(noteTotalPaise),
            '',
            rb.ratePercent,
            formatPaiseDecimal(rb.taxablePaise),
            '0.00',
          ]);
        }
      }
    }
  }

  // Finalize B2CS rows (after once-applied note adjustments)
  const b2csRows = [...b2csMap.values()]
    .filter((entry) => entry.taxablePaise !== 0 || entry.hadAdjustment)
    .filter((entry) => entry.taxablePaise !== 0)
    .sort(
      (a, b) =>
        a.placeOfSupply.localeCompare(b.placeOfSupply) || a.ratePercent - b.ratePercent
    )
    .map((entry) => [
      'OE',
      entry.placeOfSupply,
      '',
      entry.ratePercent,
      formatPaiseDecimal(entry.taxablePaise),
      '0.00',
      '',
    ]);

  const negativeB2csBuckets = [...b2csMap.values()].filter((e) => e.taxablePaise < 0);

  // Format Table 12 HSN rows (B2B and B2C separated)
  const formatHsnEntries = (map) =>
    [...map.values()]
      .sort(
        (a, b) =>
          a.hsnCode.localeCompare(b.hsnCode) ||
          a.ratePercent - b.ratePercent ||
          a.uqc.localeCompare(b.uqc) ||
          a.description.localeCompare(b.description)
      )
      .map((entry) => [
        entry.hsnCode,
        entry.description,
        entry.uqc,
        Number((entry.milliQty / 1000).toFixed(3)).toString(),
        formatPaiseDecimal(entry.totalPaise),
        formatPaiseDecimal(entry.taxablePaise),
        formatPaiseDecimal(entry.igstPaise),
        formatPaiseDecimal(entry.cgstPaise),
        formatPaiseDecimal(entry.sgstPaise),
        '0.00',
        entry.ratePercent,
      ]);

  const hsnB2bRows = formatHsnEntries(hsnB2bMap);
  const hsnB2cRows = formatHsnEntries(hsnB2cMap);

  const combinedHsnMap = new Map();
  if (!splitTable12) {
    for (const [k, v] of hsnB2bMap.entries()) {
      combinedHsnMap.set(k, { ...v });
    }
    for (const [k, v] of hsnB2cMap.entries()) {
      const existing = combinedHsnMap.get(k);
      if (existing) {
        existing.milliQty += v.milliQty;
        existing.totalPaise += v.totalPaise;
        existing.taxablePaise += v.taxablePaise;
        existing.igstPaise += v.igstPaise;
        existing.cgstPaise += v.cgstPaise;
        existing.sgstPaise += v.sgstPaise;
      } else {
        combinedHsnMap.set(k, { ...v });
      }
    }
  }
  const hsnCombinedRows = splitTable12 ? [] : formatHsnEntries(combinedHsnMap);

  // DOCS analysis: deduped invoices + issued/cancelled note serials
  const docsInvAnalysis = buildDocsRangesForNature(
    monthInvoices.map((inv) => ({
      docNumber: inv.invoiceNumber,
      isCancelled: inv.status === 'cancelled',
    })),
    'Invoices for outward supply'
  );
  const creditNotesDocs = buildDocsRangesForNature(
    monthNotesForDocs.filter((n) => n.noteTypeCode === 'C'),
    'Credit Note'
  );
  const debitNotesDocs = buildDocsRangesForNature(
    monthNotesForDocs.filter((n) => n.noteTypeCode === 'D'),
    'Debit Note'
  );
  const docsRows = [
    ...docsInvAnalysis.rows,
    ...creditNotesDocs.rows,
    ...debitNotesDocs.rows,
  ];
  const allDocDuplicateNumbers = [
    ...new Set([
      ...dedupedAll.duplicateNumbers,
      ...docsInvAnalysis.duplicateNumbers,
      ...creditNotesDocs.duplicateNumbers,
      ...debitNotesDocs.duplicateNumbers,
    ]),
  ];
  const allDocGaps = [
    ...docsInvAnalysis.gaps,
    ...creditNotesDocs.gaps,
    ...debitNotesDocs.gaps,
  ];

  // TAX_SUMMARY rows
  const taxSummaryRows = [...rateSummaryMap.values()]
    .sort((a, b) => a.sortKey - b.sortKey)
    .map((entry) => [
      entry.rateLabel,
      entry.invoiceIds.size,
      entry.lineItems,
      formatPaiseDecimal(entry.taxablePaise),
      formatPaiseDecimal(entry.cgstPaise),
      formatPaiseDecimal(entry.sgstPaise),
      formatPaiseDecimal(entry.igstPaise),
      formatPaiseDecimal(entry.taxPaise),
      formatPaiseDecimal(entry.grossPaise),
    ]);

  if (taxSummaryRows.length > 0) {
    taxSummaryRows.push([
      'Total',
      postedInvoices.length,
      totalLines,
      formatPaiseDecimal(netSalesExGstPaise),
      formatPaiseDecimal(cgstTotalPaise),
      formatPaiseDecimal(sgstTotalPaise),
      formatPaiseDecimal(igstTotalPaise),
      formatPaiseDecimal(taxTotalPaise),
      formatPaiseDecimal(netSalesExGstPaise + taxTotalPaise),
    ]);
  }

  // Exact integer-paise sales reconciliation (every line counted once)
  const b2csTaxableNetPaise = b2csTaxableNetBeforeAdjPaise + b2csAdjustmentNetPaise;
  const reconciledNetPaise =
    b2bTaxableNetPaise +
    b2csTaxableNetBeforeAdjPaise +
    b2clUnsupportedNetPaise +
    table8.totalNetPaise +
    unresolvedNetPaise;

  const reconciliation = {
    postedInvoiceCount: postedInvoices.length,
    cancelledInvoiceCount: cancelledInvoices.length,
    otherStatusInvoiceCount: otherStatusInvoices.length,
    totalLines,
    totalBilledPaise,
    netSalesExGstPaise,
    taxTotalPaise,
    cgstPaise: cgstTotalPaise,
    sgstPaise: sgstTotalPaise,
    igstPaise: igstTotalPaise,
    roundOffPaise: totalRoundOffPaise,
    discountPaise: totalDiscountPaise,
    b2bInvoiceCount,
    b2bTaxableNetPaise,
    b2bTaxPaise,
    b2csTaxableNetBeforeAdjPaise,
    b2csTaxBeforeAdjPaise,
    b2csAdjustmentNetPaise,
    b2csAdjustmentTaxPaise,
    b2csTaxableNetPaise,
    b2bAdjustmentNetPaise,
    b2bAdjustmentTaxPaise,
    b2clUnsupportedCount,
    b2clUnsupportedNetPaise,
    b2clUnsupportedTaxPaise,
    table8,
    unresolvedLineCount,
    unresolvedNetPaise,
    unresolvedTaxPaise,
    reconciledNetPaise,
    netReconciliationDeltaPaise: netSalesExGstPaise - reconciledNetPaise,
    billedReconciliationDeltaPaise:
      totalBilledPaise - (netSalesExGstPaise + taxTotalPaise + totalRoundOffPaise),
  };

  // Build section blockers, warnings & structured affected references
  const issueDetails = {};
  for (const [k, v] of issueTrackers.entries()) {
    issueDetails[k] = finalizeTracker(v);
  }

  const getMergedIssue = (...keys) => {
    const lineCount = keys.reduce((s, k) => s + (issueDetails[k]?.lineCount || 0), 0);
    const netPaise = keys.reduce((s, k) => s + (issueDetails[k]?.netPaise || 0), 0);
    const refMap = new Map();
    for (const k of keys) {
      for (const r of issueDetails[k]?.invoiceRefs || []) {
        const rk = String(r.invoiceId || r.invoiceNumber || '');
        const existing = refMap.get(rk) || { ...r, lineCount: 0, netPaise: 0 };
        existing.lineCount += r.lineCount;
        existing.netPaise += r.netPaise;
        refMap.set(rk, existing);
      }
    }
    const invoiceRefs = [...refMap.values()].sort((a, b) =>
      String(a.invoiceNumber || '').localeCompare(String(b.invoiceNumber || ''), undefined, {
        numeric: true,
      })
    );
    return {
      lineCount,
      invoiceCount: invoiceRefs.length,
      netPaise,
      invoiceRefs,
    };
  };

  const makeMsg = (code, severity, message, extra = {}) => ({
    code,
    severity,
    message,
    ...extra,
  });

  // B2B status
  const b2bBlockers = [];
  const b2bWarnings = [];
  const b2bInvalidGstin = getMergedIssue('INVALID_BUYER_GSTIN');
  if (b2bInvalidGstin.lineCount > 0) {
    b2bBlockers.push(
      makeMsg(
        'INVALID_BUYER_GSTIN',
        'blocking',
        `${b2bInvalidGstin.lineCount} line(s) across ${b2bInvalidGstin.invoiceCount} invoice(s) have an invalid buyer GSTIN — B2B export blocked.`,
        { affected: b2bInvalidGstin }
      )
    );
  }
  const b2bSupplierGstinIssue = getMergedIssue('MISSING_OR_INVALID_SUPPLIER_GSTIN_B2B');
  if (b2bSupplierGstinIssue.lineCount > 0 || (b2bRows.length > 0 && !storeGstinValid && !b2bBlockers.length)) {
    b2bBlockers.push(
      makeMsg(
        'MISSING_OR_INVALID_SUPPLIER_GSTIN',
        'blocking',
        'Store GSTIN is missing or invalid; GST B2B filing CSV cannot be generated.',
        { affected: b2bSupplierGstinIssue }
      )
    );
  }
  const b2bUnresIssues = getMergedIssue(
    'MISSING_BUYER_POS:B2B',
    'GST_TYPE_POS_MISMATCH:B2B',
    'MISSING_TAX_RATE:B2B',
    'TAX_DISCREPANCY:B2B',
    'CONFLICTING_SUPPLY_TYPE_AND_RATE:B2B',
    'UNCLASSIFIED_ZERO_RATE:B2B'
  );
  if (b2bUnresIssues.lineCount > 0) {
    b2bBlockers.push(
      makeMsg(
        'B2B_UNRESOLVED_LINES',
        'blocking',
        `${b2bUnresIssues.lineCount} B2B invoice line(s) across ${b2bUnresIssues.invoiceCount} invoice(s) (₹${formatPaiseDecimal(b2bUnresIssues.netPaise)}) have unresolved tax/supply classification and were excluded from B2B CSV — resolve before filing.`,
        { affected: b2bUnresIssues }
      )
    );
  }

  // B2CS status
  const b2csBlockers = [];
  const b2csWarnings = [];
  const b2csUnresZero = getMergedIssue('UNCLASSIFIED_ZERO_RATE:B2C');
  const b2csPosIssues = getMergedIssue(
    'MISSING_INTERSTATE_POS:B2C',
    'MISSING_ZERO_RATE_POS:B2C',
    'MISSING_POS_AND_STORE_STATE:B2C',
    'GST_TYPE_POS_MISMATCH:B2C',
    'MISSING_TAX_RATE:B2C',
    'TAX_DISCREPANCY:B2C',
    'CONFLICTING_SUPPLY_TYPE_AND_RATE:B2C',
    'NOTE_UNRESOLVED_TAX_B2CS'
  );
  if (b2csUnresZero.lineCount > 0) {
    b2csBlockers.push(
      makeMsg(
        'UNCLASSIFIED_ZERO_RATE',
        'blocking',
        `${b2csUnresZero.lineCount} 0% line(s) across ${b2csUnresZero.invoiceCount} invoice(s) (₹${formatPaiseDecimal(b2csUnresZero.netPaise)}) lack an explicit supply type (0% taxable vs nil-rated/exempt/non-GST). Confirm supply type before filing B2CS.`,
        { affected: b2csUnresZero }
      )
    );
  }
  if (b2csPosIssues.lineCount > 0) {
    b2csBlockers.push(
      makeMsg(
        'B2CS_INCOMPLETE_DATA',
        'blocking',
        `${b2csPosIssues.lineCount} line(s) across ${b2csPosIssues.invoiceCount} invoice(s) (₹${formatPaiseDecimal(b2csPosIssues.netPaise)}) are missing place of supply or valid tax snapshots for B2CS.`,
        { affected: b2csPosIssues }
      )
    );
  }
  const b2csSupplierGstinIssue = getMergedIssue('MISSING_OR_INVALID_SUPPLIER_GSTIN_B2CS');
  if (b2csSupplierGstinIssue.lineCount > 0) {
    b2csBlockers.push(
      makeMsg(
        'MISSING_OR_INVALID_SUPPLIER_GSTIN',
        'blocking',
        'Store GSTIN is missing or invalid; GST B2CS filing CSV cannot be generated.',
        { affected: b2csSupplierGstinIssue }
      )
    );
  }
  if (b2clUnsupportedCount > 0) {
    b2csWarnings.push(
      makeMsg(
        'B2CL_EXCLUDED_FROM_B2CS',
        'warning',
        `${b2clUnsupportedCount} inter-state consumer invoice(s) totaling ₹${formatPaiseDecimal(b2clUnsupportedNetPaise)} exceed the ₹${formatPaiseDecimal(b2clThresholdPaise)} B2CL threshold and were excluded from B2CS (Table 5 B2CL export is not supported).`,
        { affected: getMergedIssue('UNSUPPORTED_B2CL') }
      )
    );
  }
  if (legacyStorePosFallbackCount > 0) {
    b2csWarnings.push(
      makeMsg(
        'LEGACY_PLACE_OF_SUPPLY_FALLBACK',
        'warning',
        `${legacyStorePosFallbackCount} legacy intra-state bill(s) lack a posted Place of Supply snapshot; used current store state (${formatPlaceOfSupply(storeStateCode)}). Confirm store location matched billing date.`
      )
    );
  }
  if (negativeB2csBuckets.length > 0) {
    b2csWarnings.push(
      makeMsg(
        'NEGATIVE_B2CS_NET_VALUE',
        'warning',
        'One or more B2CS state/rate groups are negative after credit-note adjustments. GST portal validation may restrict negative Table 7 entries — review with your accountant.'
      )
    );
  }

  // HSN (Table 12 B2B & B2C evaluated independently)
  const buildHsnScopeStatus = (scopeSuffix) => {
    const scopeBlockers = [];
    const scopeWarnings = [];
    const missingHsn = getMergedIssue(
      `MISSING_HSN:${scopeSuffix}`,
      `INVALID_HSN_FORMAT:${scopeSuffix}`,
      `INVALID_HSN_LENGTH:${scopeSuffix}`
    );
    const badTurnover = getMergedIssue(`INSUFFICIENT_HSN_DIGITS_FOR_TURNOVER:${scopeSuffix}`);
    const missingUqcDesc = getMergedIssue(
      `MISSING_UQC:${scopeSuffix}`,
      `MISSING_DESCRIPTION:${scopeSuffix}`
    );
    const unconf4 = getMergedIssue(`UNCONFIRMED_TURNOVER_4DIGIT:${scopeSuffix}`);

    if (missingHsn.lineCount > 0) {
      scopeBlockers.push(
        makeMsg(
          'MISSING_OR_INVALID_HSN',
          'blocking',
          `${missingHsn.lineCount} ${scopeSuffix} line(s) across ${missingHsn.invoiceCount} invoice(s) (₹${formatPaiseDecimal(missingHsn.netPaise)}) are missing a valid HSN/SAC code. Never submit 'N/A' or guessed HSN codes.`,
          { affected: missingHsn }
        )
      );
    }
    if (badTurnover.lineCount > 0) {
      scopeBlockers.push(
        makeMsg(
          'INSUFFICIENT_HSN_DIGITS',
          'blocking',
          `${badTurnover.lineCount} ${scopeSuffix} line(s) across ${badTurnover.invoiceCount} invoice(s) (₹${formatPaiseDecimal(badTurnover.netPaise)}) have <6 HSN digits, failing the >₹5 Cr preceding-FY turnover rule.`,
          { affected: badTurnover }
        )
      );
    }
    if (missingUqcDesc.lineCount > 0) {
      scopeBlockers.push(
        makeMsg(
          'MISSING_UQC_OR_DESCRIPTION',
          'blocking',
          `${missingUqcDesc.lineCount} ${scopeSuffix} line(s) lack an immutable UQC or description snapshot.`,
          { affected: missingUqcDesc }
        )
      );
    }
    if (unconf4.lineCount > 0) {
      scopeWarnings.push(
        makeMsg(
          'UNCONFIRMED_TURNOVER_FOR_4_DIGIT_HSN',
          'warning',
          `Preceding financial year turnover is unconfirmed on Store settings: ${unconf4.lineCount} ${scopeSuffix} line(s) (₹${formatPaiseDecimal(unconf4.netPaise)}) use 4-digit HSN codes, which require confirmed AATO ≤ ₹5 Cr.`,
          { affected: unconf4 }
        )
      );
    }
    return { blockers: scopeBlockers, warnings: scopeWarnings };
  };

  const hsnB2bEval = buildHsnScopeStatus('B2B');
  const hsnB2cEval = buildHsnScopeStatus('B2C');
  const hsnB2bUnresIssues = getMergedIssue(
    'UNCLASSIFIED_ZERO_RATE:B2B',
    'MISSING_TAX_RATE:B2B',
    'TAX_DISCREPANCY:B2B',
    'CONFLICTING_SUPPLY_TYPE_AND_RATE:B2B',
    'INVALID_BUYER_GSTIN'
  );
  const hsnB2cUnresIssues = getMergedIssue(
    'UNCLASSIFIED_ZERO_RATE:B2C',
    'MISSING_TAX_RATE:B2C',
    'TAX_DISCREPANCY:B2C',
    'CONFLICTING_SUPPLY_TYPE_AND_RATE:B2C',
    'MISSING_INTERSTATE_POS:B2C',
    'MISSING_ZERO_RATE_POS:B2C',
    'MISSING_POS_AND_STORE_STATE:B2C'
  );

  // Store-level missing turnover evidence
  const hsnGeneralWarnings = [];
  if (!turnoverTier && totalLines > 0) {
    hsnGeneralWarnings.push(
      makeMsg(
        'MISSING_PRECEDING_FY_TURNOVER',
        'warning',
        'Preceding financial year turnover tier (≤ ₹5 Cr vs > ₹5 Cr) is not confirmed on Store settings; HSN digit requirement (4 vs 6 digits) cannot be fully certified.'
      )
    );
  }
  if (hsnB2bUnresIssues.lineCount > 0) {
    hsnB2bEval.blockers.push(
      makeMsg(
        'UNRESOLVED_TAX_CLASSIFICATION',
        'blocking',
        `${hsnB2bUnresIssues.lineCount} B2B line(s) across ${hsnB2bUnresIssues.invoiceCount} invoice(s) (₹${formatPaiseDecimal(hsnB2bUnresIssues.netPaise)}) have unresolved tax/registration/supply classification and cannot be reconciled into Table 12 (B2B).`,
        { affected: hsnB2bUnresIssues }
      )
    );
  }
  if (hsnB2cUnresIssues.lineCount > 0) {
    hsnB2cEval.blockers.push(
      makeMsg(
        'UNRESOLVED_TAX_CLASSIFICATION',
        'blocking',
        `${hsnB2cUnresIssues.lineCount} B2C line(s) across ${hsnB2cUnresIssues.invoiceCount} invoice(s) (₹${formatPaiseDecimal(hsnB2cUnresIssues.netPaise)}) have unresolved tax/supply/POS classification and cannot be reconciled into Table 12 (B2C).`,
        { affected: hsnB2cUnresIssues }
      )
    );
  }
  if (nonGstExcludedFromHsnCount > 0) {
    hsnGeneralWarnings.push(
      makeMsg(
        'NON_GST_EXCLUDED_FROM_HSN',
        'info',
        `${nonGstExcludedFromHsnCount} confirmed Non-GST supply line(s) are excluded from GST Table 12 HSN summary (check portal instructions if nil/exempt reporting differs).`
      )
    );
  }
  if (turnoverTier === 'up_to_5cr' && hsnB2cRows.length > 0) {
    hsnGeneralWarnings.push(
      makeMsg(
        'B2C_HSN_UP_TO_5CR_NOTE',
        'info',
        'For AATO ≤ ₹5 Cr, B2C HSN summary may be optional under Notification No. 78/2020-CT, though GST Portal Phase-3 Table 12 enforces dropdown HSN validation when reported.'
      )
    );
  }

  const hsnAffectedMerged = getMergedIssue(
    'MISSING_HSN:B2B',
    'INVALID_HSN_FORMAT:B2B',
    'INVALID_HSN_LENGTH:B2B',
    'INSUFFICIENT_HSN_DIGITS_FOR_TURNOVER:B2B',
    'MISSING_UQC:B2B',
    'MISSING_DESCRIPTION:B2B',
    'MISSING_HSN:B2C',
    'INVALID_HSN_FORMAT:B2C',
    'INVALID_HSN_LENGTH:B2C',
    'INSUFFICIENT_HSN_DIGITS_FOR_TURNOVER:B2C',
    'MISSING_UQC:B2C',
    'MISSING_DESCRIPTION:B2C',
    'UNCLASSIFIED_ZERO_RATE',
    'MISSING_TAX_RATE',
    'TAX_DISCREPANCY'
  );

  // DOCS status
  const docsBlockers = [];
  const docsWarnings = [];
  if (allDocDuplicateNumbers.length > 0) {
    docsBlockers.push(
      makeMsg(
        'DUPLICATE_DOCUMENT_NUMBER',
        'blocking',
        `Duplicate document number(s) detected: ${allDocDuplicateNumbers.join(', ')}. Deduplicate before filing DOCS.`
      )
    );
  }
  if (allDocGaps.length > 0) {
    const gapText = allDocGaps
      .map(
        (g) =>
          `${g.nature}: gap between ${g.afterNumber} and ${g.beforeNumber} (${g.missingCount} missing e.g. ${g.sampleMissing.join(', ')})`
      )
      .join('; ');
    docsWarnings.push(
      makeMsg(
        'SERIAL_GAP_DETECTED',
        'warning',
        `Serial number gap(s) detected — DOCS split into contiguous sub-ranges: ${gapText}.`
      )
    );
  }
  if (dedupedAll.duplicateIdCount > 0) {
    docsWarnings.push(
      makeMsg(
        'DUPLICATE_IDS_DEDUPED',
        'info',
        `${dedupedAll.duplicateIdCount} duplicate document record(s) with identical identity were deduplicated.`
      )
    );
  }

  // CDN status (strictly distinguish unsupported note source vs zero eligible notes)
  const cdnBlockers = [];
  const cdnWarnings = [];
  if (!noteSourceSupported) {
    cdnBlockers.push(
      makeMsg(
        'NOTE_SOURCE_UNSUPPORTED',
        'blocking',
        cancelledInvoices.length > 0
          ? `Credit/Debit Notes (CDN) source is not supported in RetailA2Z yet. ${cancelledInvoices.length} cancelled invoice(s) exist in ${window.month}, and cancellation alone never creates a GST credit/debit note.`
          : 'Credit/Debit Notes (CDN) source is not supported in RetailA2Z yet; cancelled invoices alone do not create GST credit/debit notes.'
      )
    );
  } else {
    const noteIssueDateMissing = getMergedIssue('MISSING_NOTE_ISSUE_DATE');
    if (noteIssueDateMissing.lineCount > 0) {
      cdnBlockers.push(
        makeMsg(
          'MISSING_NOTE_ISSUE_DATE',
          'blocking',
          `${noteIssueDateMissing.lineCount} credit/debit note(s) lack an issue date (invoice postingDate/updatedAt cannot be substituted).`,
          { affected: noteIssueDateMissing }
        )
      );
    }
    const cdnurIssue = getMergedIssue('CDNUR_UNSUPPORTED');
    if (cdnurIssue.lineCount > 0) {
      cdnBlockers.push(
        makeMsg(
          'CDNUR_UNSUPPORTED',
          'blocking',
          `${cdnurIssue.lineCount} unregistered B2CL credit/debit note(s) belong in GSTR-1 CDNUR (not supported alongside CDNR).`,
          { affected: cdnurIssue }
        )
      );
    }
    const b2bNoteIssues = getMergedIssue(
      'NOTE_MISSING_REGISTRATION_OR_POS',
      'NOTE_UNRESOLVED_TAX_B2B',
      'INVALID_NOTE_METADATA'
    );
    if (b2bNoteIssues.lineCount > 0) {
      cdnBlockers.push(
        makeMsg(
          'NOTE_INCOMPLETE_DATA',
          'blocking',
          `${b2bNoteIssues.lineCount} issued credit/debit note(s) have incomplete registration, POS, or tax metadata.`,
          { affected: b2bNoteIssues }
        )
      );
    }
    if (cancelledInvoices.length > 0 && eligibleNoteCount === 0) {
      cdnWarnings.push(
        makeMsg(
          'CANCELLED_INVOICES_WITHOUT_NOTES',
          'warning',
          `${cancelledInvoices.length} cancelled invoice(s) exist in ${window.month}, and 0 issued credit/debit notes were recorded. Cancellations alone do not appear in CDN.`
        )
      );
    } else if (eligibleNoteCount === 0 && cdnBlockers.length === 0) {
      cdnWarnings.push(
        makeMsg(
          'ZERO_ELIGIBLE_NOTES',
          'info',
          `Zero eligible issued credit/debit notes in ${window.month} — CDN export contains headers only.`
        )
      );
    }
  }

  // TAX_SUMMARY status (always retained internal summary!)
  const taxSummaryWarnings = [];
  if (invoiceTotalDiscrepancyCount > 0) {
    taxSummaryWarnings.push(
      makeMsg(
        'INVOICE_TOTAL_DISCREPANCY',
        'warning',
        `${invoiceTotalDiscrepancyCount} posted invoice(s) have header vs line total delta of ₹${formatPaiseDecimal(invoiceTotalDiscrepancyPaise)}.`
      )
    );
  }
  if (reconciliation.unresolvedLineCount > 0) {
    taxSummaryWarnings.push(
      makeMsg(
        'UNRESOLVED_CLASSIFICATION_IN_SUMMARY',
        'warning',
        `Internal summary includes ${reconciliation.unresolvedLineCount} unresolved/unclassified line(s) (₹${formatPaiseDecimal(reconciliation.unresolvedNetPaise)} net) so total billed and net sales remain fully reconciled.`
      )
    );
  }
  if (totalRoundOffPaise !== 0) {
    taxSummaryWarnings.push(
      makeMsg(
        'ROUND_OFF_EXCLUDED_FROM_TAX_BASE',
        'info',
        `Signed bill round-off of ₹${formatPaiseDecimal(totalRoundOffPaise)} is included in Total billed (₹${formatPaiseDecimal(totalBilledPaise)}) and excluded from taxable/GST totals.`
      )
    );
  }

  const hsnB2bBlocked = hsnB2bEval.blockers.length > 0;
  const hsnB2cBlocked = hsnB2cEval.blockers.length > 0;

  const sections = {
    B2CS: {
      type: 'B2CS',
      eligible: b2csBlockers.length === 0,
      blocked: b2csBlockers.length > 0,
      unsupported: false,
      empty: b2csRows.length === 0,
      rowCount: b2csRows.length,
      blockers: b2csBlockers,
      warnings: b2csWarnings,
    },
    B2B: {
      type: 'B2B',
      eligible: b2bBlockers.length === 0,
      blocked: b2bBlockers.length > 0,
      unsupported: false,
      empty: b2bRows.length === 0,
      rowCount: b2bRows.length,
      blockers: b2bBlockers,
      warnings: b2bWarnings,
    },
    HSN: {
      type: 'HSN',
      splitRequired: splitTable12,
      eligible: !hsnB2bBlocked || !hsnB2cBlocked,
      blocked: hsnB2bBlocked && hsnB2cBlocked,
      b2bEligible: !hsnB2bBlocked,
      b2cEligible: !hsnB2cBlocked,
      b2bBlocked: hsnB2bBlocked,
      b2cBlocked: hsnB2cBlocked,
      b2bRowCount: hsnB2bRows.length,
      b2cRowCount: hsnB2cRows.length,
      rowCount: splitTable12 ? hsnB2bRows.length + hsnB2cRows.length : hsnCombinedRows.length,
      missingHsnLineCount,
      affected: hsnAffectedMerged,
      blockers: [...hsnB2bEval.blockers, ...hsnB2cEval.blockers],
      b2bBlockers: hsnB2bEval.blockers,
      b2cBlockers: hsnB2cEval.blockers,
      warnings: [...hsnGeneralWarnings, ...hsnB2bEval.warnings, ...hsnB2cEval.warnings],
      b2bWarnings: [...hsnGeneralWarnings, ...hsnB2bEval.warnings],
      b2cWarnings: [...hsnGeneralWarnings, ...hsnB2cEval.warnings],
    },
    DOCS: {
      type: 'DOCS',
      eligible: docsBlockers.length === 0,
      blocked: docsBlockers.length > 0,
      unsupported: false,
      empty: docsRows.length === 0,
      rowCount: docsRows.length,
      seriesCount: docsInvAnalysis.seriesCount,
      serialGaps: allDocGaps,
      blockers: docsBlockers,
      warnings: docsWarnings,
    },
    CDN: {
      type: 'CDN',
      eligible: cdnBlockers.length === 0,
      blocked: cdnBlockers.length > 0,
      unsupported: !noteSourceSupported,
      noteSourceSupported,
      eligibleNoteCount,
      empty: noteSourceSupported && cdnRows.length === 0,
      rowCount: cdnRows.length,
      blockers: cdnBlockers,
      warnings: cdnWarnings,
    },
    TAX_SUMMARY: {
      type: 'TAX_SUMMARY',
      internalOnly: true,
      eligible: true,
      blocked: false,
      unsupported: false,
      empty: taxSummaryRows.length === 0,
      rowCount: taxSummaryRows.length,
      blockers: [],
      warnings: taxSummaryWarnings,
    },
  };

  // Deduplicated combined warning/blocker list for Web & Mobile display
  const allBlockers = [
    ...sections.B2B.blockers,
    ...sections.B2CS.blockers,
    ...sections.HSN.blockers,
    ...sections.DOCS.blockers,
    ...sections.CDN.blockers,
  ];
  const allWarnings = [
    ...sections.B2B.warnings,
    ...sections.B2CS.warnings,
    ...sections.HSN.warnings,
    ...sections.DOCS.warnings,
    ...sections.CDN.warnings,
    ...sections.TAX_SUMMARY.warnings,
  ];

  const templateUncertaintyNotes = [
    "GSTR-1 B2B 'Invoice Type' ('Regular' vs 'Regular B2B') and Table 12 B2C optionality under ₹5 Cr depend on the active GSTN Offline Tool schema; confirm against the official template before portal upload.",
    'CSV exports and internal tests cannot certify GST portal filing acceptance.',
  ];

  return {
    month: window.month,
    timezone: tz,
    window: {
      startIso: window.startIso,
      endIso: window.endIso,
    },
    storeCompliance: {
      storeGstinPresent: Boolean(storeGstin),
      storeGstinValid,
      storeStateCode,
      precedingFyTurnoverTier: turnoverTier,
      precedingFyTurnoverConfirmed: Boolean(turnoverTier),
      precedingFy: String(store?.gstCompliance?.precedingFy || ''),
    },
    reconciliation,
    sections,
    blockers: allBlockers,
    warnings: allWarnings,
    templateUncertaintyNotes,
    rows: {
      B2B: b2bRows,
      B2CS: b2csRows,
      HSN_B2B: hsnB2bRows,
      HSN_B2C: hsnB2cRows,
      HSN_COMBINED: hsnCombinedRows,
      DOCS: docsRows,
      CDN: cdnRows,
      TAX_SUMMARY: taxSummaryRows,
    },
  };
}

/**
 * Generates GSTR-1 / Tax Summary CSV content, download filename, status & reconciliation.
 */
export function buildTaxExportCsv({
  type,
  section = null,
  month,
  invoices = [],
  notes = null,
  originalInvoices = [],
  store = {},
  timezone = 'Asia/Kolkata',
}) {
  const { type: canonicalType, section: normalizedSection } = normalizeExportRequest(
    type,
    section
  );
  const analysis = analyzeTaxPeriod({
    month,
    invoices,
    notes,
    originalInvoices,
    store,
    timezone,
  });

  if (canonicalType === 'B2B') {
    const headers = [
      'GSTIN/UIN of Recipient',
      'Receiver Name',
      'Invoice Number',
      'Invoice date',
      'Invoice Value',
      'Place Of Supply',
      'Reverse Charge',
      'Applicable % of Tax Rate',
      'Invoice Type',
      'E-Commerce GSTIN',
      'Rate',
      'Taxable Value',
      'Cess Amount',
    ];
    return {
      type: 'B2B',
      section: null,
      month: analysis.month,
      filename: `retaila2z-gstr1-b2b-${analysis.month}.csv`,
      csv: serializeCsv(headers, analysis.rows.B2B),
      blocked: analysis.sections.B2B.blocked,
      status: analysis.sections.B2B,
      reconciliation: analysis.reconciliation,
      sections: analysis.sections,
      analysis,
    };
  }

  if (canonicalType === 'B2CS') {
    const headers = [
      'Type',
      'Place Of Supply',
      'Applicable % of Tax Rate',
      'Rate',
      'Taxable Value',
      'Cess Amount',
      'E-Commerce GSTIN',
    ];
    return {
      type: 'B2CS',
      section: null,
      month: analysis.month,
      filename: `retaila2z-gstr1-b2cs-${analysis.month}.csv`,
      csv: serializeCsv(headers, analysis.rows.B2CS),
      blocked: analysis.sections.B2CS.blocked,
      status: analysis.sections.B2CS,
      reconciliation: analysis.reconciliation,
      sections: analysis.sections,
      analysis,
    };
  }

  if (canonicalType === 'HSN') {
    const headers = [
      'HSN',
      'Description',
      'UQC',
      'Total Quantity',
      'Total Value',
      'Taxable Value',
      'Integrated Tax Amount',
      'Central Tax Amount',
      'State/UT Tax Amount',
      'Cess Amount',
      'Rate',
    ];
    const hsnStatus = analysis.sections.HSN;
    const b2bFilename = `retaila2z-gstr1-hsn-b2b-${analysis.month}.csv`;
    const b2cFilename = `retaila2z-gstr1-hsn-b2c-${analysis.month}.csv`;
    const b2bCsv = serializeCsv(headers, analysis.rows.HSN_B2B);
    const b2cCsv = serializeCsv(headers, analysis.rows.HSN_B2C);

    let effectiveSection = normalizedSection;
    let filename = `retaila2z-gstr1-hsn-${analysis.month}.csv`;
    let selectedRows = analysis.rows.HSN_COMBINED;
    let blocked = hsnStatus.blocked;
    let scopedStatus = hsnStatus;

    if (effectiveSection === 'B2B') {
      filename = b2bFilename;
      selectedRows = analysis.rows.HSN_B2B;
      blocked = hsnStatus.b2bBlocked;
      scopedStatus = {
        ...hsnStatus,
        section: 'B2B',
        eligible: hsnStatus.b2bEligible,
        blocked: hsnStatus.b2bBlocked,
        rowCount: analysis.rows.HSN_B2B.length,
        blockers: hsnStatus.b2bBlockers,
        warnings: hsnStatus.b2bWarnings,
      };
    } else if (effectiveSection === 'B2C') {
      filename = b2cFilename;
      selectedRows = analysis.rows.HSN_B2C;
      blocked = hsnStatus.b2cBlocked;
      scopedStatus = {
        ...hsnStatus,
        section: 'B2C',
        eligible: hsnStatus.b2cEligible,
        blocked: hsnStatus.b2cBlocked,
        rowCount: analysis.rows.HSN_B2C.length,
        blockers: hsnStatus.b2cBlockers,
        warnings: hsnStatus.b2cWarnings,
      };
    } else if (hsnStatus.splitRequired) {
      const hasB2b = analysis.rows.HSN_B2B.length > 0 || hsnStatus.b2bBlocked;
      const hasB2c = analysis.rows.HSN_B2C.length > 0 || hsnStatus.b2cBlocked;
      if (hasB2b && !hasB2c) {
        effectiveSection = 'B2B';
        filename = b2bFilename;
        selectedRows = analysis.rows.HSN_B2B;
        blocked = hsnStatus.b2bBlocked;
        scopedStatus = { ...hsnStatus, section: 'B2B', blockers: hsnStatus.b2bBlockers };
      } else if (hasB2c && !hasB2b) {
        effectiveSection = 'B2C';
        filename = b2cFilename;
        selectedRows = analysis.rows.HSN_B2C;
        blocked = hsnStatus.b2cBlocked;
        scopedStatus = { ...hsnStatus, section: 'B2C', blockers: hsnStatus.b2cBlockers };
      } else if (!hasB2b && !hasB2c) {
        selectedRows = [];
        blocked = false;
      } else {
        blocked = true;
        scopedStatus = {
          ...hsnStatus,
          blocked: true,
          eligible: false,
          blockers: [
            ...hsnStatus.blockers,
            {
              code: 'TABLE12_SPLIT_REQUIRED',
              severity: 'blocking',
              message:
                'GSTR-1 Table 12 requires separate B2B and B2C HSN summaries. Download HSN (B2B) and HSN (B2C) individually.',
            },
          ],
        };
      }
    }

    return {
      type: 'HSN',
      section: effectiveSection,
      month: analysis.month,
      filename,
      csv: serializeCsv(headers, selectedRows),
      b2bFilename,
      b2cFilename,
      b2bCsv,
      b2cCsv,
      blocked,
      status: scopedStatus,
      reconciliation: analysis.reconciliation,
      sections: analysis.sections,
      analysis,
    };
  }

  if (canonicalType === 'DOCS') {
    const headers = [
      'Nature of Document',
      'Sr. No. From',
      'Sr. No. To',
      'Total Number',
      'Cancelled',
    ];
    return {
      type: 'DOCS',
      section: null,
      month: analysis.month,
      filename: `retaila2z-gstr1-docs-${analysis.month}.csv`,
      csv: serializeCsv(headers, analysis.rows.DOCS),
      blocked: analysis.sections.DOCS.blocked,
      status: analysis.sections.DOCS,
      reconciliation: analysis.reconciliation,
      sections: analysis.sections,
      analysis,
    };
  }

  if (canonicalType === 'CDN') {
    const headers = [
      'GSTIN/UIN of Recipient',
      'Receiver Name',
      'Note Number',
      'Note Date',
      'Note Type',
      'Place Of Supply',
      'Reverse Charge',
      'Note Supply Type',
      'Note Value',
      'Applicable % of Tax Rate',
      'Rate',
      'Taxable Value',
      'Cess Amount',
    ];
    return {
      type: 'CDN',
      section: null,
      month: analysis.month,
      filename: `retaila2z-gstr1-cdn-${analysis.month}.csv`,
      csv: serializeCsv(headers, analysis.rows.CDN),
      blocked: analysis.sections.CDN.blocked,
      status: analysis.sections.CDN,
      reconciliation: analysis.reconciliation,
      sections: analysis.sections,
      analysis,
    };
  }

  // TAX_SUMMARY: internal rate-wise summary (always retained)
  const headers = [
    'Tax Rate (%)',
    'Invoice Count',
    'Line Items',
    'Taxable Value',
    'CGST',
    'SGST',
    'IGST',
    'Total Tax',
    'Gross Sales',
  ];
  return {
    type: 'TAX_SUMMARY',
    section: null,
    month: analysis.month,
    filename: `retaila2z-tax-summary-${analysis.month}.csv`,
    csv: serializeCsv(headers, analysis.rows.TAX_SUMMARY),
    blocked: false,
    status: analysis.sections.TAX_SUMMARY,
    reconciliation: analysis.reconciliation,
    sections: analysis.sections,
    analysis,
  };
}
