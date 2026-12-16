import mongoose from 'mongoose';
import Purchase, { computeInvoiceKey } from '../models/Purchase.js';
import Supplier from '../models/Supplier.js';
import Item from '../models/Item.js';
import Store from '../models/Store.js';
import User from '../models/User.js';
import StockMovement from '../models/StockMovement.js';
import Counter, { PURCHASE_NO_COUNTER_KEY } from '../models/Counter.js';
import stockService from './stockService.js';
import auditService from './auditService.js';
import { scopeToStore } from '../middleware/auth.js';
import { AppError } from '../utils/AppError.js';
import { toPaise, toRupees } from '../utils/money.js';
import { paginateQuery } from '../utils/pagination.js';
import { computeLineAmount, computePurchaseTotal } from '../utils/purchaseTotals.js';
import { getStoreToday } from '../utils/storeDate.js';
import { exportToExcelBuffer } from '../utils/excelExport.js';

const PURCHASE_STATUS_LABELS = {
  draft: 'Draft',
  partially_received: 'Partially Received',
  posted: 'Posted',
  cancelled: 'Cancelled',
};

function buildPurchaseListQuery(storeId, filters = {}) {
  const query = {};

  if (filters.supplierId && String(filters.supplierId).trim()) {
    if (mongoose.Types.ObjectId.isValid(String(filters.supplierId).trim())) {
      query.supplierId = new mongoose.Types.ObjectId(String(filters.supplierId).trim());
    }
  }

  if (filters.status && ['draft', 'partially_received', 'posted', 'cancelled'].includes(filters.status)) {
    query.status = filters.status;
  }

  if (filters.fromDate || filters.toDate) {
    query.receivedDate = {};
    if (filters.fromDate) {
      query.receivedDate.$gte = new Date(filters.fromDate);
    }
    if (filters.toDate) {
      query.receivedDate.$lte = new Date(filters.toDate);
    }
  }

  if (filters.search && String(filters.search).trim()) {
    const term = escapeRegex(String(filters.search).trim());
    const regex = new RegExp(term, 'i');
    query.$or = [{ purchaseNumber: regex }, { supplierInvoiceNo: regex }];
  }

  return scopeToStore(query, storeId);
}

function formatPurchaseDateForExport(dateVal, timezone = 'Asia/Kolkata') {
  if (!dateVal) return '—';
  const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
  if (isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: timezone,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(d);
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks if a given date is in the future based on the store's timezone (default: Asia/Kolkata).
 */
export function isDateInFuture(dateInput, timezone = 'Asia/Kolkata') {
  if (!dateInput) return false;
  const inputDate = new Date(dateInput);
  if (isNaN(inputDate.getTime())) return false;

  const now = new Date();
  const tz = timezone || 'Asia/Kolkata';

  let todayStr;
  let inputStr;
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    todayStr = formatter.format(now);
    inputStr = formatter.format(inputDate);
  } catch {
    // Fallback if timezone string is invalid
    todayStr = now.toISOString().slice(0, 10);
    inputStr = inputDate.toISOString().slice(0, 10);
  }

  return inputStr > todayStr;
}

/**
 * Atomically increments the purchase sequence counter for a store.
 */
async function incrementPurchaseNoCounter(storeId, session = null) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const filter = scopeToStore({ key: PURCHASE_NO_COUNTER_KEY }, storeObjectId);

  let counter = await Counter.findOneAndUpdate(
    filter,
    { $inc: { seq: 1 } },
    { new: true, session: session || undefined }
  );
  if (counter) {
    return counter.seq;
  }

  try {
    await Counter.updateOne(
      filter,
      {
        $setOnInsert: {
          storeId: storeObjectId,
          key: PURCHASE_NO_COUNTER_KEY,
          seq: 0,
        },
      },
      { upsert: true, session: session || undefined }
    );
  } catch (err) {
    if (!err || err.code !== 11000) {
      throw err;
    }
  }

  counter = await Counter.findOneAndUpdate(
    filter,
    { $inc: { seq: 1 } },
    { new: true, session: session || undefined }
  );
  return counter.seq;
}

/**
 * Formats a purchase document for API responses, including rupees conversions.
 */
export function formatPurchase(doc, movements = null) {
  if (!doc) return null;
  const obj = doc.toObject ? doc.toObject() : { ...doc };
  obj.id = String(obj._id);
  obj.totalRupees = toRupees(obj.totalPaise);
  obj.total = obj.totalRupees;

  if (Array.isArray(obj.lines)) {
    obj.lines = obj.lines.map((l) => {
      const lineObj = { ...l };
      lineObj.id = String(lineObj._id || lineObj.lineId);
      lineObj.cost = toRupees(lineObj.costPaise);
      lineObj.costRupees = lineObj.cost;
      lineObj.amount = toRupees(lineObj.amountPaise);
      lineObj.amountRupees = lineObj.amount;
      lineObj.receivedQty = Number(lineObj.receivedQty) || 0;
      lineObj.receivedQtyBase = Number(lineObj.receivedQtyBase) || 0;
      lineObj.pendingQty = Math.max(
        0,
        Number(((Number(lineObj.quantity) || 0) - lineObj.receivedQty).toFixed(3))
      );
      return lineObj;
    });
    obj.lineCount = obj.lines.length;
    obj.itemCount = obj.lines.length;
  } else {
    obj.lineCount = 0;
    obj.itemCount = 0;
  }

  if (obj.supplierId && typeof obj.supplierId === 'object' && obj.supplierId.name) {
    obj.supplierName = obj.supplierId.name;
    obj.supplier = {
      id: String(obj.supplierId._id || obj.supplierId.id),
      name: obj.supplierId.name,
      contactPerson: obj.supplierId.contactPerson || null,
      mobile: obj.supplierId.mobile || null,
      city: obj.supplierId.address?.city || null,
    };
  }

  if (movements) {
    obj.movements = movements.map((m) => ({
      ...m,
      id: String(m._id),
    }));
  }

  return obj;
}

/**
 * Resolves ObjectId references in createdBy / postedBy / cancelledBy against User
 * so single-purchase and mutation responses expose { id, _id, name, email, mobile }.
 */
async function populatePurchaseUserRefs(formattedOrList, session = null) {
  if (!formattedOrList) return formattedOrList;
  const isArray = Array.isArray(formattedOrList);
  const docs = isArray ? formattedOrList : [formattedOrList];
  const userFields = ['createdBy', 'postedBy', 'cancelledBy'];

  const idsToFetch = new Set();
  for (const doc of docs) {
    if (!doc) continue;
    for (const field of userFields) {
      const val = doc[field];
      if (!val) continue;
      if (typeof val === 'object' && !(val instanceof mongoose.Types.ObjectId)) {
        if (val.name || val.email || val.mobile) continue;
        const nestedId = val._id || val.id;
        if (nestedId && mongoose.Types.ObjectId.isValid(String(nestedId))) {
          idsToFetch.add(String(nestedId));
        }
      } else if (mongoose.Types.ObjectId.isValid(String(val))) {
        idsToFetch.add(String(val));
      }
    }
  }

  const userMap = new Map();
  if (idsToFetch.size > 0) {
    const objectIds = Array.from(idsToFetch).map((id) => new mongoose.Types.ObjectId(id));
    const users = await User.find({ _id: { $in: objectIds } })
      .select('name email mobile')
      .session(session || null)
      .lean();
    for (const u of users) {
      userMap.set(String(u._id), {
        _id: String(u._id),
        id: String(u._id),
        name: u.name || '',
        email: u.email || null,
        mobile: u.mobile || null,
      });
    }
  }

  for (const doc of docs) {
    if (!doc) continue;
    for (const field of userFields) {
      const val = doc[field];
      if (!val) continue;
      if (typeof val === 'object' && !(val instanceof mongoose.Types.ObjectId)) {
        if (val.name || val.email || val.mobile) continue;
        const nestedId = val._id || val.id;
        if (nestedId && userMap.has(String(nestedId))) {
          doc[field] = userMap.get(String(nestedId));
        }
      } else if (userMap.has(String(val))) {
        doc[field] = userMap.get(String(val));
      }
    }
  }

  return isArray ? docs : docs[0];
}

/**
 * Validates and processes line items against items in the database.
 */
async function processPurchaseLines({ storeId, rawLines = [], session = null }) {
  if (!Array.isArray(rawLines)) {
    throw new AppError('Lines must be an array', 400);
  }

  const processed = [];

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    if (!rawLine.itemId) {
      throw new AppError(`Line ${i + 1}: Item is required`, 400);
    }

    if (!mongoose.Types.ObjectId.isValid(String(rawLine.itemId))) {
      throw new AppError(`Line ${i + 1}: Invalid item ID`, 400);
    }

    const item = await Item.findOne(
      scopeToStore({ _id: rawLine.itemId }, storeId)
    ).session(session || null);

    if (!item) {
      throw new AppError(`Line ${i + 1}: Item not found in this store`, 400);
    }

    if (item.status === 'inactive') {
      throw new AppError(`Line ${i + 1}: Item "${item.name}" is inactive`, 400);
    }

    const qty = Number(rawLine.quantity);
    if (isNaN(qty) || qty <= 0) {
      throw new AppError(`Line ${i + 1}: Quantity must be greater than 0`, 400);
    }
    const cleanQty = Number(qty.toFixed(3));

    // Support both cost (in rupees) and costPaise (in paise)
    let costPaise = 0;
    if (rawLine.costPaise !== undefined && rawLine.costPaise !== null) {
      costPaise = Math.round(Number(rawLine.costPaise));
    } else if (rawLine.cost !== undefined && rawLine.cost !== null) {
      costPaise = toPaise(rawLine.cost);
    }
    if (isNaN(costPaise) || costPaise < 0) {
      throw new AppError(`Line ${i + 1}: Cost cannot be negative`, 400);
    }

    const unitType = rawLine.unitType === 'PACK' ? 'PACK' : 'UNIT';
    const unitsPerPack = Number(item.unitsPerPack) || 1;

    let quantityBase = cleanQty;
    let unitLabel = item.sellingUnit || 'UNIT';

    if (unitType === 'PACK') {
      quantityBase = Number((cleanQty * unitsPerPack).toFixed(3));
      unitLabel = unitsPerPack > 1 ? `Pack of ${unitsPerPack}` : 'PACK';
    }

    const amountPaise = computeLineAmount({ quantity: cleanQty, costPaise });

    processed.push({
      lineId: rawLine.lineId || new mongoose.Types.ObjectId(),
      itemId: item._id,
      productCode: item.productCode,
      itemName: item.name,
      unitType,
      unitsPerPack,
      quantity: cleanQty,
      quantityBase,
      unitLabel,
      costPaise,
      amountPaise,
    });
  }

  return processed;
}

/**
 * Computes line quantities to receive now (supports both full receipt and partial receipt).
 * Updates line.receivedQty and line.receivedQtyBase in place on the Mongoose subdocuments.
 */
function resolveLinesToReceive(purchaseLines = [], receivedLines = null) {
  const hasPartialPayload = Array.isArray(receivedLines) && receivedLines.length > 0;
  const entryByLineId = new Map();
  const entryByItemId = new Map();

  if (hasPartialPayload) {
    for (const entry of receivedLines) {
      if (entry?.lineId) {
        entryByLineId.set(String(entry.lineId), entry);
      } else if (entry?.itemId) {
        entryByItemId.set(String(entry.itemId), entry);
      }
    }
  }

  const linesToReceive = [];

  for (const line of purchaseLines) {
    const orderedQty = Number(line.quantity) || 0;
    const alreadyReceived = Number(line.receivedQty) || 0;
    const remainingQty = Math.max(0, Number((orderedQty - alreadyReceived).toFixed(3)));
    if (remainingQty <= 0) continue;

    let qtyNow = remainingQty;
    if (hasPartialPayload) {
      const matchedEntry =
        entryByLineId.get(String(line.lineId)) ||
        entryByLineId.get(String(line._id)) ||
        entryByItemId.get(String(line.itemId));

      if (!matchedEntry) {
        qtyNow = 0;
      } else {
        const rawQty = Number(matchedEntry.receivedQty);
        if (!Number.isFinite(rawQty) || rawQty < 0) {
          throw new AppError(`Invalid received quantity for item "${line.itemName}"`, 400);
        }
        qtyNow = Number(rawQty.toFixed(3));
        if (qtyNow > remainingQty) {
          throw new AppError(
            `Received quantity (${qtyNow}) exceeds remaining quantity (${remainingQty}) for "${line.itemName}"`,
            400
          );
        }
      }
    }

    if (qtyNow <= 0) continue;

    const unitsPerPack = Number(line.unitsPerPack) || 1;
    const qtyBaseNow =
      line.unitType === 'PACK'
        ? Number((qtyNow * unitsPerPack).toFixed(3))
        : Number(qtyNow.toFixed(3));

    line.receivedQty = Number((alreadyReceived + qtyNow).toFixed(3));
    line.receivedQtyBase = Number(((Number(line.receivedQtyBase) || 0) + qtyBaseNow).toFixed(3));

    linesToReceive.push({
      line,
      qtyNow,
      qtyBaseNow,
    });
  }

  if (linesToReceive.length === 0) {
    throw new AppError('At least one line item must have a received quantity greater than 0', 400);
  }

  return linesToReceive;
}

export const purchaseService = {
  /**
   * Creates a new draft purchase.
   * Saving a draft NEVER creates any StockMovement.
   */
  async createDraft({ storeId, actor, purchaseData = {}, session = null }) {
    if (!purchaseData.supplierId) {
      throw new AppError('Supplier is required', 400);
    }
    if (!mongoose.Types.ObjectId.isValid(String(purchaseData.supplierId))) {
      throw new AppError('Invalid supplier ID format', 400);
    }

    // Verify supplier exists and is active in this store
    const supplier = await Supplier.findOne(
      scopeToStore({ _id: purchaseData.supplierId }, storeId)
    ).session(session || null);

    if (!supplier) {
      throw new AppError('Supplier not found in this store', 404);
    }
    if (!supplier.isActive) {
      throw new AppError('Supplier is inactive', 400);
    }

    // Load store to inspect timezone
    const store = await Store.findById(storeId).session(session || null);
    const storeTimezone = store?.timezone || 'Asia/Kolkata';

    // Received date validation
    let receivedDate = null;
    if (purchaseData.receivedDate) {
      receivedDate = new Date(purchaseData.receivedDate);
      if (isNaN(receivedDate.getTime())) {
        throw new AppError('Invalid received date format', 400);
      }
      if (isDateInFuture(receivedDate, storeTimezone)) {
        throw new AppError('Received date cannot be in the future', 400);
      }
    }

    // Supplier invoice duplicate check
    const supplierInvoiceNo = purchaseData.supplierInvoiceNo ? String(purchaseData.supplierInvoiceNo).trim() : '';
    const invoiceKey = computeInvoiceKey(supplierInvoiceNo);

    if (invoiceKey) {
      const existing = await Purchase.findOne(
        scopeToStore(
          {
            supplierId: supplier._id,
            invoiceKey,
            status: { $in: ['draft', 'posted'] },
          },
          storeId
        )
      ).session(session || null);

      if (existing) {
        const ref = existing.purchaseNumber || existing._id;
        throw new AppError(`This supplier invoice number is already used by purchase ${ref}`, 409);
      }
    }

    // Process lines (drafts may have 0 lines)
    const lines = await processPurchaseLines({
      storeId,
      rawLines: purchaseData.lines || [],
      session,
    });

    const totalPaise = computePurchaseTotal(lines);

    const purchase = new Purchase({
      storeId,
      supplierId: supplier._id,
      supplierInvoiceNo,
      invoiceKey,
      receivedDate,
      notes: purchaseData.notes ? String(purchaseData.notes).trim() : '',
      status: 'draft',
      lines,
      totalPaise,
      createdBy: actor,
      updatedBy: actor,
    });

    try {
      await purchase.save({ session: session || undefined });
    } catch (err) {
      if (err && err.code === 11000) {
        throw new AppError('This supplier invoice number is already used by another purchase', 409);
      }
      throw err;
    }

    await auditService.log({
      actor,
      storeId,
      action: 'PURCHASE_DRAFT_CREATE',
      entity: 'Purchase',
      entityId: purchase._id,
      after: purchase.toObject(),
      reason: 'Draft purchase created',
    });

    const populated = await Purchase.findById(purchase._id)
      .populate('supplierId', 'name contactPerson mobile address gstin')
      .session(session || null);

    return formatPurchase(populated || purchase);
  },

  /**
   * Replaces an existing draft purchase (header + lines).
   * Only purchases in 'draft' status can be edited.
   */
  async updateDraft({ storeId, actor, purchaseId, updateData = {}, session = null }) {
    if (!mongoose.Types.ObjectId.isValid(String(purchaseId))) {
      throw new AppError('Invalid purchase ID format', 400);
    }

    const purchase = await Purchase.findOne(
      scopeToStore({ _id: purchaseId }, storeId)
    ).session(session || null);

    if (!purchase) {
      throw new AppError('Purchase not found in this store', 404);
    }

    if (purchase.status !== 'draft') {
      throw new AppError('Only draft purchases can be edited', 400);
    }

    // Validate supplier
    const supplierId = updateData.supplierId || purchase.supplierId;
    if (!mongoose.Types.ObjectId.isValid(String(supplierId))) {
      throw new AppError('Invalid supplier ID format', 400);
    }

    const supplier = await Supplier.findOne(
      scopeToStore({ _id: supplierId }, storeId)
    ).session(session || null);

    if (!supplier) {
      throw new AppError('Supplier not found in this store', 404);
    }
    if (!supplier.isActive) {
      throw new AppError('Supplier is inactive', 400);
    }

    // Inspect timezone
    const store = await Store.findById(storeId).session(session || null);
    const storeTimezone = store?.timezone || 'Asia/Kolkata';

    let receivedDate = purchase.receivedDate;
    if (updateData.receivedDate !== undefined) {
      if (updateData.receivedDate) {
        receivedDate = new Date(updateData.receivedDate);
        if (isNaN(receivedDate.getTime())) {
          throw new AppError('Invalid received date format', 400);
        }
        if (isDateInFuture(receivedDate, storeTimezone)) {
          throw new AppError('Received date cannot be in the future', 400);
        }
      } else {
        receivedDate = null;
      }
    }

    const supplierInvoiceNo =
      updateData.supplierInvoiceNo !== undefined
        ? String(updateData.supplierInvoiceNo).trim()
        : purchase.supplierInvoiceNo;
    const invoiceKey = computeInvoiceKey(supplierInvoiceNo);

    if (invoiceKey) {
      const existing = await Purchase.findOne(
        scopeToStore(
          {
            supplierId: supplier._id,
            invoiceKey,
            status: { $in: ['draft', 'posted'] },
            _id: { $ne: purchase._id },
          },
          storeId
        )
      ).session(session || null);

      if (existing) {
        const ref = existing.purchaseNumber || existing._id;
        throw new AppError(`This supplier invoice number is already used by purchase ${ref}`, 409);
      }
    }

    const lines = await processPurchaseLines({
      storeId,
      rawLines: updateData.lines !== undefined ? updateData.lines : purchase.lines,
      session,
    });

    const totalPaise = computePurchaseTotal(lines);

    const beforeState = purchase.toObject();

    purchase.supplierId = supplier._id;
    purchase.supplierInvoiceNo = supplierInvoiceNo;
    purchase.invoiceKey = invoiceKey;
    purchase.receivedDate = receivedDate;
    if (updateData.notes !== undefined) {
      purchase.notes = String(updateData.notes).trim();
    }
    purchase.lines = lines;
    purchase.totalPaise = totalPaise;
    purchase.updatedBy = actor;

    try {
      await purchase.save({ session: session || undefined });
    } catch (err) {
      if (err && err.code === 11000) {
        throw new AppError('This supplier invoice number is already used by another purchase', 409);
      }
      throw err;
    }

    await auditService.log({
      actor,
      storeId,
      action: 'PURCHASE_DRAFT_UPDATE',
      entity: 'Purchase',
      entityId: purchase._id,
      before: beforeState,
      after: purchase.toObject(),
      reason: 'Draft purchase updated',
    });

    const populated = await Purchase.findById(purchase._id)
      .populate('supplierId', 'name contactPerson mobile address gstin')
      .session(session || null);

    return formatPurchase(populated || purchase);
  },

  /**
   * Posts/receives a purchase within a single Mongoose transaction.
   * Supports both full receipts (status -> 'posted') and partial receipts ('partially_received').
   * Creates StockMovements (type: 'PURCHASE') and updates each Item's purchasePrice.
   */
  async postPurchase({
    storeId,
    purchaseId,
    idempotencyKey = null,
    receivedLines = null,
    requireIdempotency = true,
    actor,
  }) {
    if (requireIdempotency && (!idempotencyKey || !String(idempotencyKey).trim())) {
      throw new AppError('Idempotency-Key header is required for posting', 400);
    }
    const cleanIdempotency =
      idempotencyKey && String(idempotencyKey).trim() ? String(idempotencyKey).trim() : null;

    if (!mongoose.Types.ObjectId.isValid(String(purchaseId))) {
      throw new AppError('Invalid purchase ID format', 400);
    }

    // Initial check outside transaction
    const initialPurchase = await Purchase.findOne(
      scopeToStore({ _id: purchaseId }, storeId)
    ).populate('supplierId', 'name contactPerson mobile address gstin');

    if (!initialPurchase) {
      throw new AppError('Purchase not found in this store', 404);
    }

    if (initialPurchase.status === 'posted') {
      if (cleanIdempotency && initialPurchase.postIdempotencyKey === cleanIdempotency) {
        return formatPurchase(initialPurchase);
      }
      throw new AppError('Purchase is already posted', 400);
    }

    if (
      initialPurchase.status === 'partially_received' &&
      cleanIdempotency &&
      initialPurchase.postIdempotencyKey === cleanIdempotency
    ) {
      return formatPurchase(initialPurchase);
    }

    if (initialPurchase.status === 'cancelled') {
      throw new AppError('Cannot post a cancelled purchase', 409);
    }

    // Posting validation requirements
    if (!initialPurchase.supplierInvoiceNo || !initialPurchase.supplierInvoiceNo.trim()) {
      throw new AppError('Supplier invoice number is required to post purchase', 400);
    }

    if (!initialPurchase.receivedDate) {
      throw new AppError('Received date is required to post purchase', 400);
    }

    const store = await Store.findById(storeId);
    const storeTimezone = store?.timezone || 'Asia/Kolkata';
    if (isDateInFuture(initialPurchase.receivedDate, storeTimezone)) {
      throw new AppError('Received date cannot be in the future', 400);
    }

    if (!initialPurchase.lines || initialPurchase.lines.length === 0) {
      throw new AppError('At least one line item is required to post purchase', 400);
    }

    // Validate supplier is active
    const supplier = await Supplier.findOne(
      scopeToStore({ _id: initialPurchase.supplierId }, storeId)
    );
    if (!supplier || !supplier.isActive) {
      throw new AppError('Supplier is inactive or not found', 400);
    }

    // Validate all items are still active or draft
    const itemIds = initialPurchase.lines.map((l) => l.itemId);
    const items = await Item.find(scopeToStore({ _id: { $in: itemIds } }, storeId));
    if (items.length !== itemIds.length) {
      throw new AppError('One or more items in the purchase were not found', 400);
    }
    for (const item of items) {
      if (item.status === 'inactive') {
        throw new AppError(`Item "${item.name}" is inactive`, 400);
      }
    }

    // Ensure connected MongoDB supports transactions
    if (
      mongoose.connection?.readyState === 1 &&
      !mongoose.connection?.client?.topology?.description?.setName
    ) {
      throw new AppError('Transactions are not available: MongoDB must run as a replica set', 500);
    }

    const session = await mongoose.startSession();
    let finalPostedDoc = null;

    try {
      await session.withTransaction(async () => {
        const txPurchase = await Purchase.findOne(
          scopeToStore({ _id: purchaseId }, storeId)
        ).session(session);

        if (!txPurchase) {
          throw new AppError('Purchase not found in this store', 404);
        }

        if (txPurchase.status === 'posted') {
          if (cleanIdempotency && txPurchase.postIdempotencyKey === cleanIdempotency) {
            finalPostedDoc = txPurchase;
            return;
          }
          throw new AppError('Purchase is already posted', 400);
        }

        if (
          txPurchase.status === 'partially_received' &&
          cleanIdempotency &&
          txPurchase.postIdempotencyKey === cleanIdempotency
        ) {
          finalPostedDoc = txPurchase;
          return;
        }

        if (txPurchase.status === 'cancelled') {
          throw new AppError('Cannot post a cancelled purchase', 409);
        }

        const linesToReceive = resolveLinesToReceive(txPurchase.lines, receivedLines);

        // Assign purchaseNumber from per-store Counter on first receipt (PUR-000001)
        if (!txPurchase.purchaseNumber) {
          const seq = await incrementPurchaseNoCounter(storeId, session);
          txPurchase.purchaseNumber = `PUR-${String(seq).padStart(6, '0')}`;
        }

        const isFullyReceived = txPurchase.lines.every(
          (l) => Number((Number(l.receivedQty) || 0).toFixed(3)) >= Number((Number(l.quantity) || 0).toFixed(3))
        );

        txPurchase.status = isFullyReceived ? 'posted' : 'partially_received';
        if (isFullyReceived) {
          txPurchase.postedAt = new Date();
          txPurchase.postedBy = actor;
        }
        if (cleanIdempotency) {
          txPurchase.postIdempotencyKey = cleanIdempotency;
        }
        txPurchase.updatedBy = actor;
        await txPurchase.save({ session });

        // Create StockMovement and update Item purchasePrice per received line
        for (const entry of linesToReceive) {
          const { line, qtyBaseNow } = entry;

          const movement = new StockMovement({
            storeId,
            itemId: line.itemId,
            type: 'PURCHASE',
            quantityBase: qtyBaseNow,
            effectiveDate: txPurchase.receivedDate,
            reference: `${txPurchase.purchaseNumber} / ${txPurchase.supplierInvoiceNo}`,
            referenceType: 'PURCHASE',
            referenceId: txPurchase._id,
            referenceNumber: txPurchase.purchaseNumber,
            reason: `Purchase receipt ${txPurchase.purchaseNumber}`,
            sourceType: 'Purchase',
            sourceId: txPurchase._id,
            sourceLineId: line.lineId || line._id,
            createdBy: actor,
            createdAt: new Date(),
          });
          await movement.save({ session });

          // Update Item's purchasePrice to latest unitCost (per base selling unit)
          const unitsPerPack = Number(line.unitsPerPack) || 1;
          const rawCostPaise = Number(line.costPaise) || 0;
          const unitCostPaise =
            line.unitType === 'PACK' && unitsPerPack > 1
              ? Math.round(rawCostPaise / unitsPerPack)
              : Math.round(rawCostPaise);
          const unitCostRupees = toRupees(unitCostPaise);

          await Item.updateOne(
            scopeToStore({ _id: line.itemId }, storeId),
            {
              $set: {
                purchasePrice: unitCostRupees,
                purchasePricePaise: unitCostPaise,
                updatedBy: actor,
              },
            },
            { session }
          );
        }

        // Write audit entry
        await auditService.log({
          actor,
          storeId,
          action: isFullyReceived ? 'PURCHASE_POST' : 'PURCHASE_PARTIAL_RECEIVE',
          entity: 'Purchase',
          entityId: txPurchase._id,
          after: txPurchase.toObject(),
          reason: isFullyReceived
            ? `Purchase ${txPurchase.purchaseNumber} posted`
            : `Purchase ${txPurchase.purchaseNumber} partially received`,
        });

        finalPostedDoc = txPurchase;
      });
    } finally {
      await session.endSession();
    }

    const populated = await Purchase.findById(finalPostedDoc._id).populate(
      'supplierId',
      'name contactPerson mobile address gstin'
    );

    const formatted = formatPurchase(populated || finalPostedDoc);
    return populatePurchaseUserRefs(formatted);
  },

  /**
   * Cancels a posted purchase within a single transaction.
   * Creates reverse StockMovements for all lines.
   * Aborts if cancelling would cause any item's stock balance to become negative.
   */
  async cancelPurchase({ storeId, purchaseId, reason, actor }) {
    if (!reason || String(reason).trim().length < 5) {
      throw new AppError('Cancel reason is mandatory (minimum 5 characters)', 400);
    }
    const cleanReason = String(reason).trim();

    if (!mongoose.Types.ObjectId.isValid(String(purchaseId))) {
      throw new AppError('Invalid purchase ID format', 400);
    }

    const purchase = await Purchase.findOne(
      scopeToStore({ _id: purchaseId }, storeId)
    );

    if (!purchase) {
      throw new AppError('Purchase not found in this store', 404);
    }

    if (purchase.status === 'draft') {
      throw new AppError('Only posted purchases can be cancelled', 400);
    }

    if (purchase.status === 'cancelled') {
      throw new AppError('Purchase is already cancelled', 409);
    }

    if (
      mongoose.connection?.readyState === 1 &&
      !mongoose.connection?.client?.topology?.description?.setName
    ) {
      throw new AppError('Transactions are not available: MongoDB must run as a replica set', 500);
    }

    const session = await mongoose.startSession();
    let finalCancelledDoc = null;

    try {
      await session.withTransaction(async () => {
        // Load original movements
        const originalMovements = await StockMovement.find(
          scopeToStore({ sourceId: purchase._id, sourceType: 'Purchase' }, storeId)
        ).session(session);

        // Group required deductions per item
        const requiredDeductions = new Map();
        for (const mov of originalMovements) {
          const key = String(mov.itemId);
          const current = requiredDeductions.get(key) || 0;
          requiredDeductions.set(key, current + mov.quantityBase);
        }

        // Verify stock balance for each item will not become negative
        for (const [itemIdStr, deductQty] of requiredDeductions.entries()) {
          const currentBalance = await stockService.getStockBalance(storeId, itemIdStr, session);
          if (currentBalance - deductQty < 0) {
            const item = await Item.findById(itemIdStr).session(session);
            throw new AppError(
              `Cannot cancel: stock of ${item?.name || 'item'} would become negative`,
              409
            );
          }
        }

        // Create reversal movements
        for (const orig of originalMovements) {
          const reversal = new StockMovement({
            storeId,
            itemId: orig.itemId,
            type: 'PURCHASE',
            quantityBase: -orig.quantityBase,
            effectiveDate: new Date(),
            reference: `${purchase.purchaseNumber} cancelled`,
            reason: cleanReason,
            sourceType: 'PurchaseCancel',
            sourceId: purchase._id,
            sourceLineId: orig.sourceLineId,
            reversalOfMovementId: orig._id,
            createdBy: actor,
            createdAt: new Date(),
          });
          await reversal.save({ session });
        }

        // Set status cancelled
        purchase.status = 'cancelled';
        purchase.cancelledAt = new Date();
        purchase.cancelledBy = actor;
        purchase.cancelReason = cleanReason;
        purchase.updatedBy = actor;

        await purchase.save({ session });

        await auditService.log({
          actor,
          storeId,
          action: 'PURCHASE_CANCEL',
          entity: 'Purchase',
          entityId: purchase._id,
          reason: cleanReason,
        });

        finalCancelledDoc = purchase;
      });
    } finally {
      await session.endSession();
    }

    const populated = await Purchase.findById(finalCancelledDoc._id)
      .populate('supplierId', 'name contactPerson mobile address gstin');

    const formatted = formatPurchase(populated || finalCancelledDoc);
    return populatePurchaseUserRefs(formatted);
  },

  /**
   * Deletes a draft purchase.
   * Only purchases in 'draft' status can be deleted.
   */
  async deleteDraft({ storeId, purchaseId, actor, session = null }) {
    if (!mongoose.Types.ObjectId.isValid(String(purchaseId))) {
      throw new AppError('Invalid purchase ID format', 400);
    }

    const purchase = await Purchase.findOne(
      scopeToStore({ _id: purchaseId }, storeId)
    ).session(session || null);

    if (!purchase) {
      throw new AppError('Purchase not found in this store', 404);
    }

    if (purchase.status !== 'draft') {
      throw new AppError('Only draft purchases can be deleted', 400);
    }

    const beforeState = purchase.toObject();

    await Purchase.deleteOne(scopeToStore({ _id: purchaseId }, storeId)).session(session || null);

    await auditService.log({
      actor,
      storeId,
      action: 'PURCHASE_DRAFT_DELETE',
      entity: 'Purchase',
      entityId: purchase._id,
      before: beforeState,
      reason: 'Draft purchase deleted',
    });

    return {
      id: String(purchase._id),
      message: 'Draft purchase deleted successfully',
    };
  },

  /**
   * Lists purchases for a store with filtering, pagination, and sorting.
   */
  async listPurchases({ storeId, filters = {}, pagination = {}, session = null }) {
    const scopedQuery = buildPurchaseListQuery(storeId, filters);

    const { docs: purchases, pagination: paginationMeta } = await paginateQuery(Purchase, scopedQuery, {
      query: {
        page: pagination.page ?? filters.page,
        limit: pagination.limit ?? filters.limit,
      },
      sort: { receivedDate: -1, createdAt: -1 },
      populate: { path: 'supplierId', select: 'name contactPerson mobile address gstin' },
      session,
    });

    const formatted = purchases.map((p) => formatPurchase(p));

    return {
      purchases: formatted,
      ...paginationMeta,
      pagination: paginationMeta,
    };
  },

  /**
   * Exports filtered purchases as an Excel (.xlsx) workbook for Admin users.
   * Columns: Purchase No., Supplier, Supplier Invoice No., Received Date, Items, Total (₹), Status.
   */
  async exportPurchasesExcel({ storeId, filters = {} }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const store = await Store.findById(storeObjectId).select('timezone').lean();
    const storeTimezone = store?.timezone || 'Asia/Kolkata';

    const scopedQuery = buildPurchaseListQuery(storeObjectId, filters);
    const purchases = await Purchase.find(scopedQuery)
      .sort({ receivedDate: -1, createdAt: -1 })
      .populate({ path: 'supplierId', select: 'name' })
      .select('purchaseNumber supplierId supplierInvoiceNo receivedDate lines totalPaise status')
      .lean();

    const rows = purchases.map((p) => ({
      purchaseNumber: p.purchaseNumber || 'Draft',
      supplier: p.supplierId?.name || '—',
      supplierInvoiceNo: p.supplierInvoiceNo || '—',
      receivedDate: formatPurchaseDateForExport(p.receivedDate, storeTimezone),
      itemsCount: Array.isArray(p.lines) ? p.lines.length : 0,
      total: toRupees(p.totalPaise) ?? 0,
      status: PURCHASE_STATUS_LABELS[p.status] || p.status || 'Draft',
    }));

    const todayIso = getStoreToday(storeTimezone).isoDateString;

    return exportToExcelBuffer({
      sheetName: 'Purchases',
      columns: [
        { header: 'Purchase No.', key: 'purchaseNumber', width: 18 },
        { header: 'Supplier', key: 'supplier', width: 28 },
        { header: 'Supplier Invoice No.', key: 'supplierInvoiceNo', width: 22 },
        { header: 'Received Date', key: 'receivedDate', width: 16 },
        { header: 'Items', key: 'itemsCount', width: 10 },
        { header: 'Total (₹)', key: 'total', width: 16, style: { numFmt: '₹#,##0.00' } },
        { header: 'Status', key: 'status', width: 18 },
      ],
      rows,
      filename: `retaila2z-purchases-${todayIso}.xlsx`,
      rightAlignKeys: ['itemsCount', 'total'],
    });
  },

  /**
   * Retrieves full details of a single purchase, including movements if posted/cancelled.
   */
  async getPurchase({ storeId, purchaseId, session = null }) {
    if (!mongoose.Types.ObjectId.isValid(String(purchaseId))) {
      throw new AppError('Invalid purchase ID format', 400);
    }

    const purchase = await Purchase.findOne(
      scopeToStore({ _id: purchaseId }, storeId)
    )
      .populate('supplierId', 'name contactPerson mobile address gstin')
      .session(session || null);

    if (!purchase) {
      throw new AppError('Purchase not found in this store', 404);
    }

    let movements = null;
    if (
      purchase.status === 'posted' ||
      purchase.status === 'partially_received' ||
      purchase.status === 'cancelled'
    ) {
      movements = await StockMovement.find(
        scopeToStore({ sourceId: purchase._id }, storeId)
      )
        .sort({ createdAt: 1 })
        .session(session || null)
        .lean();
    }

    const formatted = formatPurchase(purchase, movements);
    return populatePurchaseUserRefs(formatted, session);
  },
};

export default purchaseService;

