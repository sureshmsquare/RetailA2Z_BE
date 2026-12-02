/**
 * RetailA2Z Purchase Totals Utility
 *
 * Isolates line amount and purchase total calculations.
 * All computations use integer paise (quantities scaled in thousandths).
 */

/**
 * Computes the total amount in paise for a single purchase line:
 * Math.round((Math.round(quantity * 1000) * Math.round(costPaise)) / 1000).
 *
 * @param {Object} line
 * @param {number} line.quantity - Quantity purchased in chosen unitType
 * @param {number} line.costPaise - Cost in integer paise per chosen unit
 * @returns {number} Integer amount in paise
 */
export function computeLineAmount({ quantity, costPaise }) {
  const qty = Number(quantity);
  const cost = Number(costPaise);
  if (!Number.isFinite(qty) || !Number.isFinite(cost) || qty <= 0 || cost < 0) {
    return 0;
  }
  const qtyThousandths = Math.round(qty * 1000);
  const intCostPaise = Math.round(cost);
  return Math.round((qtyThousandths * intCostPaise) / 1000);
}

/**
 * Computes the total amount in integer paise for an entire purchase by summing line amounts.
 *
 * @param {Array<Object>} lines
 * @returns {number} Total amount in integer paise
 */
export function computePurchaseTotal(lines = []) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return 0;
  }
  return lines.reduce((total, line) => {
    const lineAmount =
      line.amountPaise !== undefined && line.amountPaise !== null
        ? Math.round(Number(line.amountPaise))
        : computeLineAmount(line);
    return total + (!Number.isFinite(lineAmount) ? 0 : lineAmount);
  }, 0);
}

export default {
  computeLineAmount,
  computePurchaseTotal,
};
