import mongoose from 'mongoose';
import Item, { buildItemSpecKey } from '../models/Item.js';
import Category from '../models/Category.js';
import Brand from '../models/Brand.js';
import Store from '../models/Store.js';
import Counter, { ITEM_CODE_COUNTER_KEY, ITEM_CODE_START_SEQ } from '../models/Counter.js';
import PriceHistory from '../models/PriceHistory.js';
import StockMovement from '../models/StockMovement.js';
import { scopeToStore } from '../middleware/auth.js';
import { AppError } from '../utils/AppError.js';
import { toPaise, toRupees } from '../utils/money.js';
import { paginateQuery } from '../utils/pagination.js';
import auditService from './auditService.js';
import stockService from './stockService.js';
import { getStoreToday } from '../utils/storeDate.js';
import { exportToExcelBuffer } from '../utils/excelExport.js';
import { generateCandidateEan13, generateBarcodeLabelBuffer } from '../utils/barcode.js';

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeBarcodeValue(raw) {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 64) {
    throw new AppError('Barcode cannot exceed 64 characters', 400);
  }
  return trimmed;
}

function buildItemListQuery(storeId, filters = {}) {
  const query = {};

  if (filters.search && filters.search.trim()) {
    const term = escapeRegex(filters.search.trim());
    const regex = new RegExp(term, 'i');
    query.$or = [{ productCode: regex }, { barcode: regex }, { name: regex }];
  }

  const rawBrandId = filters.brandId || filters.brand;
  if (rawBrandId && String(rawBrandId).trim()) {
    const cleanBrandId = String(rawBrandId).trim();
    if (!mongoose.Types.ObjectId.isValid(cleanBrandId)) {
      throw new AppError('Invalid brand', 400);
    }
    query.brandId = new mongoose.Types.ObjectId(cleanBrandId);
  }
  if (filters.categoryId && String(filters.categoryId).trim()) {
    const rawCategoryId = String(filters.categoryId).trim();
    if (!mongoose.Types.ObjectId.isValid(rawCategoryId)) {
      throw new AppError('Invalid category', 400);
    }
    query.categoryId = new mongoose.Types.ObjectId(rawCategoryId);
  }
  if (filters.status && filters.status !== 'all') {
    query.status = filters.status;
  }

  return scopeToStore(query, storeId);
}

const ITEM_STATUS_LABELS = {
  active: 'Active',
  draft: 'Draft',
  inactive: 'Inactive',
};

function formatItemVariantLabel(item) {
  const details = [
    item.brand?.name,
    item.category?.name,
    [item.classSeries, item.size, item.length, item.variant].filter(Boolean).join(', '),
  ].filter(Boolean);
  return details.length > 0 ? `${item.name} (${details.join(' • ')})` : item.name;
}

const MAX_CODE_GEN_ATTEMPTS = 20;

/**
 * Resolves synchronized integer purchasePricePaise and purchasePrice (rupees).
 */
function resolvePurchasePriceFields({ purchasePricePaise, purchasePrice }) {
  if (purchasePricePaise !== null && purchasePricePaise !== undefined && purchasePricePaise !== '') {
    const p = Number(purchasePricePaise);
    if (!Number.isFinite(p) || p < 0) {
      throw new AppError('Purchase price must be a non-negative number', 400);
    }
    const intPaise = Math.round(p);
    return { purchasePricePaise: intPaise, purchasePrice: toRupees(intPaise) };
  }
  if (purchasePrice !== null && purchasePrice !== undefined && purchasePrice !== '') {
    const intPaise = toPaise(purchasePrice);
    if (intPaise === null || intPaise < 0) {
      throw new AppError('Purchase price must be a non-negative number', 400);
    }
    return { purchasePricePaise: intPaise, purchasePrice: toRupees(intPaise) };
  }
  return null;
}

/**
 * Formats a numeric sequence into an 8-digit zero-padded string (e.g. "10000001").
 */
function formatItemCodeSeq(seq) {
  return String(seq).padStart(8, '0');
}

/**
 * Atomically increments the store's "itemCode" counter starting from ITEM_CODE_START_SEQ (10000000),
 * so the first value returned is 10000001. Race-safe on concurrent first-time initialization.
 */
async function incrementItemCodeCounter(storeId, session = null) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const filter = scopeToStore({ key: ITEM_CODE_COUNTER_KEY }, storeObjectId);

  // Fast path: counter already exists -> single atomic $inc
  let counter = await Counter.findOneAndUpdate(
    filter,
    { $inc: { seq: 1 } },
    { new: true, session: session || undefined }
  );
  if (counter) {
    return counter.seq;
  }

  // First-time initialization: seed base seq = 10000000 via $setOnInsert upsert (race-safe)
  try {
    await Counter.updateOne(
      filter,
      {
        $setOnInsert: {
          storeId: storeObjectId,
          key: ITEM_CODE_COUNTER_KEY,
          seq: ITEM_CODE_START_SEQ,
        },
      },
      { upsert: true, session: session || undefined }
    );
  } catch (err) {
    // Duplicate key (11000) means another concurrent request just seeded the counter; retry $inc safely
    if (!err || err.code !== 11000) {
      throw err;
    }
  }

  // Counter is now guaranteed to exist -> atomically increment by 1
  counter = await Counter.findOneAndUpdate(
    filter,
    { $inc: { seq: 1 } },
    { new: true, session: session || undefined }
  );
  return counter.seq;
}

/**
 * Validates that a categoryId exists in the same store and is active.
 * Returns the Category document, or null if categoryId is empty/null.
 * Throws AppError 400 "Invalid category" otherwise.
 */
async function resolveActiveCategory({ storeId, categoryId, session = null }) {
  if (categoryId === null || categoryId === undefined || categoryId === '') {
    return null;
  }

  if (!mongoose.Types.ObjectId.isValid(String(categoryId))) {
    throw new AppError('Invalid category', 400);
  }

  const category = await Category.findOne(
    scopeToStore({ _id: categoryId, isActive: true }, storeId)
  ).session(session || null);

  if (!category) {
    throw new AppError('Invalid category', 400);
  }

  return category;
}

/**
 * Validates that a brandId exists in the same store and is active.
 * Returns the Brand document, or null if brandId is empty/null.
 * Throws AppError 400 "Invalid brand" otherwise.
 */
async function resolveActiveBrand({ storeId, brandId, session = null }) {
  if (brandId === null || brandId === undefined || brandId === '') {
    return null;
  }

  if (!mongoose.Types.ObjectId.isValid(String(brandId))) {
    throw new AppError('Invalid brand', 400);
  }

  const brand = await Brand.findOne(
    scopeToStore({ _id: brandId, isActive: true }, storeId)
  ).session(session || null);

  if (!brand) {
    throw new AppError('Invalid brand', 400);
  }

  return brand;
}

/**
 * Checks whether another item in the same store already has the exact same full specification
 * (name + categoryId + brandId + classSeries + size + length + variant).
 */
async function findDuplicateSpecItem({ storeId, specFields, excludeItemId = null, session = null }) {
  const targetKey = buildItemSpecKey(specFields);
  const query = scopeToStore(
    {
      categoryId: specFields.categoryId || null,
      brandId: specFields.brandId || null,
    },
    storeId
  );
  if (excludeItemId) {
    query._id = { $ne: excludeItemId };
  }

  const candidates = await Item.find(query)
    .select('_id productCode name categoryId brandId classSeries size length variant')
    .lean()
    .session(session || null);

  return candidates.find((candidate) => buildItemSpecKey(candidate) === targetKey) || null;
}

/**
 * Format item doc to expose rupees, category { id, name }, brand { id, name }, and standard API fields.
 */
function formatItemForResponse(itemDoc, stockBalance = null, categoryDoc = null, brandDoc = null) {
  if (!itemDoc) return null;
  const obj = itemDoc.toObject ? itemDoc.toObject() : { ...itemDoc };

  obj.sellingPrice = toRupees(obj.sellingPricePaise);
  obj.mrp = toRupees(obj.mrpPaise);
  obj.purchasePrice =
    obj.purchasePrice !== null && obj.purchasePrice !== undefined
      ? obj.purchasePrice
      : toRupees(obj.purchasePricePaise);
  obj.codeSource = obj.codeSource || 'manual';
  obj.reorderPoint = obj.reorderPoint ?? 0;

  // Format category as { id, name } (or null if unset) and keep categoryId as ID
  if (obj.categoryId && typeof obj.categoryId === 'object' && obj.categoryId._id) {
    obj.category = {
      id: String(obj.categoryId._id),
      name: obj.categoryId.name,
    };
    obj.categoryId = obj.categoryId._id;
  } else if (categoryDoc && categoryDoc._id) {
    obj.category = {
      id: String(categoryDoc._id),
      name: categoryDoc.name,
    };
    obj.categoryId = categoryDoc._id;
  } else {
    obj.category = null;
    obj.categoryId = obj.categoryId || null;
  }

  // Format brand as { id, name } (or null if unset) and keep brandId as ID
  if (obj.brandId && typeof obj.brandId === 'object' && obj.brandId._id) {
    obj.brand = {
      id: String(obj.brandId._id),
      name: obj.brandId.name,
    };
    obj.brandId = obj.brandId._id;
  } else if (brandDoc && brandDoc._id) {
    obj.brand = {
      id: String(brandDoc._id),
      name: brandDoc.name,
    };
    obj.brandId = brandDoc._id;
  } else {
    obj.brand = null;
    obj.brandId = obj.brandId || null;
  }

  if (stockBalance !== null && stockBalance !== undefined) {
    obj.stockBalance = stockBalance;
  }

  return obj;
}

export const itemService = {
  /**
   * Atomically generates the next in-house productCode for a store (starting at 10000001).
   * Ignores existing supplier/manual codes completely; skips any colliding code in the same store (max 20 tries).
   */
  async generateNextProductCode(storeId, session = null) {
    for (let attempt = 0; attempt < MAX_CODE_GEN_ATTEMPTS; attempt++) {
      const seq = await incrementItemCodeCounter(storeId, session);
      const candidate = formatItemCodeSeq(seq);

      const exists = await Item.exists(
        scopeToStore({ productCode: candidate }, storeId)
      ).session(session || null);

      if (!exists) {
        return candidate;
      }
    }

    throw new AppError('Unable to generate a unique product code after maximum retries', 500);
  },

  /**
   * Returns the next in-house productCode that WOULD be generated, WITHOUT reserving or incrementing the counter.
   */
  async previewNextProductCode({ storeId, session = null }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const counter = await Counter.findOne(
      scopeToStore({ key: ITEM_CODE_COUNTER_KEY }, storeObjectId)
    )
      .lean()
      .session(session || null);

    let candidateSeq = (counter ? counter.seq : ITEM_CODE_START_SEQ) + 1;

    for (let attempt = 0; attempt < MAX_CODE_GEN_ATTEMPTS; attempt++) {
      const candidate = formatItemCodeSeq(candidateSeq);
      const exists = await Item.exists(
        scopeToStore({ productCode: candidate }, storeId)
      ).session(session || null);

      if (!exists) {
        return candidate;
      }
      candidateSeq++;
    }

    return formatItemCodeSeq(candidateSeq);
  },

  /**
   * Creates an item in draft status.
   * - If productCode is omitted/empty: auto-generates from the store's in-house counter (codeSource = "auto").
   * - If productCode is provided: treats as manual supplier code (codeSource = "manual"), duplicate -> 409, does NOT touch counter.
   */
  async createItem({ storeId, actor, itemData, session = null }) {
    const {
      productCode,
      barcode,
      name,
      brandId = null,
      categoryId = null,
      classSeries = '',
      size = '',
      length = '',
      variant = '',
      sellingUnit = 'PCS',
      unitsPerPack = 1,
      reorderPoint = 0,
      mrp = null,
      mrpPaise: rawMrpPaise = null,
      mrpSource = {},
      sellingPrice = null,
      sellingPricePaise: rawSellingPricePaise = null,
      purchasePrice = null,
      purchasePricePaise = null,
      tax = {},
    } = itemData;

    if (!name || !name.trim()) {
      throw new AppError('Item name is mandatory', 400);
    }

    const rawManualCode =
      productCode !== undefined && productCode !== null ? String(productCode).trim() : '';
    const isAutoCode = rawManualCode === '';

    // Manual code duplicate check (never touches counter)
    if (!isAutoCode) {
      const existing = await Item.findOne(
        scopeToStore({ productCode: rawManualCode }, storeId)
      ).session(session || null);
      if (existing) {
        throw new AppError('An item with this product code already exists in this store', 409);
      }
    }

    const normalizedBarcode = normalizeBarcodeValue(barcode);
    if (normalizedBarcode) {
      const existingBarcode = await Item.findOne(
        scopeToStore({ barcode: normalizedBarcode }, storeId)
      ).session(session || null);
      if (existingBarcode) {
        throw new AppError('An item with this barcode already exists in this store', 409);
      }
    }

    // Validate categoryId if provided (must exist, belong to same store, and be active)
    const resolvedCategory = await resolveActiveCategory({ storeId, categoryId, session });

    // Validate brandId if provided (must exist, belong to same store, and be active)
    const resolvedBrand = await resolveActiveBrand({ storeId, brandId, session });

    // Full-spec duplicate check (name + category + brand + classSeries + size + length + variant)
    const dupSpecItem = await findDuplicateSpecItem({
      storeId,
      specFields: {
        name,
        categoryId: resolvedCategory ? resolvedCategory._id : null,
        brandId: resolvedBrand ? resolvedBrand._id : null,
        classSeries,
        size,
        length,
        variant,
      },
      session,
    });
    if (dupSpecItem) {
      throw new AppError(
        `An item with the same name, category, brand, and specifications already exists (${dupSpecItem.productCode}).`,
        409
      );
    }

    const mrpPaise =
      rawMrpPaise !== null && rawMrpPaise !== undefined && rawMrpPaise !== ''
        ? Math.round(Number(rawMrpPaise))
        : toPaise(mrp);
    const sellingPricePaise =
      rawSellingPricePaise !== null &&
      rawSellingPricePaise !== undefined &&
      rawSellingPricePaise !== ''
        ? Math.round(Number(rawSellingPricePaise))
        : toPaise(sellingPrice);
    if (mrpPaise !== null && (!Number.isFinite(mrpPaise) || mrpPaise < 0)) {
      throw new AppError('MRP must be a non-negative number', 400);
    }
    if (
      sellingPricePaise !== null &&
      (!Number.isFinite(sellingPricePaise) || sellingPricePaise < 0)
    ) {
      throw new AppError('Selling price must be a non-negative number', 400);
    }
    if (
      mrpPaise !== null &&
      mrpPaise > 0 &&
      sellingPricePaise !== null &&
      sellingPricePaise > mrpPaise
    ) {
      throw new AppError('Selling price cannot exceed MRP.', 400);
    }

    const resolvedPurchase = resolvePurchasePriceFields({ purchasePricePaise, purchasePrice });
    const resolvedPurchasePaise = resolvedPurchase ? resolvedPurchase.purchasePricePaise : null;
    const resolvedPurchaseRupees = resolvedPurchase ? resolvedPurchase.purchasePrice : null;

    const buildItemDoc = (code, codeSource) =>
      new Item({
        storeId,
        productCode: code,
        barcode: normalizedBarcode,
        codeSource,
        name: name.trim(),
        brandId: resolvedBrand ? resolvedBrand._id : null,
        categoryId: resolvedCategory ? resolvedCategory._id : null,
        classSeries: classSeries.trim(),
        size: size.trim(),
        length: length.trim(),
        variant: variant.trim(),
        sellingUnit: sellingUnit.trim() || 'PCS',
        unitsPerPack: Number(unitsPerPack) || 1,
        reorderPoint: Number(reorderPoint) >= 0 ? Number(reorderPoint) : 0,
        mrpPaise,
        mrpSource: {
          sourceName: mrpSource.sourceName || '',
          sourceVersion: mrpSource.sourceVersion || '',
          sourceDate: mrpSource.sourceDate ? new Date(mrpSource.sourceDate) : null,
        },
        sellingPricePaise,
        purchasePrice: resolvedPurchaseRupees,
        purchasePricePaise: resolvedPurchasePaise,
        tax: {
          hsnCode: String(tax.hsnCode || '').trim(),
          taxRatePercent: Number(tax.taxRatePercent) || 0,
          ...(tax.supplyType ? { supplyType: String(tax.supplyType).trim().toLowerCase() } : {}),
        },
        status: 'draft',
        createdBy: actor,
        updatedBy: actor,
      });

    let item = null;

    if (!isAutoCode) {
      item = buildItemDoc(rawManualCode, 'manual');
      try {
        await item.save({ session: session || undefined });
      } catch (err) {
        if (err && err.code === 11000) {
          if (err.keyPattern?.barcode) {
            throw new AppError('An item with this barcode already exists in this store', 409);
          }
          throw new AppError('An item with this product code already exists in this store', 409);
        }
        throw err;
      }
    } else {
      // Auto-generated code with retry on E11000 productCode collision
      let saved = false;
      for (let attempt = 0; attempt < MAX_CODE_GEN_ATTEMPTS; attempt++) {
        const generatedCode = await this.generateNextProductCode(storeId, session);
        item = buildItemDoc(generatedCode, 'auto');
        try {
          await item.save({ session: session || undefined });
          saved = true;
          break;
        } catch (err) {
          if (err && err.code === 11000 && err.keyPattern?.barcode) {
            throw new AppError('An item with this barcode already exists in this store', 409);
          }
          const isDuplicateProductCode =
            err &&
            err.code === 11000 &&
            (!err.keyPattern || Boolean(err.keyPattern.productCode));
          if (isDuplicateProductCode) {
            continue;
          }
          throw err;
        }
      }

      if (!saved) {
        throw new AppError('Unable to generate a unique product code after maximum retries', 500);
      }
    }

    // If an initial MRP was provided, record initial PriceHistory for MRP
    if (mrpPaise !== null) {
      const mrpHistory = new PriceHistory({
        storeId,
        itemId: item._id,
        field: 'mrp',
        oldValuePaise: null,
        newValuePaise: mrpPaise,
        effectiveFrom: new Date(),
        reason: 'Initial creation MRP',
        changedBy: actor,
      });
      await mrpHistory.save({ session: session || undefined });
    }

    // If an initial selling price was provided, record initial PriceHistory
    if (sellingPricePaise !== null) {
      const priceHistory = new PriceHistory({
        storeId,
        itemId: item._id,
        field: 'sellingPrice',
        oldValuePaise: null,
        newValuePaise: sellingPricePaise,
        effectiveFrom: new Date(),
        reason: 'Initial creation price',
        changedBy: actor,
      });
      await priceHistory.save({ session: session || undefined });
    }

    // Audit log
    await auditService.log({
      actor,
      storeId,
      action: 'ITEM_CREATE',
      entity: 'Item',
      entityId: item._id,
      after: item.toJSON(),
      reason: isAutoCode ? 'Auto-coded in-house item creation' : 'Manual item creation',
    });

    return formatItemForResponse(item, 0, resolvedCategory, resolvedBrand);
  },

  /**
   * Updates non-price item attributes.
   * Does NOT allow direct updates to sellingPrice, mrp, or productCode.
   */
  async updateItem({ storeId, actor, itemId, updateData, session = null }) {
    const item = await Item.findOne(scopeToStore({ _id: itemId }, storeId)).session(session || null);
    if (!item) {
      throw new AppError('Item not found in this store', 404);
    }

    // productCode is IMMUTABLE after creation
    if (updateData.productCode !== undefined) {
      const incomingCode = String(updateData.productCode ?? '').trim();
      if (incomingCode !== item.productCode) {
        throw new AppError('Product code cannot be changed', 400);
      }
    }

    const beforeState = item.toObject();

    // Validate categoryId change if provided
    if (updateData.categoryId !== undefined) {
      const incoming = updateData.categoryId;
      if (incoming === null || incoming === '') {
        item.categoryId = null;
      } else {
        const currentCatId = item.categoryId ? String(item.categoryId) : '';
        if (String(incoming) !== currentCatId) {
          // Changing category: must exist, belong to same store, and be active
          const resolvedCategory = await resolveActiveCategory({
            storeId,
            categoryId: incoming,
            session,
          });
          item.categoryId = resolvedCategory._id;
        }
      }
    }

    // Validate brandId change if provided
    if (updateData.brandId !== undefined) {
      const incoming = updateData.brandId;
      if (incoming === null || incoming === '') {
        item.brandId = null;
      } else {
        const currentBrandId = item.brandId ? String(item.brandId) : '';
        if (String(incoming) !== currentBrandId) {
          // Changing brand: must exist, belong to same store, and be active
          const resolvedBrand = await resolveActiveBrand({
            storeId,
            brandId: incoming,
            session,
          });
          item.brandId = resolvedBrand._id;
        }
      }
    }

    // Whitelist non-price fields
    const allowedFields = [
      'name',
      'classSeries',
      'size',
      'length',
      'variant',
      'sellingUnit',
      'unitsPerPack',
      'reorderPoint',
      'tax',
    ];

    for (const field of allowedFields) {
      if (updateData[field] !== undefined) {
        if (field === 'tax' && typeof updateData.tax === 'object') {
          const nextHsn =
            updateData.tax.hsnCode !== undefined
              ? String(updateData.tax.hsnCode || '').trim()
              : item.tax.hsnCode;
          const nextRate =
            updateData.tax.taxRatePercent !== undefined
              ? Number(updateData.tax.taxRatePercent)
              : item.tax.taxRatePercent;
          const nextSupplyType =
            updateData.tax.supplyType !== undefined
              ? updateData.tax.supplyType
                ? String(updateData.tax.supplyType).trim().toLowerCase()
                : undefined
              : item.tax.supplyType;
          if (
            nextSupplyType &&
            ['nil_rated', 'exempt', 'non_gst'].includes(nextSupplyType) &&
            Number(nextRate) > 0
          ) {
            throw new AppError(`Supply type '${nextSupplyType}' requires 0% tax rate.`, 400);
          }
          item.tax = {
            hsnCode: nextHsn,
            taxRatePercent: nextRate,
            ...(nextSupplyType ? { supplyType: nextSupplyType } : {}),
          };
        } else {
          item[field] = updateData[field];
        }
      }
    }

    if (
      updateData.purchasePricePaise !== undefined ||
      updateData.purchasePrice !== undefined
    ) {
      const updatedPurchase = resolvePurchasePriceFields({
        purchasePricePaise: updateData.purchasePricePaise,
        purchasePrice: updateData.purchasePrice,
      });
      if (updatedPurchase) {
        item.purchasePricePaise = updatedPurchase.purchasePricePaise;
        item.purchasePrice = updatedPurchase.purchasePrice;
      } else {
        item.purchasePricePaise = null;
        item.purchasePrice = null;
      }
    }

    // Full-spec duplicate check against other items in the store
    const dupSpecItem = await findDuplicateSpecItem({
      storeId,
      specFields: {
        name: item.name,
        categoryId: item.categoryId || null,
        brandId: item.brandId || null,
        classSeries: item.classSeries,
        size: item.size,
        length: item.length,
        variant: item.variant,
      },
      excludeItemId: item._id,
      session,
    });
    if (dupSpecItem) {
      throw new AppError(
        `Another item with the same name, category, brand, and specifications already exists (${dupSpecItem.productCode}).`,
        409
      );
    }

    if (updateData.barcode !== undefined) {
      const normalizedBarcode = normalizeBarcodeValue(updateData.barcode);
      if (normalizedBarcode) {
        const existingBarcode = await Item.findOne(
          scopeToStore({ barcode: normalizedBarcode, _id: { $ne: item._id } }, storeId)
        ).session(session || null);
        if (existingBarcode) {
          throw new AppError('An item with this barcode already exists in this store', 409);
        }
        item.barcode = normalizedBarcode;
      } else {
        item.barcode = undefined;
      }
    }

    item.updatedBy = actor;
    try {
      await item.save({ session: session || undefined });
    } catch (err) {
      if (err && err.code === 11000 && err.keyPattern?.barcode) {
        throw new AppError('An item with this barcode already exists in this store', 409);
      }
      throw err;
    }

    // Audit log
    await auditService.log({
      actor,
      storeId,
      action: 'ITEM_UPDATE',
      entity: 'Item',
      entityId: item._id,
      before: beforeState,
      after: item.toObject(),
      reason: 'Metadata update',
    });

    await item.populate('categoryId', 'name');
    await item.populate('brandId', 'name');
    const balance = await stockService.getStockBalance(storeId, item._id, session);
    return formatItemForResponse(item, balance);
  },

  /**
   * Sets selling price.
   * Records PriceHistory and AuditLog.
   * MRP never automatically becomes selling price.
   */
  async setSellingPrice({ storeId, actor, itemId, price, pricePaise, effectiveFrom, reason, session = null }) {
    const item = await Item.findOne(scopeToStore({ _id: itemId }, storeId)).session(session || null);
    if (!item) {
      throw new AppError('Item not found in this store', 404);
    }

    const newPricePaise =
      pricePaise !== null && pricePaise !== undefined && pricePaise !== ''
        ? Math.round(Number(pricePaise))
        : toPaise(price);
    if (newPricePaise === null || !Number.isFinite(newPricePaise) || newPricePaise < 0) {
      throw new AppError('Selling price must be a valid non-negative number', 400);
    }

    if (
      item.mrpPaise !== null &&
      item.mrpPaise !== undefined &&
      item.mrpPaise > 0 &&
      newPricePaise > item.mrpPaise
    ) {
      throw new AppError('Selling price cannot exceed MRP.', 400);
    }

    const oldPricePaise = item.sellingPricePaise;

    item.sellingPricePaise = newPricePaise;
    item.updatedBy = actor;
    await item.save({ session: session || undefined });

    // Append-only PriceHistory
    const historyEntry = new PriceHistory({
      storeId,
      itemId: item._id,
      field: 'sellingPrice',
      oldValuePaise: oldPricePaise,
      newValuePaise: newPricePaise,
      effectiveFrom: effectiveFrom ? new Date(effectiveFrom) : new Date(),
      reason: (reason || '').trim() || 'Admin price revision',
      changedBy: actor,
    });
    await historyEntry.save({ session: session || undefined });

    // Audit log
    await auditService.log({
      actor,
      storeId,
      action: 'ITEM_PRICE_UPDATE',
      entity: 'Item',
      entityId: item._id,
      before: { sellingPrice: toRupees(oldPricePaise) },
      after: { sellingPrice: toRupees(newPricePaise) },
      reason: reason || 'Price set by admin',
    });

    await item.populate('categoryId', 'name');
    await item.populate('brandId', 'name');
    const balance = await stockService.getStockBalance(storeId, item._id, session);
    return formatItemForResponse(item, balance);
  },

  /**
   * Changes item status ('draft', 'active', 'inactive').
   * Activating without a selling price throws AppError 400.
   */
  async setStatus({ storeId, actor, itemId, status, session = null }) {
    const item = await Item.findOne(scopeToStore({ _id: itemId }, storeId)).session(session || null);
    if (!item) {
      throw new AppError('Item not found in this store', 404);
    }

    if (!['draft', 'active', 'inactive'].includes(status)) {
      throw new AppError("Invalid status. Allowed values: 'draft', 'active', 'inactive'", 400);
    }

    // Activating without a selling price is blocked
    if (status === 'active' && (item.sellingPricePaise === null || item.sellingPricePaise === undefined)) {
      throw new AppError('Set selling price before activation', 400);
    }

    const oldStatus = item.status;
    item.status = status;
    item.updatedBy = actor;
    await item.save({ session: session || undefined });

    // Audit log
    await auditService.log({
      actor,
      storeId,
      action: 'ITEM_STATUS_CHANGE',
      entity: 'Item',
      entityId: item._id,
      before: { status: oldStatus },
      after: { status },
      reason: `Status changed from ${oldStatus} to ${status}`,
    });

    await item.populate('categoryId', 'name');
    await item.populate('brandId', 'name');
    const balance = await stockService.getStockBalance(storeId, item._id, session);
    return formatItemForResponse(item, balance);
  },

  /**
   * Retrieves single item with stock balance and populated category { id, name } and brand { id, name }.
   */
  async getItemById({ storeId, itemId, session = null }) {
    const item = await Item.findOne(scopeToStore({ _id: itemId }, storeId))
      .populate('categoryId', 'name')
      .populate('brandId', 'name')
      .session(session || null);
    if (!item) {
      throw new AppError('Item not found in this store', 404);
    }

    const balance = await stockService.getStockBalance(storeId, item._id, session);
    return formatItemForResponse(item, balance);
  },

  /**
   * Admin listing with search, filters, pagination, and stock balances.
   */
  async listItems({ storeId, filters = {}, pagination = {}, session = null }) {
    const scopedQuery = buildItemListQuery(storeId, filters);

    const { docs: items, pagination: paginationMeta } = await paginateQuery(Item, scopedQuery, {
      query: pagination,
      defaultLimit: 20,
      maxLimit: 100,
      sort: { createdAt: -1 },
      populate: [
        { path: 'categoryId', select: 'name' },
        { path: 'brandId', select: 'name' },
      ],
      session,
    });

    const itemIds = items.map((i) => i._id);
    const stockMap = await stockService.getStockBalances(storeId, itemIds, session);
    const formatted = items.map((item) => formatItemForResponse(item, stockMap[String(item._id)] || 0));

    return {
      items: formatted,
      ...paginationMeta,
      pagination: paginationMeta,
    };
  },

  /**
   * Exports filtered Item Master catalog as an Excel (.xlsx) workbook for Admin users.
   * Columns: Code, Item / Variant, MRP, Selling Price, Status, Stock.
   */
  async exportItemsExcel({ storeId, filters = {} }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const [store, items] = await Promise.all([
      Store.findById(storeObjectId).select('timezone').lean(),
      Item.find(buildItemListQuery(storeObjectId, filters))
        .sort({ createdAt: -1 })
        .populate([
          { path: 'categoryId', select: 'name' },
          { path: 'brandId', select: 'name' },
        ])
        .lean(),
    ]);

    const storeTimezone = store?.timezone || 'Asia/Kolkata';
    const itemIds = items.map((i) => i._id);
    const stockMap = await stockService.getStockBalances(storeObjectId, itemIds);
    const formatted = items.map((item) =>
      formatItemForResponse(item, stockMap[String(item._id)] || 0)
    );

    const rows = formatted.map((item) => ({
      code: item.productCode || '',
      itemVariant: formatItemVariantLabel(item),
      mrp: item.mrp !== null && item.mrp !== undefined ? item.mrp : '—',
      sellingPrice:
        item.sellingPrice !== null && item.sellingPrice !== undefined
          ? item.sellingPrice
          : 'Not set',
      status: ITEM_STATUS_LABELS[item.status] || item.status || 'Draft',
      stock: `${item.stockBalance || 0} ${item.sellingUnit || 'PCS'}`,
    }));

    const todayIso = getStoreToday(storeTimezone).isoDateString;

    return exportToExcelBuffer({
      sheetName: 'Item Master',
      columns: [
        { header: 'Code', key: 'code', width: 16 },
        { header: 'Item / Variant', key: 'itemVariant', width: 42 },
        { header: 'MRP', key: 'mrp', width: 14, style: { numFmt: '₹#,##0.00' } },
        { header: 'Selling Price', key: 'sellingPrice', width: 16, style: { numFmt: '₹#,##0.00' } },
        { header: 'Status', key: 'status', width: 12 },
        { header: 'Stock', key: 'stock', width: 14 },
      ],
      rows,
      filename: `retaila2z-items-${todayIso}.xlsx`,
      rightAlignKeys: ['mrp', 'sellingPrice', 'stock'],
    });
  },

  /**
   * Search for active items (salesman & admin billing lookup).
   * Only returns ACTIVE items. Page size max 20. Supports optional categoryId and brandId filters.
   */
  async searchActiveItems({ storeId, search = '', categoryId = null, brandId = null, pagination = {}, session = null }) {
    const query = { status: 'active' };

    if (search && search.trim()) {
      const term = escapeRegex(search.trim());
      const regex = new RegExp(term, 'i');
      query.$or = [{ productCode: regex }, { barcode: regex }, { name: regex }];
    }

    const rawCatId = categoryId || pagination.categoryId;
    if (rawCatId && String(rawCatId).trim()) {
      const cleanCatId = String(rawCatId).trim();
      if (!mongoose.Types.ObjectId.isValid(cleanCatId)) {
        throw new AppError('Invalid category', 400);
      }
      query.categoryId = new mongoose.Types.ObjectId(cleanCatId);
    }

    const rawBrandId = brandId || pagination.brandId;
    if (rawBrandId && String(rawBrandId).trim()) {
      const cleanBrandId = String(rawBrandId).trim();
      if (!mongoose.Types.ObjectId.isValid(cleanBrandId)) {
        throw new AppError('Invalid brand', 400);
      }
      query.brandId = new mongoose.Types.ObjectId(cleanBrandId);
    }

    const scopedQuery = scopeToStore(query, storeId);

    const { docs: items, pagination: paginationMeta } = await paginateQuery(Item, scopedQuery, {
      query: pagination,
      defaultLimit: 20,
      maxLimit: 20,
      sort: { name: 1 },
      populate: [
        { path: 'categoryId', select: 'name' },
        { path: 'brandId', select: 'name' },
      ],
      session,
    });

    const itemIds = items.map((i) => i._id);
    const stockMap = await stockService.getStockBalances(storeId, itemIds, session);
    const formatted = items.map((item) => formatItemForResponse(item, stockMap[String(item._id)] || 0));

    return {
      items: formatted,
      ...paginationMeta,
      pagination: paginationMeta,
    };
  },

  /**
   * Retrieves append-only PriceHistory for an item.
   */
  async getPriceHistory({ storeId, itemId, session = null }) {
    const item = await Item.findOne(scopeToStore({ _id: itemId }, storeId)).session(session || null);
    if (!item) {
      throw new AppError('Item not found in this store', 404);
    }

    const history = await PriceHistory.find(scopeToStore({ itemId }, storeId))
      .sort({ createdAt: -1 })
      .session(session || null);

    return history.map((h) => {
      const obj = h.toObject();
      obj.oldValue = toRupees(obj.oldValuePaise);
      obj.newValue = toRupees(obj.newValuePaise);
      return obj;
    });
  },

  /**
   * Scans an active item in the store by exact barcode match, falling back to exact productCode match.
   * Returns formatted item with current stockBalance.
   */
  async scanItemByCode({ storeId, code, session = null }) {
    const cleanCode = String(code || '').trim();
    if (!cleanCode) {
      throw new AppError('Barcode or product code is required', 400);
    }

    // 1. Exact barcode match on active item
    let item = await Item.findOne(
      scopeToStore({ barcode: cleanCode, status: 'active' }, storeId)
    )
      .populate('categoryId', 'name')
      .populate('brandId', 'name')
      .session(session || null);

    // 2. Fallback to exact productCode match on active item
    if (!item) {
      item = await Item.findOne(
        scopeToStore({ productCode: cleanCode, status: 'active' }, storeId)
      )
        .populate('categoryId', 'name')
        .populate('brandId', 'name')
        .session(session || null);
    }

    if (!item) {
      throw new AppError(`No active item found for code "${cleanCode}"`, 404);
    }

    const balance = await stockService.getStockBalance(storeId, item._id, session);
    return formatItemForResponse(item, balance);
  },

  /**
   * Generates a unique internal EAN-13 barcode (prefix "20" + 10 random digits + check digit) for the store.
   */
  async generateInternalBarcode({ storeId, session = null }) {
    for (let attempt = 0; attempt < 25; attempt++) {
      const candidate = generateCandidateEan13();
      const exists = await Item.exists(
        scopeToStore({ $or: [{ barcode: candidate }, { productCode: candidate }] }, storeId)
      ).session(session || null);
      if (!exists) {
        return candidate;
      }
    }

    throw new AppError('Unable to generate a unique barcode after maximum retries', 500);
  },

  /**
   * Generates a unique internal EAN-13 barcode and saves it directly to Item.barcode in DB.
   * Refuses to overwrite an existing barcode unless confirmReplace is explicitly true.
   */
  async assignGeneratedBarcode({
    storeId,
    itemId = null,
    itemDoc = null,
    confirmReplace = false,
    actor = null,
    reason = 'Internal EAN-13 barcode generated',
    session = null,
  }) {
    const item =
      itemDoc ||
      (await Item.findOne(scopeToStore({ _id: itemId }, storeId)).session(session || null));

    if (!item) {
      throw new AppError('Item not found in this store', 404);
    }

    const previousBarcode = normalizeBarcodeValue(item.barcode);
    if (previousBarcode && !confirmReplace) {
      throw new AppError('Existing barcode cannot be replaced without confirmation', 409);
    }

    for (let attempt = 0; attempt < 25; attempt++) {
      const candidate = await this.generateInternalBarcode({ storeId, session });
      item.barcode = candidate;
      if (actor) {
        item.updatedBy = actor;
      }

      try {
        await item.save({ session: session || undefined });
      } catch (err) {
        if (err && err.code === 11000 && err.keyPattern?.barcode) {
          continue;
        }
        throw err;
      }

      if (actor) {
        await auditService.log({
          actor,
          storeId,
          action: 'ITEM_UPDATE',
          entity: 'Item',
          entityId: item._id,
          before: { barcode: previousBarcode || null },
          after: { barcode: candidate },
          reason,
        });
      }

      return {
        barcode: candidate,
        item: formatItemForResponse(item),
      };
    }

    throw new AppError('Unable to generate and save a unique barcode after maximum retries', 500);
  },

  /**
   * Generates a printable barcode label buffer (png | qr | zpl) using Item.barcode.
   * If Item.barcode is empty, auto-generates and saves an EAN-13 barcode first.
   */
  async generateBarcodeLabel({
    storeId,
    itemId,
    actor = null,
    type = 'png',
    size = '50x30',
    session = null,
  }) {
    const item = await Item.findOne(scopeToStore({ _id: itemId }, storeId)).session(session || null);

    if (!item) {
      throw new AppError('Item not found in this store', 404);
    }

    const existingBarcode = normalizeBarcodeValue(item.barcode);
    if (!existingBarcode) {
      await this.assignGeneratedBarcode({
        storeId,
        itemDoc: item,
        actor,
        reason: 'Auto-generated EAN-13 barcode on label download',
        session,
      });
    } else {
      item.barcode = existingBarcode;
    }

    const plainItem = item.toObject ? item.toObject() : { ...item };
    return generateBarcodeLabelBuffer({ item: plainItem, type, size });
  },

  /**
   * Retrieves chronological stock movements for an item in a store.
   * Includes sourceType, sourceId, and for purchase movements: purchaseNumber & supplier name.
   */
  async getStockMovements({ storeId, itemId, session = null }) {
    return stockService.getStockMovements({ storeId, itemId, session });
  },
};

export default itemService;

