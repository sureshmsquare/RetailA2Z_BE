import mongoose from 'mongoose';
import Invoice, { formatInvoiceForResponse } from '../models/Invoice.js';
import Receipt, { formatReceiptForResponse } from '../models/Receipt.js';
import BillDraft from '../models/BillDraft.js';
import StockMovement from '../models/StockMovement.js';
import Counter, { INVOICE_NO_COUNTER_KEY, RECEIPT_NO_COUNTER_KEY } from '../models/Counter.js';
import Item from '../models/Item.js';
import Customer from '../models/Customer.js';
import Store from '../models/Store.js';
import billingService from './billingService.js';
import stockService from './stockService.js';
import auditService from './auditService.js';
import { scopeToStore } from '../middleware/auth.js';
import { AppError } from '../utils/AppError.js';
import { toPaise, toRupees } from '../utils/money.js';
import { paginateQuery } from '../utils/pagination.js';
import {
  allocateDiscountAcrossLinesPaise,
  computeTotals,
  buildLineSignature,
  splitGstTaxPaise,
} from '../utils/billTotals.js';
import {
  addDaysInStoreTz,
  getStoreToday,
  getStoreDayRangeUtc,
  shiftStoreDateString,
} from '../utils/storeDate.js';
import { exportToExcelBuffer } from '../utils/excelExport.js';
import { assertDraftAccess } from '../utils/draftAccess.js';
import {
  GST_SUPPLY_TYPES,
  formatPlaceOfSupply,
  isValidNonEmptyGstin,
  resolveGstStateCode,
  resolveGstUqc,
} from '../utils/gstRules.js';

/**
 * Generates an auto-incremented, collision-free invoiceNumber (e.g. INV-000001) for the store.
 */
export async function generateUniqueInvoiceNumber(storeId, session = null) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const filter = scopeToStore({ key: INVOICE_NO_COUNTER_KEY }, storeObjectId);

  for (let attempt = 0; attempt < 50; attempt++) {
    let counter = await Counter.findOneAndUpdate(
      filter,
      { $inc: { seq: 1 } },
      { new: true, session: session || undefined }
    );

    if (!counter) {
      try {
        await Counter.updateOne(
          filter,
          { $setOnInsert: { storeId: storeObjectId, key: INVOICE_NO_COUNTER_KEY, seq: 0 } },
          { upsert: true, session: session || undefined }
        );
      } catch (err) {
        if (!err || err.code !== 11000) throw err;
      }
      counter = await Counter.findOneAndUpdate(
        filter,
        { $inc: { seq: 1 } },
        { new: true, session: session || undefined }
      );
    }

    const candidate = `INV-${String(counter.seq).padStart(6, '0')}`;
    const exists = await Invoice.exists(
      scopeToStore({ invoiceNumber: candidate }, storeObjectId)
    ).session(session || null);

    if (!exists) {
      return candidate;
    }
  }

  throw new AppError('Failed to allocate a unique invoice number after multiple attempts.', 500);
}

/**
 * Generates an auto-incremented, collision-free receiptNumber (e.g. REC-000001) for the store.
 */
export async function generateUniqueReceiptNumber(storeId, session = null) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const filter = scopeToStore({ key: RECEIPT_NO_COUNTER_KEY }, storeObjectId);

  for (let attempt = 0; attempt < 50; attempt++) {
    let counter = await Counter.findOneAndUpdate(
      filter,
      { $inc: { seq: 1 } },
      { new: true, session: session || undefined }
    );

    if (!counter) {
      try {
        await Counter.updateOne(
          filter,
          { $setOnInsert: { storeId: storeObjectId, key: RECEIPT_NO_COUNTER_KEY, seq: 0 } },
          { upsert: true, session: session || undefined }
        );
      } catch (err) {
        if (!err || err.code !== 11000) throw err;
      }
      counter = await Counter.findOneAndUpdate(
        filter,
        { $inc: { seq: 1 } },
        { new: true, session: session || undefined }
      );
    }

    const candidate = `REC-${String(counter.seq).padStart(6, '0')}`;
    const exists = await Receipt.exists(
      scopeToStore({ receiptNumber: candidate }, storeObjectId)
    ).session(session || null);

    if (!exists) {
      return candidate;
    }
  }

  throw new AppError('Failed to allocate a unique receipt number after multiple attempts.', 500);
}

/**
 * Atomic Posting Operation:
 * Converts a ready-to-submit BillDraft into an Invoice, records Stock Movements,
 * creates counter Receipts, and links the records.
 * Implements repeat-safe idempotency (UAT-08, UAT-10).
 */
export async function postDraftBill({
  storeId,
  draftId,
  actor,
  userRole = 'admin',
  paymentDetails = {},
  expectedVersion,
}) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const draftObjectId = new mongoose.Types.ObjectId(String(draftId));

  // 1. Fetch draft scoped to store and store details (timezone + gstin for intra/inter-state GST)
  const [draft, store] = await Promise.all([
    BillDraft.findOne(scopeToStore({ _id: draftObjectId }, storeObjectId)),
    Store.findById(storeObjectId).select('timezone gstin address').lean(),
  ]);
  const storeTimezone = store?.timezone || 'Asia/Kolkata';

  if (!draft) {
    throw new AppError('Bill draft not found', 404);
  }

  assertDraftAccess(draft, actor, userRole, storeObjectId);

  // 2. Check for duplicate submission / idempotency retry (UAT-08)
  if (draft.status === 'posted' || draft.invoiceId) {
    const existingInvoice = await Invoice.findOne(
      scopeToStore({ _id: draft.invoiceId }, storeObjectId)
    );
    if (existingInvoice) {
      return {
        invoice: formatInvoiceForResponse(existingInvoice, userRole, storeTimezone),
        isDuplicate: true,
        message: 'Draft has already been posted.',
      };
    }
  }

  if (draft.status === 'discarded') {
    throw new AppError('Discarded draft cannot be posted.', 400);
  }

  // Version check & Discount approval snapshot validation (BRD APR-03, UAT-04)
  const expVer = expectedVersion !== undefined ? expectedVersion : paymentDetails.expectedVersion;
  if (expVer !== undefined && draft.version !== Number(expVer)) {
    throw new AppError('DRAFT_VERSION_MISMATCH', 409, {
      code: 'DRAFT_VERSION_MISMATCH',
      currentVersion: draft.version,
    });
  }

  if (
    draft.discountStatus === 'approved' &&
    (!draft.discountApprovalSnapshot || draft.discountApprovalSnapshot.version !== draft.version)
  ) {
    throw new AppError('APPROVAL_INVALIDATED', 409, {
      code: 'APPROVAL_INVALIDATED',
      currentVersion: draft.version,
    });
  }

  if (
    draft.creditOverrideStatus === 'approved' &&
    (!draft.creditOverrideApprovalSnapshot ||
      draft.creditOverrideApprovalSnapshot.version !== draft.version ||
      draft.creditOverrideApprovalSnapshot.lineSignature !== buildLineSignature(draft))
  ) {
    throw new AppError('CREDIT_OVERRIDE_INVALIDATED', 409, {
      code: 'CREDIT_OVERRIDE_INVALIDATED',
      currentVersion: draft.version,
    });
  }

  // 3. Enrich & validate draft state
  const valContext = await billingService.buildValidationContext(storeObjectId, draft);
  const validation = valContext.validation || {};

  if (!validation.readyToSubmit) {
    const hardBlocker = (validation.blockers || []).find((b) => b.ruleTriggered === 'hard_block');
    if (hardBlocker) {
      throw new AppError('CREDIT_HARD_BLOCK', 422, {
        code: 'CREDIT_HARD_BLOCK',
        message: hardBlocker.message,
      });
    }
    const firstBlocker = validation.blockers && validation.blockers[0];
    const msg = firstBlocker ? firstBlocker.message : 'Draft is not ready to submit.';
    throw new AppError(`Cannot post bill: ${msg}`, 400);
  }

  const matchedLines = (draft.lines || []).filter((l) => l.status === 'matched');
  if (matchedLines.length === 0) {
    throw new AppError('Cannot post bill: Draft has no matched items.', 400);
  }

  // 4. Live stock balance check immediately before posting (BRD INV-01, UAT-10)
  const itemIds = matchedLines.map((l) => l.itemId.toString());
  const liveStockBalances = await stockService.getStockBalances(storeObjectId, itemIds);

  const totalRequestedByItem = new Map();
  for (const line of matchedLines) {
    const idStr = line.itemId.toString();
    const prevMilli = Math.round((totalRequestedByItem.get(idStr) || 0) * 1000);
    const addMilli = Math.round((Number(line.quantityBase) || 0) * 1000);
    totalRequestedByItem.set(idStr, (prevMilli + addMilli) / 1000);
  }

  for (const [idStr, reqQty] of totalRequestedByItem.entries()) {
    const available = Number(liveStockBalances[idStr]) || 0;
    if (reqQty > available) {
      const lineItem = matchedLines.find((l) => l.itemId.toString() === idStr);
      const name = lineItem?.itemName || lineItem?.productCode || idStr;
      throw new AppError(
        `Cannot post bill: Insufficient stock for "${name}". Requested: ${reqQty}, Available: ${available}.`,
        400
      );
    }
  }

  // 5. Customer & Credit checks
  let customerDoc = null;
  let dueDate = null;
  const postingDate = new Date();
  const isCreditBill = draft.billType === 'credit';

  if (draft.customerId) {
    customerDoc = await Customer.findOne(
      scopeToStore({ _id: draft.customerId }, storeObjectId)
    );
    if (!customerDoc || !customerDoc.isActive) {
      throw new AppError('Selected customer is inactive or not found.', 400);
    }

    if (isCreditBill && !customerDoc.creditEnabled) {
      throw new AppError(`Customer "${customerDoc.name}" is not eligible for credit billing.`, 400);
    }

    const creditDays = customerDoc.creditDays ?? 15;
    dueDate = addDaysInStoreTz(postingDate, creditDays, storeTimezone);
  } else if (isCreditBill) {
    throw new AppError('Credit bill requires an identified customer.', 400);
  }

  // 6. Payment & Settlement breakdown calculation
  const effectiveDraftDiscountPaise =
    draft.discountStatus === 'approved'
      ? Math.max(0, Math.round(Number(draft.discountPaise) || 0))
      : 0;
  const prePostTotals = computeTotals(
    matchedLines,
    valContext.config,
    effectiveDraftDiscountPaise
  );
  const totalPaise = prePostTotals?.totalPaise ?? (Number(draft.totalPaise) || 0);
  const requestedMode = String(paymentDetails.mode || (isCreditBill ? 'CREDIT' : 'CASH')).toUpperCase();

  let amountReceivedPaise = 0;
  if (paymentDetails.amountReceivedPaise !== undefined) {
    amountReceivedPaise = Number(paymentDetails.amountReceivedPaise);
  } else if (paymentDetails.amountReceived !== undefined) {
    amountReceivedPaise = toPaise(paymentDetails.amountReceived);
  } else {
    amountReceivedPaise = isCreditBill ? 0 : totalPaise;
  }

  let paidPaise = 0;
  let balancePaise = 0;
  let changeReturnedPaise = 0;
  let settlementStatus = 'settled';

  if (!isCreditBill) {
    // Cash bill / Immediate settlement
    if (amountReceivedPaise < totalPaise) {
      throw new AppError(
        `Cash bill requires full counter settlement. Amount received (Rs ${toRupees(amountReceivedPaise)}) is less than total (Rs ${toRupees(totalPaise)}).`,
        400
      );
    }
    paidPaise = totalPaise;
    balancePaise = 0;
    changeReturnedPaise = Math.max(0, amountReceivedPaise - totalPaise);
    settlementStatus = 'settled';
    dueDate = null;
  } else {
    // Credit bill / Partial or Full Credit
    paidPaise = Math.min(totalPaise, Math.max(0, amountReceivedPaise));
    balancePaise = Math.max(0, totalPaise - paidPaise);
    changeReturnedPaise = Math.max(0, amountReceivedPaise - totalPaise);

    if (balancePaise === 0) {
      settlementStatus = 'settled';
    } else if (paidPaise > 0) {
      settlementStatus = 'part_paid';
    } else {
      settlementStatus = 'unpaid';
    }
  }

  // 7. Atomic Execution (BRD Section 11)
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    // Re-fetch draft inside transaction to verify version and lock against concurrent posts (BRD APR-03, UAT-04)
    const txDraft = await BillDraft.findOne(
      scopeToStore({ _id: draftObjectId }, storeObjectId)
    ).session(session || null);

    if (!txDraft) {
      throw new AppError('Bill draft not found', 404);
    }

    if (txDraft.status === 'posted' || txDraft.invoiceId) {
      const existingInvoice = await Invoice.findOne(
        scopeToStore({ _id: txDraft.invoiceId }, storeObjectId)
      ).session(session || null);
      if (existingInvoice) {
        return {
          invoice: formatInvoiceForResponse(existingInvoice, userRole, storeTimezone),
          isDuplicate: true,
          message: 'Draft has already been posted.',
        };
      }
    }

    if (expVer !== undefined && txDraft.version !== Number(expVer)) {
      throw new AppError('DRAFT_VERSION_MISMATCH', 409, {
        code: 'DRAFT_VERSION_MISMATCH',
        currentVersion: txDraft.version,
      });
    }

    if (
      txDraft.discountStatus === 'approved' &&
      (!txDraft.discountApprovalSnapshot || txDraft.discountApprovalSnapshot.version !== txDraft.version)
    ) {
      throw new AppError('APPROVAL_INVALIDATED', 409, {
        code: 'APPROVAL_INVALIDATED',
        currentVersion: txDraft.version,
      });
    }

    if (
      txDraft.creditOverrideStatus === 'approved' &&
      (!txDraft.creditOverrideApprovalSnapshot ||
        txDraft.creditOverrideApprovalSnapshot.version !== txDraft.version ||
        txDraft.creditOverrideApprovalSnapshot.lineSignature !== buildLineSignature(txDraft))
    ) {
      throw new AppError('CREDIT_OVERRIDE_INVALIDATED', 409, {
        code: 'CREDIT_OVERRIDE_INVALIDATED',
        currentVersion: txDraft.version,
      });
    }

    if (isCreditBill && draft.customerId) {
      const liveCustomer = await Customer.findOne(
        scopeToStore({ _id: draft.customerId }, storeObjectId)
      ).session(session);

      if (!liveCustomer || !liveCustomer.isActive || !liveCustomer.creditEnabled || liveCustomer.creditRestricted) {
        throw new AppError('CREDIT_HARD_BLOCK', 422, {
          code: 'CREDIT_HARD_BLOCK',
          message: 'Customer account is deactivated, credit-restricted, or not approved for credit.',
        });
      }
    }

    const invoiceNumber = await generateUniqueInvoiceNumber(storeObjectId, session);

    // Ensure Item map contains purchasePricePaise/tax metadata even if buildValidationContext was partially mocked
    const itemsMap =
      valContext.itemsMap instanceof Map ? new Map(valContext.itemsMap) : new Map();
    const missingItemIds = matchedLines
      .map((l) => (l.itemId ? String(l.itemId) : null))
      .filter((idStr) => idStr && !itemsMap.has(idStr) && mongoose.Types.ObjectId.isValid(idStr));

    if (missingItemIds.length > 0) {
      const missingItems = await Item.find(
        scopeToStore(
          { _id: { $in: missingItemIds.map((id) => new mongoose.Types.ObjectId(id)) } },
          storeObjectId
        )
      )
        .select('purchasePrice purchasePricePaise sellingUnit tax')
        .session(session || null)
        .lean();
      for (const it of missingItems) {
        itemsMap.set(String(it._id), it);
      }
    }

    const supplierGstin = String(store?.gstin || '').trim().toUpperCase();
    const supplierStateCode =
      resolveGstStateCode(supplierGstin) ||
      resolveGstStateCode(store?.address?.state);

    const rawCustGstin = String(customerDoc?.gstNumber || '').trim().toUpperCase();
    if (rawCustGstin && !isValidNonEmptyGstin(rawCustGstin)) {
      throw new AppError('Selected customer has an invalid GSTIN for GST invoice posting.', 400);
    }
    const buyerRegistered = Boolean(rawCustGstin);

    const explicitPosRaw =
      paymentDetails.placeOfSupplyCode ??
      paymentDetails.placeOfSupplyState ??
      txDraft.placeOfSupplyCode ??
      txDraft.placeOfSupplyState;
    const explicitPosCode = explicitPosRaw ? resolveGstStateCode(explicitPosRaw) : '';
    if (explicitPosRaw && !explicitPosCode) {
      throw new AppError('Invalid place of supply state or code.', 400);
    }

    let buyerStateCode = '';
    let placeOfSupplyCode = '';
    let placeOfSupplySource;
    if (buyerRegistered) {
      buyerStateCode = rawCustGstin.slice(0, 2);
      placeOfSupplyCode = explicitPosCode || buyerStateCode;
      placeOfSupplySource = explicitPosCode ? 'explicit' : 'buyer_gstin';
    } else if (explicitPosCode) {
      buyerStateCode = explicitPosCode;
      placeOfSupplyCode = explicitPosCode;
      placeOfSupplySource = 'explicit';
    } else {
      const fallbackUnregStateCode =
        resolveGstStateCode(customerDoc?.stateCode || customerDoc?.state) ||
        resolveGstStateCode(txDraft.walkIn?.stateCode || txDraft.walkIn?.state);
      if (fallbackUnregStateCode) {
        buyerStateCode = fallbackUnregStateCode;
        placeOfSupplyCode = fallbackUnregStateCode;
        placeOfSupplySource = 'explicit';
      } else if (supplierStateCode) {
        placeOfSupplyCode = supplierStateCode;
        placeOfSupplySource = 'counter_store_default';
      }
    }

    const placeOfSupply = formatPlaceOfSupply(placeOfSupplyCode);
    const isInterState = Boolean(
      supplierStateCode && placeOfSupplyCode && supplierStateCode !== placeOfSupplyCode
    );

    const supplyTypeOverrides =
      paymentDetails.lineSupplyTypes && typeof paymentDetails.lineSupplyTypes === 'object'
        ? paymentDetails.lineSupplyTypes
        : {};

    // Enrich matched lines with immutable rate, supply type, HSN, UQC, and purchase cost snapshots
    const enrichedMatchedLines = matchedLines.map((line) => {
      const item = line.itemId ? itemsMap.get(String(line.itemId)) : null;

      const lineRateRaw = line.taxRatePercent;
      const itemRateRaw = item?.tax?.taxRatePercent;
      let taxRate = null;
      if (
        lineRateRaw !== undefined &&
        lineRateRaw !== null &&
        lineRateRaw !== '' &&
        Number.isFinite(Number(lineRateRaw))
      ) {
        taxRate = Number(lineRateRaw);
      } else if (
        itemRateRaw !== undefined &&
        itemRateRaw !== null &&
        itemRateRaw !== '' &&
        Number.isFinite(Number(itemRateRaw))
      ) {
        taxRate = Number(itemRateRaw);
      }

      if (taxRate === null || taxRate < 0 || taxRate > 100) {
        taxRate = null;
      }

      const lineIdKey = line.lineId ? String(line.lineId) : '';
      const rawSupply =
        (lineIdKey && supplyTypeOverrides[lineIdKey]) ??
        line.supplyType ??
        item?.tax?.supplyType ??
        '';
      const cleanSupply = rawSupply ? String(rawSupply).trim().toLowerCase() : '';
      if (cleanSupply && !GST_SUPPLY_TYPES.includes(cleanSupply)) {
        throw new AppError(`Invalid GST supply type '${rawSupply}'.`, 400);
      }
      if (cleanSupply && ['nil_rated', 'exempt', 'non_gst'].includes(cleanSupply) && taxRate > 0) {
        throw new AppError(
          `Supply type '${cleanSupply}' cannot have non-zero GST rate (${taxRate}%).`,
          400
        );
      }

      const resolvedSupplyType =
        taxRate !== null && taxRate > 0
          ? 'taxable'
          : cleanSupply || undefined;

      const rawPurchasePaise =
        item?.purchasePricePaise != null && Number.isFinite(Number(item.purchasePricePaise))
          ? Math.round(Number(item.purchasePricePaise))
          : null;
      const rawPurchaseRupees =
        item?.purchasePrice != null && Number.isFinite(Number(item.purchasePrice))
          ? Math.round(Number(item.purchasePrice) * 100)
          : null;
      // Record immutable valid positive costs as 'captured', explicitly proven zero costs as 'verified_zero',
      // and unset/ambiguous zero costs as null + 'unknown' so historical reports never substitute later Item prices.
      let costPricePaise = null;
      let costPriceStatus = 'unknown';
      if (rawPurchasePaise !== null && rawPurchasePaise > 0) {
        costPricePaise = rawPurchasePaise;
        costPriceStatus = 'captured';
      } else if (rawPurchaseRupees !== null && rawPurchaseRupees > 0) {
        costPricePaise = rawPurchaseRupees;
        costPriceStatus = 'captured';
      } else if (line.costPriceStatus === 'verified_zero' && (rawPurchasePaise === 0 || rawPurchaseRupees === 0)) {
        costPricePaise = 0;
        costPriceStatus = 'verified_zero';
      }

      const hsnCode = String(line.hsnCode || item?.tax?.hsnCode || '').trim();
      const uqc = resolveGstUqc(line.uqc || line.unitLabel || item?.sellingUnit || 'PCS');

      return {
        line,
        item,
        taxRate,
        supplyType: resolvedSupplyType,
        costPricePaise,
        costPriceStatus,
        hsnCode,
        uqc,
      };
    });

    const effectiveDiscountPaise =
      txDraft.discountStatus === 'approved'
        ? Math.max(0, Math.round(Number(txDraft.discountPaise) || 0))
        : 0;

    const linesForTotals = enrichedMatchedLines.map((e) => ({
      ...(e.line.toObject ? e.line.toObject() : e.line),
      taxRatePercent: e.taxRate,
    }));

    const { lineNetList } = allocateDiscountAcrossLinesPaise(
      linesForTotals,
      effectiveDiscountPaise
    );

    // Build line item snapshots (with exact post-discount tax split and frozen costPricePaise)
    const invoiceLines = enrichedMatchedLines.map((entry, idx) => {
      const { line, taxRate, supplyType, costPricePaise, costPriceStatus, hsnCode, uqc } = entry;
      const amountPaise = Math.max(0, Math.round(Number(line.amountPaise) || 0));
      const netPaise = lineNetList[idx] ?? amountPaise;

      let taxablePaise = netPaise;
      let taxPaise = 0;

      if (taxRate !== null && taxRate > 0) {
        taxablePaise = Math.round((netPaise * 100) / (100 + taxRate));
        taxPaise = netPaise - taxablePaise;
      }

      const taxSplit = splitGstTaxPaise(taxPaise, isInterState);

      return {
        lineId: line.lineId || new mongoose.Types.ObjectId(),
        itemId: line.itemId,
        productCode: line.productCode,
        itemName: line.itemName,
        specText: line.specText || '',
        unitType: line.unitType,
        unitLabel: line.unitLabel || 'PCS',
        unitsPerPack: Number(line.unitsPerPack) || 1,
        quantity: Number(line.quantity),
        quantityBase: Number(line.quantityBase),
        rateSnapshotPaise: Math.round(Number(line.rateSnapshotPaise) || 0),
        amountPaise,
        costPricePaise,
        costPriceStatus,
        hsnCode,
        uqc,
        ...(supplyType ? { supplyType } : {}),
        ...(taxRate !== null ? { taxRatePercent: taxRate } : {}),
        taxablePaise,
        taxPaise,
        cgstPaise: taxSplit.cgstPaise,
        sgstPaise: taxSplit.sgstPaise,
        igstPaise: taxSplit.igstPaise,
      };
    });

    const computedTotals = computeTotals(
      linesForTotals,
      { ...(valContext.config || {}), isInterState },
      effectiveDiscountPaise
    );

    // Build taxBreakup directly from invoiceLines so header & line sums always agree
    const breakupByRate = new Map();
    for (const invLine of invoiceLines) {
      if (!(invLine.taxRatePercent > 0)) continue;
      const existing = breakupByRate.get(invLine.taxRatePercent) || {
        ratePercent: invLine.taxRatePercent,
        taxablePaise: 0,
        taxPaise: 0,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 0,
      };
      existing.taxablePaise += invLine.taxablePaise;
      existing.taxPaise += invLine.taxPaise;
      existing.cgstPaise += invLine.cgstPaise;
      existing.sgstPaise += invLine.sgstPaise;
      existing.igstPaise += invLine.igstPaise;
      breakupByRate.set(invLine.taxRatePercent, existing);
    }

    const subtotalPaise =
      computedTotals?.subtotalPaise ??
      invoiceLines.reduce((acc, l) => acc + l.amountPaise, 0);
    const discountPaise = computedTotals?.discountPaise ?? effectiveDiscountPaise;
    const roundOffPaise = computedTotals?.roundOffPaise ?? 0;
    const snapshotTotalPaise =
      computedTotals?.totalPaise ?? Math.max(0, subtotalPaise - discountPaise + roundOffPaise);

    // Build totals snapshot
    const totalsSnapshot = {
      subtotalPaise,
      discountPaise,
      roundOffPaise,
      totalPaise: snapshotTotalPaise,
      itemCount: invoiceLines.length,
      unitCount:
        computedTotals?.unitCount ??
        Math.round(
          invoiceLines.reduce((acc, l) => acc + Math.round((Number(l.quantityBase) || 0) * 1000), 0)
        ) / 1000,
      taxBreakup: [...breakupByRate.values()].sort((a, b) => a.ratePercent - b.ratePercent),
    };

    // Build customer/walkIn snapshot
    let customerSnapshot = null;
    let walkInSnapshot = null;

    if (customerDoc) {
      customerSnapshot = {
        customerId: customerDoc._id,
        customerCode: customerDoc.customerCode || '',
        name: customerDoc.name,
        mobile: customerDoc.mobile,
        locality: customerDoc.locality || '',
        businessName: customerDoc.businessName || '',
        gstNumber: rawCustGstin,
        state: customerDoc.state || '',
        stateCode: customerDoc.stateCode || buyerStateCode || '',
      };
    } else {
      walkInSnapshot = {
        name: draft.walkIn?.name || 'Walk-in Customer',
        mobile: draft.walkIn?.mobile || '',
        state: draft.walkIn?.state || '',
        stateCode: draft.walkIn?.stateCode || placeOfSupplyCode || '',
      };
    }

    // Build payment snapshot
    const paymentSnapshot = {
      mode: isCreditBill && paidPaise === 0 ? 'CREDIT' : requestedMode,
      amountReceivedPaise,
      paidPaise,
      balancePaise,
      changeReturnedPaise,
      reference: paymentDetails.reference || '',
      notes: paymentDetails.notes || '',
    };

    // 8. Create & save Invoice
    const invoice = new Invoice({
      storeId: storeObjectId,
      invoiceNumber,
      draftId: draft._id,
      draftNumber: draft.draftNumber,
      postingDate,
      billType: draft.billType,
      settlementStatus,
      customer: customerSnapshot,
      walkIn: walkInSnapshot,
      lines: invoiceLines,
      totals: totalsSnapshot,
      payment: paymentSnapshot,
      dueDate,
      status: 'posted',
      supplierGstin,
      supplierStateCode,
      buyerRegistered,
      buyerStateCode,
      placeOfSupplyCode,
      placeOfSupply,
      ...(placeOfSupplySource ? { placeOfSupplySource } : {}),
      isInterState,
      createdBy: {
        id: actor._id || actor.id,
        name: actor.name || 'Staff',
        role: actor.role || userRole,
      },
    });

    await invoice.save({ session: session || undefined });

    // 9. Create Stock Movement records (SALE) for each line item (BRD INV-01)
    const stockMovements = invoiceLines.map((line) => ({
      storeId: storeObjectId,
      itemId: line.itemId,
      type: 'SALE',
      quantityBase: -Math.abs(line.quantityBase),
      effectiveDate: invoice.postingDate,
      reference: invoice.invoiceNumber,
      reason: `Sale ${invoice.invoiceNumber}`,
      sourceType: 'Sale',
      sourceId: invoice._id,
      sourceLineId: line.lineId,
      createdBy: {
        id: actor._id || actor.id,
        name: actor.name || 'Staff',
        role: actor.role || userRole,
      },
      createdAt: new Date(),
    }));

    await StockMovement.insertMany(stockMovements, { session: session || undefined });

    // 10. Create initial Receipt if any amount was received at the counter
    let receiptDoc = null;
    if (paidPaise > 0) {
      const receiptNumber = await generateUniqueReceiptNumber(storeObjectId, session);
      receiptDoc = new Receipt({
        storeId: storeObjectId,
        receiptNumber,
        invoiceId: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        customerId: customerDoc ? customerDoc._id : null,
        receiptDate: invoice.postingDate,
        amountPaise: paidPaise,
        mode: ['CASH', 'UPI', 'CARD'].includes(requestedMode) ? requestedMode : 'CASH',
        reference: paymentDetails.reference || '',
        notes: paymentDetails.notes || '',
        collectedBy: {
          id: actor._id || actor.id,
          name: actor.name || 'Staff',
          role: actor.role || userRole,
        },
        status: 'confirmed',
      });

      await receiptDoc.save({ session: session || undefined });
    }

    // 11. Mark Draft as posted
    draft.status = 'posted';
    draft.invoiceId = invoice._id;
    await draft.save({ session: session || undefined });

    // 12. Audit log
    await auditService.log({
      storeId: storeObjectId,
      actor,
      action: 'POST_BILL',
      entity: 'Invoice',
      entityId: invoice._id,
      after: {
        invoiceNumber: invoice.invoiceNumber,
        draftNumber: draft.draftNumber,
        total: toRupees(totalPaise),
        settlementStatus,
        paid: toRupees(paidPaise),
      },
    });

    if (session) {
      await session.commitTransaction();
    }

    return {
      invoice: formatInvoiceForResponse(invoice, userRole, storeTimezone),
      receipt: receiptDoc ? formatReceiptForResponse(receiptDoc) : null,
      isDuplicate: false,
    };
  } catch (err) {
    if (session) {
      await session.abortTransaction();
    }
    throw err;
  } finally {
    if (session) {
      session.endSession();
    }
  }
}

/**
 * Retrieves a single posted invoice by ID.
 */
export async function getInvoiceById({ storeId, invoiceId, actor, userRole = 'admin' }) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const invoiceObjectId = new mongoose.Types.ObjectId(String(invoiceId));

  const [invoice, store] = await Promise.all([
    Invoice.findOne(scopeToStore({ _id: invoiceObjectId }, storeObjectId)),
    Store.findById(storeObjectId).select('timezone').lean(),
  ]);

  if (!invoice) {
    throw new AppError('Invoice not found', 404);
  }

  const storeTimezone = store?.timezone || 'Asia/Kolkata';
  return formatInvoiceForResponse(invoice, userRole, storeTimezone);
}

function buildPostingDateRangeFilter(query = {}, storeTimezone = 'Asia/Kolkata') {
  const period = String(query.period || '').trim().toLowerCase();
  const isDateOnly = (val) => /^\d{4}-\d{2}-\d{2}$/.test(String(val).trim());

  if (period === 'today' || period === 'week') {
    const todayStr = getStoreToday(storeTimezone).isoDateString;
    const { endUtc } = getStoreDayRangeUtc(todayStr, storeTimezone);

    if (period === 'today') {
      const { startUtc } = getStoreDayRangeUtc(todayStr, storeTimezone);
      return { $gte: startUtc, $lt: endUtc };
    }

    const [ty, tm, td] = todayStr.split('-').map(Number);
    const dayOfWeek = (new Date(Date.UTC(ty, tm - 1, td)).getUTCDay() + 6) % 7;
    const weekStartStr = shiftStoreDateString(todayStr, -dayOfWeek);
    const { startUtc } = getStoreDayRangeUtc(weekStartStr, storeTimezone);
    return { $gte: startUtc, $lt: endUtc };
  }

  if (query.fromDate || query.toDate) {
    const range = {};
    if (query.fromDate) {
      const rawFrom = String(query.fromDate).trim();
      range.$gte = isDateOnly(rawFrom)
        ? getStoreDayRangeUtc(rawFrom, storeTimezone).startUtc
        : new Date(rawFrom);
    }
    if (query.toDate) {
      const rawTo = String(query.toDate).trim();
      if (isDateOnly(rawTo)) {
        range.$lt = getStoreDayRangeUtc(rawTo, storeTimezone).endUtc;
      } else {
        range.$lte = new Date(rawTo);
      }
    }
    return range;
  }

  return null;
}

function buildInvoiceListFilter(storeObjectId, query = {}, storeTimezone = 'Asia/Kolkata') {
  const filter = scopeToStore({}, storeObjectId);

  if (query.billType && query.billType !== 'all') {
    filter.billType = query.billType;
  }
  if (query.settlementStatus && query.settlementStatus !== 'all') {
    filter.settlementStatus = query.settlementStatus;
  }
  if (query.customerId) {
    filter['customer.customerId'] = new mongoose.Types.ObjectId(String(query.customerId));
  }

  const postingDateFilter = buildPostingDateRangeFilter(query, storeTimezone);
  if (postingDateFilter) {
    filter.postingDate = postingDateFilter;
  }

  if (query.search && String(query.search).trim()) {
    const s = String(query.search).trim();
    const regex = new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [
      { invoiceNumber: regex },
      { draftNumber: regex },
      { 'customer.name': regex },
      { 'customer.mobile': regex },
      { 'walkIn.name': regex },
      { 'walkIn.mobile': regex },
    ];
  }

  return filter;
}

function formatInvoiceDateTimeForExport(dateVal, storeTimezone = 'Asia/Kolkata') {
  if (!dateVal) return '—';
  const date = dateVal instanceof Date ? dateVal : new Date(dateVal);
  if (isNaN(date.getTime())) return '—';

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: storeTimezone,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(date);

  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  const dayPeriod = get('dayPeriod').toUpperCase();
  return `${get('day')} ${get('month')} ${get('year')}, ${get('hour')}:${get('minute')} ${dayPeriod}`;
}

function getExportCustomerName(inv) {
  if (inv?.customer?.name) return inv.customer.name;
  const rawWalkIn = inv?.walkIn?.name ? String(inv.walkIn.name).trim() : '';
  if (!rawWalkIn || rawWalkIn.toLowerCase() === 'walk-in customer' || rawWalkIn.toLowerCase() === 'walk-in') {
    return 'Walk-in';
  }
  return rawWalkIn;
}

const EXPORT_STATUS_LABELS = {
  unpaid: 'Unpaid',
  part_paid: 'Part Paid',
  settled: 'Settled',
};

/**
 * Lists posted invoices for the store with filtering, searching, and pagination.
 */
export async function listInvoices({ storeId, actor, userRole = 'admin', query = {} }) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const store = await Store.findById(storeObjectId).select('timezone').lean();
  const storeTimezone = store?.timezone || 'Asia/Kolkata';

  const filter = buildInvoiceListFilter(storeObjectId, query, storeTimezone);

  const { docs: invoices, pagination } = await paginateQuery(Invoice, filter, {
    query,
    sort: { postingDate: -1, createdAt: -1 },
    lean: true,
  });

  return {
    data: invoices.map((inv) => formatInvoiceForResponse(inv, userRole, storeTimezone)),
    pagination,
  };
}

/**
 * Exports filtered posted invoices to an Excel (.xlsx) workbook for Admin users.
 * Columns: Invoice No., Date & Time, Customer, Bill Type, Amount, Status.
 */
export async function exportInvoicesExcel({ storeId, query = {} }) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const store = await Store.findById(storeObjectId).select('timezone name').lean();
  const storeTimezone = store?.timezone || 'Asia/Kolkata';

  const filter = buildInvoiceListFilter(storeObjectId, query, storeTimezone);

  const invoices = await Invoice.find(filter)
    .sort({ postingDate: -1, createdAt: -1 })
    .select('invoiceNumber postingDate createdAt customer walkIn billType totals.totalPaise settlementStatus')
    .lean();

  const rows = invoices.map((inv) => ({
    invoiceNumber: inv.invoiceNumber || '',
    dateTime: formatInvoiceDateTimeForExport(inv.postingDate || inv.createdAt, storeTimezone),
    customer: getExportCustomerName(inv),
    billType: inv.billType === 'credit' ? 'Credit' : 'Cash',
    amount: toRupees(inv.totals?.totalPaise) ?? 0,
    status: EXPORT_STATUS_LABELS[inv.settlementStatus] || inv.settlementStatus || 'Unknown',
  }));

  const todayIso = getStoreToday(storeTimezone).isoDateString;

  return exportToExcelBuffer({
    sheetName: 'Sales Invoices',
    columns: [
      { header: 'Invoice No.', key: 'invoiceNumber', width: 18 },
      { header: 'Date & Time', key: 'dateTime', width: 24 },
      { header: 'Customer', key: 'customer', width: 28 },
      { header: 'Bill Type', key: 'billType', width: 12 },
      { header: 'Amount', key: 'amount', width: 16, style: { numFmt: '₹#,##0.00' } },
      { header: 'Status', key: 'status', width: 14 },
    ],
    rows,
    filename: `retaila2z-sales-invoices-${todayIso}.xlsx`,
    rightAlignKeys: ['amount'],
  });
}

/**
 * Returns formatted print receipt data for thermal / counter printing (BRD Section 06).
 */
export async function getInvoicePrintData({ storeId, invoiceId, actor, userRole = 'admin' }) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const invoiceObjectId = new mongoose.Types.ObjectId(String(invoiceId));

  const [invoice, store] = await Promise.all([
    Invoice.findOne(scopeToStore({ _id: invoiceObjectId }, storeObjectId)),
    Store.findById(storeObjectId),
  ]);

  if (!invoice) {
    throw new AppError('Invoice not found', 404);
  }

  const storeTimezone = store?.timezone || 'Asia/Kolkata';
  const invoiceData = formatInvoiceForResponse(invoice, userRole, storeTimezone);

  const addr = store?.address;
  const formattedAddress = addr
    ? [addr.line1, addr.city, addr.state, addr.pincode].filter(Boolean).join(', ')
    : '';

  const receiptSettings = {
    billLayout: store?.receiptSettings?.billLayout || '80mm',
    signatoryName: store?.receiptSettings?.signatoryName || '',
    terms: store?.receiptSettings?.terms || '',
  };
  const authorisedSignature = store?.authorisedSignature ?? null;

  return {
    store: {
      name: store?.name || 'Retail Store',
      legalName: store?.legalName || '',
      address: formattedAddress,
      gstin: store?.gstin || '',
      phone: store?.phone || '',
      email: store?.email || '',
      receiptSettings,
      authorisedSignature,
    },
    receiptSettings,
    authorisedSignature,
    invoice: invoiceData,
  };
}

export default {
  generateUniqueInvoiceNumber,
  generateUniqueReceiptNumber,
  postDraftBill,
  getInvoiceById,
  listInvoices,
  exportInvoicesExcel,
  getInvoicePrintData,
};
