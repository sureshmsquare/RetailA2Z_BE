import crypto from 'crypto';

/**
 * Bill Totals and Financial Calculations Utility
 * The ONLY place in billing with money formulas.
 *
 * Money is stored as integer paise.
 * Quantities are handled in thousandths when multiplying to avoid floating-point drift.
 */

/**
 * Computes line amount in paise using integer math.
 * amountPaise = Math.round((Math.round(quantityBase * 1000) * rateSnapshotPaise) / 1000)
 *
 * @param {number} quantityBase - Base quantity
 * @param {number} ratePaise - Selling price in paise per base unit
 * @returns {number} Amount in paise (integer)
 */
export function computeLineAmount(quantityBase, ratePaise) {
  if (!quantityBase || quantityBase <= 0 || !ratePaise || ratePaise <= 0) {
    return 0;
  }
  const qtyThousandths = Math.round(Number(quantityBase) * 1000);
  const rate = Math.round(Number(ratePaise));
  return Math.round((qtyThousandths * rate) / 1000);
}

/**
 * Splits total GST taxPaise cleanly into integer CGST/SGST (intra-state) or IGST (inter-state),
 * guaranteeing cgstPaise + sgstPaise + igstPaise === taxPaise.
 */
export function splitGstTaxPaise(taxPaise, isInterState = false) {
  const safeTax = Math.max(0, Math.round(Number(taxPaise) || 0));
  if (isInterState) {
    return {
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: safeTax,
    };
  }
  const cgstPaise = Math.floor(safeTax / 2);
  const sgstPaise = safeTax - cgstPaise;
  return {
    cgstPaise,
    sgstPaise,
    igstPaise: 0,
  };
}

/**
 * Allocates an integer discountPaise proportionally across lines in integer paise,
 * giving any rounding remainder to the final line so the sum equals discountPaise exactly.
 */
export function allocateDiscountAcrossLinesPaise(lines = [], rawDiscountPaise = 0) {
  const grossList = lines.map((line) => {
    if (line.amountPaise !== undefined && line.amountPaise !== null && !isNaN(Number(line.amountPaise))) {
      return Math.max(0, Math.round(Number(line.amountPaise)));
    }
    return computeLineAmount(line.quantityBase ?? line.quantity, line.rateSnapshotPaise ?? 0);
  });

  const subtotalPaise = grossList.reduce((acc, g) => acc + g, 0);
  const discountPaise = Math.min(subtotalPaise, Math.max(0, Math.round(Number(rawDiscountPaise) || 0)));

  if (lines.length === 0) {
    return { subtotalPaise: 0, discountPaise: 0, lineDiscountList: [], lineNetList: [] };
  }

  if (discountPaise === 0 || subtotalPaise === 0) {
    return {
      subtotalPaise,
      discountPaise: 0,
      lineDiscountList: grossList.map(() => 0),
      lineNetList: grossList,
    };
  }

  let allocatedSum = 0;
  const lineDiscountList = grossList.map((lineGross, idx) => {
    let lineDiscount = 0;
    if (idx === grossList.length - 1) {
      lineDiscount = Math.min(lineGross, Math.max(0, discountPaise - allocatedSum));
    } else {
      lineDiscount = Math.min(
        lineGross,
        Math.max(0, Math.round((lineGross * discountPaise) / subtotalPaise))
      );
      allocatedSum += lineDiscount;
    }
    return lineDiscount;
  });

  const lineNetList = grossList.map((gross, idx) => gross - lineDiscountList[idx]);
  return { subtotalPaise, discountPaise, lineDiscountList, lineNetList };
}

/**
 * Computes draft totals, item count, unit count, and tax breakup (in integer paise)
 * after proportional line discount allocation.
 *
 * @param {Array<object>} lines - Array of bill draft line objects
 * @param {object} [config] - Billing configuration (ROUND_OFF_MODE, isInterState, etc.)
 * @param {number} [optDiscountPaise] - Optional approved discount in paise
 * @returns {object} { subtotalPaise, discountPaise, roundOffPaise, totalPaise, itemCount, unitCount, taxBreakup }
 */
export function computeTotals(lines = [], config = {}, optDiscountPaise) {
  const matchedLines = (lines || []).filter((l) => l.status === undefined || l.status === 'matched');
  const requestedDiscount =
    optDiscountPaise !== undefined ? optDiscountPaise : config && config.discountPaise;

  const { subtotalPaise, discountPaise, lineNetList } = allocateDiscountAcrossLinesPaise(
    matchedLines,
    requestedDiscount
  );

  let milliUnitSum = 0;
  const taxGroupMap = new Map(); // ratePercent -> { ratePercent, taxablePaise, taxPaise }

  matchedLines.forEach((line, idx) => {
    const qtyBase = Number(line.quantityBase) || 0;
    milliUnitSum += Math.round(qtyBase * 1000);

    const netPaise = lineNetList[idx] ?? 0;
    const taxRateRaw =
      line.taxRatePercent !== undefined && line.taxRatePercent !== null
        ? Number(line.taxRatePercent)
        : line.tax && line.tax.taxRatePercent !== undefined
          ? Number(line.tax.taxRatePercent)
          : null;

    if (taxRateRaw !== null && !isNaN(taxRateRaw) && taxRateRaw > 0) {
      const taxablePaise = Math.round((netPaise * 100) / (100 + taxRateRaw));
      const taxPaise = netPaise - taxablePaise;

      const group = taxGroupMap.get(taxRateRaw) || {
        ratePercent: taxRateRaw,
        taxablePaise: 0,
        taxPaise: 0,
      };
      group.taxablePaise += taxablePaise;
      group.taxPaise += taxPaise;
      taxGroupMap.set(taxRateRaw, group);
    }
  });

  const afterDiscountPaise = Math.max(0, subtotalPaise - discountPaise);
  let roundOffPaise = 0;
  let totalPaise = afterDiscountPaise;

  const roundOffMode = (config && config.ROUND_OFF_MODE) || 'none';
  if (roundOffMode === 'nearest_rupee') {
    const roundedTarget = Math.round(afterDiscountPaise / 100) * 100;
    roundOffPaise = roundedTarget - afterDiscountPaise;
    totalPaise = roundedTarget;
  }

  totalPaise = Math.max(0, totalPaise);
  const unitCount = Math.round(milliUnitSum) / 1000;
  const isInterState = Boolean(config && config.isInterState);

  const taxBreakup = Array.from(taxGroupMap.values())
    .map((group) => ({
      ratePercent: group.ratePercent,
      taxablePaise: group.taxablePaise,
      taxPaise: group.taxPaise,
      ...splitGstTaxPaise(group.taxPaise, isInterState),
    }))
    .sort((a, b) => a.ratePercent - b.ratePercent);

  return {
    subtotalPaise,
    discountPaise,
    roundOffPaise,
    totalPaise,
    itemCount: matchedLines.length,
    unitCount,
    taxBreakup,
  };
}

/**
 * Computes discount and allocates it proportionally across line items (BRD APR-01, BIL-06).
 *
 * @param {object} params
 * @param {Array<object>} [params.lines] - Matched lines array (optional)
 * @param {number} params.lineGrossPaise - Sum of line gross amounts in paise
 * @param {number} [params.discountAmountPaise] - Direct discount in paise
 * @param {number} [params.discountPercent] - Discount percentage (e.g. 5 or 10.5)
 * @returns {{ discountPaise: number, allocation: Array<{ lineId: string|null, discountPaise: number }> }}
 */
export function computeDiscount({
  lines = [],
  lineGrossPaise = 0,
  discountAmountPaise,
  discountPercent,
}) {
  const eligibleLines = (lines || []).filter((l) => l.status === 'matched');
  let gross = Math.round(Number(lineGrossPaise) || 0);
  if (!gross && eligibleLines.length > 0) {
    gross = eligibleLines.reduce((sum, l) => sum + Math.round(Number(l.amountPaise) || 0), 0);
  }

  let discountPaise = 0;
  if (discountPercent !== undefined && discountPercent !== null) {
    const pct = Math.max(0, Math.min(100, Number(discountPercent)));
    const bps = Math.round(pct * 100);
    discountPaise = Math.round((gross * bps) / 10000);
  } else if (discountAmountPaise !== undefined && discountAmountPaise !== null) {
    discountPaise = Math.min(gross, Math.max(0, Math.round(Number(discountAmountPaise))));
  }

  const { discountPaise: resolvedDiscount, lineDiscountList } = allocateDiscountAcrossLinesPaise(
    eligibleLines,
    discountPaise
  );

  const allocation = eligibleLines.map((line, i) => ({
    lineId: line.lineId ? line.lineId.toString() : line._id ? line._id.toString() : null,
    discountPaise: eligibleLines.length > 0 && gross > 0 && resolvedDiscount > 0 ? lineDiscountList[i] : 0,
  }));

  return {
    discountPaise: resolvedDiscount,
    allocation,
  };
}

/**
 * Builds a deterministic cryptographic signature of draft lines (BRD APR-03).
 * Stable concat of sorted (lineId + qty + unitType + itemId + sellingPricePaise) hashed with sha256.
 *
 * @param {object} draft - Bill draft document or plain object
 * @returns {string} SHA-256 hex string
 */
export function buildLineSignature(draft) {
  const lines = (draft && draft.lines) || [];
  const parts = lines
    .filter((l) => l.status === 'matched')
    .map((l) => {
      const lineId = String(l.lineId || l._id || '');
      const qty = String(l.quantity || 0);
      const unitType = String(l.unitType || '');
      const itemId = String(l.itemId?._id || l.itemId || '');
      const sellingPricePaise = String(
        l.rateSnapshotPaise || l.sellingPricePaise || l.amountPaise || 0
      );
      return `${lineId}:${qty}:${unitType}:${itemId}:${sellingPricePaise}`;
    })
    .sort();

  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}

/**
 * Computes credit impact of a bill draft on customer's credit standing.
 * BR-05: newOutstanding = currentOutstanding + billTotal; availableCreditAfter = creditLimit - newOutstanding.
 *
 * @param {object} params
 * @param {number} params.outstandingPaise - Current customer outstanding in paise
 * @param {number} params.creditLimitPaise - Customer credit limit in paise
 * @param {number} params.totalPaise - Current bill total in paise
 * @returns {object} { newOutstandingPaise, availableCreditAfterPaise, overLimit }
 */
export function computeCreditImpact({
  outstandingPaise = 0,
  creditLimitPaise = 0,
  totalPaise = 0,
}) {
  const currentOutstanding = Math.max(0, Math.round(Number(outstandingPaise) || 0));
  const creditLimit = Math.max(0, Math.round(Number(creditLimitPaise) || 0));
  const billTotal = Math.max(0, Math.round(Number(totalPaise) || 0));

  const newOutstandingPaise = currentOutstanding + billTotal;
  const availableCreditAfterPaise = creditLimit - newOutstandingPaise;
  const overLimit = newOutstandingPaise > creditLimit;

  return {
    newOutstandingPaise,
    availableCreditAfterPaise,
    overLimit,
  };
}

export default {
  computeLineAmount,
  splitGstTaxPaise,
  allocateDiscountAcrossLinesPaise,
  computeTotals,
  computeDiscount,
  buildLineSignature,
  computeCreditImpact,
};
