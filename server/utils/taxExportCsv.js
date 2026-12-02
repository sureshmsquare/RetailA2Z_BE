import { formatStoreDate, getStoreToday, addDaysInStoreTz } from './storeDate.js';
import { AppError } from './AppError.js';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const MONTH_SHORT_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

const GST_STATE_CODES = {
  '01': '01-Jammu & Kashmir',
  '02': '02-Himachal Pradesh',
  '03': '03-Punjab',
  '04': '04-Chandigarh',
  '05': '05-Uttarakhand',
  '06': '06-Haryana',
  '07': '07-Delhi',
  '08': '08-Rajasthan',
  '09': '09-Uttar Pradesh',
  '10': '10-Bihar',
  '11': '11-Sikkim',
  '12': '12-Arunachal Pradesh',
  '13': '13-Nagaland',
  '14': '14-Manipur',
  '15': '15-Mizoram',
  '16': '16-Tripura',
  '17': '17-Meghalaya',
  '18': '18-Assam',
  '19': '19-West Bengal',
  '20': '20-Jharkhand',
  '21': '21-Odisha',
  '22': '22-Chhattisgarh',
  '23': '23-Madhya Pradesh',
  '24': '24-Gujarat',
  '26': '26-Dadra & Nagar Haveli and Daman & Diu',
  '27': '27-Maharashtra',
  '29': '29-Karnataka',
  '30': '30-Goa',
  '31': '31-Lakshadweep',
  '32': '32-Kerala',
  '33': '33-Tamil Nadu',
  '34': '34-Puducherry',
  '35': '35-Andaman & Nicobar Islands',
  '36': '36-Telangana',
  '37': '37-Andhra Pradesh',
  '38': '38-Ladakh',
};

const UQC_MAP = {
  PCS: 'PCS-PIECES',
  PC: 'PCS-PIECES',
  NOS: 'NOS-NUMBERS',
  NO: 'NOS-NUMBERS',
  MTR: 'MTR-METERS',
  M: 'MTR-METERS',
  KG: 'KGS-KILOGRAMS',
  KGS: 'KGS-KILOGRAMS',
  GM: 'GMS-GRAMS',
  GMS: 'GMS-GRAMS',
  LTR: 'LTR-LITRES',
  L: 'LTR-LITRES',
  BOX: 'BOX-BOX',
  SET: 'SET-SETS',
  PAIR: 'PRS-PAIRS',
  PKT: 'PAC-PACKS',
  PACK: 'PAC-PACKS',
  ROLL: 'ROL-ROLLS',
  BAG: 'BAG-BAGS',
  SQF: 'SQF-SQUARE FEET',
  FT: 'FOT-FEET',
};

export const EXPORT_TYPE_ALIASES = {
  B2B: 'B2B',
  B2CS: 'B2CS',
  HSN: 'HSN',
  DOCS: 'DOCS',
  CDN: 'CDN',
  TAX_SUMMARY: 'TAX_SUMMARY',
  'TAX-SUMMARY': 'TAX_SUMMARY',
  SUMMARY: 'TAX_SUMMARY',
};

/**
 * Normalizes export type query parameter to canonical key.
 */
export function normalizeExportType(rawType) {
  const key = String(rawType || '').trim().toUpperCase();
  const canonical = EXPORT_TYPE_ALIASES[key];
  if (!canonical) {
    throw new AppError(
      'type must be one of B2B, B2CS, HSN, DOCS, CDN, or TAX_SUMMARY.',
      400
    );
  }
  return canonical;
}

/**
 * Resolves YYYY-MM into exact UTC bounds in store timezone.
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
  const [y, m, d] = iso.split('-');
  const monthLabel = MONTH_SHORT_NAMES[Number(m) - 1] || m;
  return `${d}-${monthLabel}-${y}`;
}

function resolveUqc(rawUnit) {
  const clean = String(rawUnit || '').trim().toUpperCase();
  if (!clean) return 'OTH-OTHERS';
  return UQC_MAP[clean] || clean;
}

function resolveStateCode(store, customerGstin = '') {
  const custCode = /^\d{2}/.test(customerGstin) ? customerGstin.slice(0, 2) : '';
  const storeCode = /^\d{2}/.test(String(store?.gstin || '').trim())
    ? String(store.gstin).trim().slice(0, 2)
    : '';
  return { custCode, storeCode };
}

function resolvePlaceOfSupply(store, customerGstin = '') {
  const { custCode, storeCode } = resolveStateCode(store, customerGstin);
  const effectiveCode = custCode || storeCode;
  if (effectiveCode && GST_STATE_CODES[effectiveCode]) {
    return GST_STATE_CODES[effectiveCode];
  }
  const stateName = String(store?.address?.state || '').trim();
  if (effectiveCode && stateName) return `${effectiveCode}-${stateName}`;
  if (stateName) return stateName;
  return 'In-State';
}

function escapeCsvCell(val) {
  const str = val === null || val === undefined ? '' : String(val);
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
 * Computes exact integer gross paise for an invoice line.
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
 * Allocates invoice-level discountPaise proportionally across lines in integer paise,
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

/**
 * Computes exact integer gross, net, taxable, and tax paise per invoice line,
 * distributing any invoice-level discount cleanly without fractional paise drift.
 */
function computeInvoiceLineTaxes(inv, itemById, store) {
  const lines = Array.isArray(inv.lines) ? inv.lines : [];
  const { subtotalPaise, effectiveDiscount, lineNetList } = allocateLineNetPaise(
    lines,
    inv.totals?.discountPaise ?? 0
  );

  const customerGstin = String(inv.customer?.gstNumber || '').trim().toUpperCase();
  const { custCode, storeCode } = resolveStateCode(store, customerGstin);
  const isInterState = Boolean(custCode && storeCode && custCode !== storeCode);

  const enrichedLines = lines.map((line, idx) => {
    const itemIdStr = line.itemId ? String(line.itemId) : '';
    const item = itemIdStr ? itemById.get(itemIdStr) : null;
    const netPaise = lineNetList[idx] ?? 0;

    const rateRaw =
      line.taxRatePercent !== undefined && line.taxRatePercent !== null
        ? Number(line.taxRatePercent)
        : Number(item?.tax?.taxRatePercent ?? 0);
    const ratePercent = Number.isFinite(rateRaw) && rateRaw >= 0 ? rateRaw : 0;

    let taxablePaise = netPaise;
    let taxPaise = 0;

    const storedTaxable =
      line.taxablePaise != null && Number.isFinite(Number(line.taxablePaise))
        ? Math.round(Number(line.taxablePaise))
        : null;
    const storedTax =
      line.taxPaise != null && Number.isFinite(Number(line.taxPaise))
        ? Math.round(Number(line.taxPaise))
        : null;

    if (
      storedTaxable !== null &&
      storedTax !== null &&
      storedTaxable + storedTax === netPaise
    ) {
      taxablePaise = storedTaxable;
      taxPaise = storedTax;
    } else if (ratePercent > 0) {
      taxablePaise = Math.round((netPaise * 100) / (100 + ratePercent));
      taxPaise = netPaise - taxablePaise;
    }

    const storedCgst =
      line.cgstPaise != null && Number.isFinite(Number(line.cgstPaise))
        ? Math.round(Number(line.cgstPaise))
        : null;
    const storedSgst =
      line.sgstPaise != null && Number.isFinite(Number(line.sgstPaise))
        ? Math.round(Number(line.sgstPaise))
        : null;
    const storedIgst =
      line.igstPaise != null && Number.isFinite(Number(line.igstPaise))
        ? Math.round(Number(line.igstPaise))
        : null;

    let igstPaise;
    let cgstPaise;
    let sgstPaise;
    if (
      storedCgst !== null &&
      storedSgst !== null &&
      storedIgst !== null &&
      storedCgst + storedSgst + storedIgst === taxPaise
    ) {
      cgstPaise = storedCgst;
      sgstPaise = storedSgst;
      igstPaise = storedIgst;
    } else {
      igstPaise = isInterState ? taxPaise : 0;
      cgstPaise = isInterState ? 0 : Math.floor(taxPaise / 2);
      sgstPaise = isInterState ? 0 : taxPaise - cgstPaise;
    }

    const hsnCode = String(line.hsnCode || item?.tax?.hsnCode || '').trim() || 'N/A';
    const qtyUnits = Number(line.quantityBase ?? line.quantity ?? 0);
    const milliQty = Math.round((Number.isFinite(qtyUnits) ? qtyUnits : 0) * 1000);
    const uqc = resolveUqc(item?.sellingUnit || line.unitLabel);

    return {
      itemId: itemIdStr,
      itemName: item?.name || line.itemName || line.productCode || 'Item',
      hsnCode,
      uqc,
      milliQty,
      ratePercent,
      netPaise,
      taxablePaise,
      taxPaise,
      cgstPaise,
      sgstPaise,
      igstPaise,
    };
  });

  const invTotalPaise =
    inv.totals?.totalPaise != null && Number.isFinite(Number(inv.totals.totalPaise))
      ? Math.round(Number(inv.totals.totalPaise))
      : subtotalPaise - effectiveDiscount + Math.round(Number(inv.totals?.roundOffPaise ?? 0));

  return {
    invTotalPaise,
    customerGstin,
    receiverName: String(inv.customer?.businessName || inv.customer?.name || inv.walkIn?.name || '').trim(),
    placeOfSupply: resolvePlaceOfSupply(store, customerGstin),
    enrichedLines,
  };
}

/**
 * Groups an invoice's lines by GST rate using integer paise accumulation.
 */
function groupLinesByRate(enrichedLines) {
  const rateMap = new Map();
  for (const line of enrichedLines) {
    const key = line.ratePercent;
    const bucket = rateMap.get(key) || {
      ratePercent: key,
      taxablePaise: 0,
      taxPaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 0,
      grossPaise: 0,
      lineCount: 0,
    };
    bucket.taxablePaise += line.taxablePaise;
    bucket.taxPaise += line.taxPaise;
    bucket.cgstPaise += line.cgstPaise;
    bucket.sgstPaise += line.sgstPaise;
    bucket.igstPaise += line.igstPaise;
    bucket.grossPaise += line.netPaise;
    bucket.lineCount += 1;
    rateMap.set(key, bucket);
  }
  return [...rateMap.values()].sort((a, b) => a.ratePercent - b.ratePercent);
}

/**
 * Generates GSTR-1 / Tax Summary CSV content and download filename from store invoices.
 */
export function buildTaxExportCsv({ type, month, invoices = [], itemById = new Map(), store = {}, timezone = 'Asia/Kolkata' }) {
  const tz = timezone || 'Asia/Kolkata';
  const postedInvoices = invoices.filter((inv) => inv.status === 'posted');
  const cancelledInvoices = invoices.filter((inv) => inv.status === 'cancelled');

  if (type === 'B2B') {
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
    const rows = [];
    for (const inv of postedInvoices) {
      const computed = computeInvoiceLineTaxes(inv, itemById, store);
      if (!computed.customerGstin) continue;

      const byRate = groupLinesByRate(computed.enrichedLines);
      for (const bucket of byRate) {
        rows.push([
          computed.customerGstin,
          computed.receiverName,
          inv.invoiceNumber,
          formatGstrDate(inv.postingDate, tz),
          formatPaiseDecimal(computed.invTotalPaise),
          computed.placeOfSupply,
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
    return {
      filename: `retaila2z-gstr1-b2b-${month}.csv`,
      csv: serializeCsv(headers, rows),
    };
  }

  if (type === 'B2CS') {
    const headers = [
      'Type',
      'Place Of Supply',
      'Applicable % of Tax Rate',
      'Rate',
      'Taxable Value',
      'Cess Amount',
      'E-Commerce GSTIN',
    ];
    const summaryMap = new Map();
    for (const inv of postedInvoices) {
      const computed = computeInvoiceLineTaxes(inv, itemById, store);
      if (computed.customerGstin) continue;

      for (const line of computed.enrichedLines) {
        const key = `${computed.placeOfSupply}::${line.ratePercent}`;
        const bucket = summaryMap.get(key) || {
          placeOfSupply: computed.placeOfSupply,
          ratePercent: line.ratePercent,
          taxablePaise: 0,
        };
        bucket.taxablePaise += line.taxablePaise;
        summaryMap.set(key, bucket);
      }
    }

    const rows = [...summaryMap.values()]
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

    return {
      filename: `retaila2z-gstr1-b2cs-${month}.csv`,
      csv: serializeCsv(headers, rows),
    };
  }

  if (type === 'HSN') {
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
    const hsnMap = new Map();
    for (const inv of postedInvoices) {
      const computed = computeInvoiceLineTaxes(inv, itemById, store);
      for (const line of computed.enrichedLines) {
        // Keep distinct items separate when HSN is missing ('N/A') instead of merging them under one bucket
        const hsnBucketKey =
          line.hsnCode === 'N/A'
            ? `MISSING::${line.itemId || line.itemName}`
            : line.hsnCode;
        const key = `${hsnBucketKey}::${line.uqc}::${line.ratePercent}`;
        const bucket = hsnMap.get(key) || {
          hsnCode: line.hsnCode,
          description: line.itemName,
          uqc: line.uqc,
          ratePercent: line.ratePercent,
          milliQty: 0,
          totalPaise: 0,
          taxablePaise: 0,
          igstPaise: 0,
          cgstPaise: 0,
          sgstPaise: 0,
        };
        bucket.milliQty += line.milliQty;
        bucket.totalPaise += line.netPaise;
        bucket.taxablePaise += line.taxablePaise;
        bucket.igstPaise += line.igstPaise;
        bucket.cgstPaise += line.cgstPaise;
        bucket.sgstPaise += line.sgstPaise;
        hsnMap.set(key, bucket);
      }
    }

    const rows = [...hsnMap.values()]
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

    return {
      filename: `retaila2z-gstr1-hsn-${month}.csv`,
      csv: serializeCsv(headers, rows),
    };
  }

  if (type === 'DOCS') {
    const headers = [
      'Nature of Document',
      'Sr. No. From',
      'Sr. No. To',
      'Total Number',
      'Cancelled',
    ];
    const sortedNumbers = invoices
      .map((inv) => inv.invoiceNumber)
      .filter(Boolean)
      .sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }));

    const rows =
      sortedNumbers.length > 0
        ? [
            [
              'Invoices for outward supply',
              sortedNumbers[0],
              sortedNumbers[sortedNumbers.length - 1],
              invoices.length,
              cancelledInvoices.length,
            ],
          ]
        : [];

    return {
      filename: `retaila2z-gstr1-docs-${month}.csv`,
      csv: serializeCsv(headers, rows),
    };
  }

  if (type === 'CDN') {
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
    const rows = [];
    for (const inv of cancelledInvoices) {
      const computed = computeInvoiceLineTaxes(inv, itemById, store);
      const byRate = groupLinesByRate(computed.enrichedLines);
      for (const bucket of byRate) {
        rows.push([
          computed.customerGstin || '',
          computed.receiverName || 'Walk-in Customer',
          `CN-${inv.invoiceNumber}`,
          formatGstrDate(inv.updatedAt || inv.postingDate, tz),
          'C',
          computed.placeOfSupply,
          'N',
          computed.customerGstin ? 'Registered' : 'Unregistered',
          formatPaiseDecimal(computed.invTotalPaise),
          '',
          bucket.ratePercent,
          formatPaiseDecimal(bucket.taxablePaise),
          '0.00',
        ]);
      }
    }
    return {
      filename: `retaila2z-gstr1-cdn-${month}.csv`,
      csv: serializeCsv(headers, rows),
    };
  }

  // TAX_SUMMARY: region-neutral summary grouped by tax rate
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
  const rateSummary = new Map();
  let grandTaxablePaise = 0;
  let grandCgstPaise = 0;
  let grandSgstPaise = 0;
  let grandIgstPaise = 0;
  let grandTaxPaise = 0;
  let grandGrossPaise = 0;
  let grandLineItems = 0;

  for (const inv of postedInvoices) {
    const computed = computeInvoiceLineTaxes(inv, itemById, store);
    const invIdStr = String(inv._id || inv.invoiceNumber || Math.random());

    for (const line of computed.enrichedLines) {
      const entry = rateSummary.get(line.ratePercent) || {
        ratePercent: line.ratePercent,
        invoiceIds: new Set(),
        lineItems: 0,
        taxablePaise: 0,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 0,
        taxPaise: 0,
        grossPaise: 0,
      };
      entry.invoiceIds.add(invIdStr);
      entry.lineItems += 1;
      entry.taxablePaise += line.taxablePaise;
      entry.cgstPaise += line.cgstPaise;
      entry.sgstPaise += line.sgstPaise;
      entry.igstPaise += line.igstPaise;
      entry.taxPaise += line.taxPaise;
      entry.grossPaise += line.netPaise;
      rateSummary.set(line.ratePercent, entry);

      grandLineItems += 1;
      grandTaxablePaise += line.taxablePaise;
      grandCgstPaise += line.cgstPaise;
      grandSgstPaise += line.sgstPaise;
      grandIgstPaise += line.igstPaise;
      grandTaxPaise += line.taxPaise;
      grandGrossPaise += line.netPaise;
    }
  }

  const rows = [...rateSummary.values()]
    .sort((a, b) => a.ratePercent - b.ratePercent)
    .map((entry) => [
      entry.ratePercent,
      entry.invoiceIds.size,
      entry.lineItems,
      formatPaiseDecimal(entry.taxablePaise),
      formatPaiseDecimal(entry.cgstPaise),
      formatPaiseDecimal(entry.sgstPaise),
      formatPaiseDecimal(entry.igstPaise),
      formatPaiseDecimal(entry.taxPaise),
      formatPaiseDecimal(entry.grossPaise),
    ]);

  if (rows.length > 0) {
    rows.push([
      'Total',
      postedInvoices.length,
      grandLineItems,
      formatPaiseDecimal(grandTaxablePaise),
      formatPaiseDecimal(grandCgstPaise),
      formatPaiseDecimal(grandSgstPaise),
      formatPaiseDecimal(grandIgstPaise),
      formatPaiseDecimal(grandTaxPaise),
      formatPaiseDecimal(grandGrossPaise),
    ]);
  }

  return {
    filename: `retaila2z-tax-summary-${month}.csv`,
    csv: serializeCsv(headers, rows),
  };
}
