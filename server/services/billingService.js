import mongoose from 'mongoose';
import BillDraft from '../models/BillDraft.js';
import DiscountRequest from '../models/DiscountRequest.js';
import CreditOverrideRequest from '../models/CreditOverrideRequest.js';
import Item from '../models/Item.js';
import Customer from '../models/Customer.js';
import Counter from '../models/Counter.js';
import { scopeToStore } from '../middleware/auth.js';
import { AppError } from '../utils/AppError.js';
import { toRupees } from '../utils/money.js';
import { paginateQuery } from '../utils/pagination.js';
import { normalizeIndianMobile } from '../utils/phone.js';
import { computeLineAmount, computeTotals } from '../utils/billTotals.js';
import { GST_SUPPLY_TYPES, resolveGstUqc } from '../utils/gstRules.js';
import { parseSmartList } from '../utils/smartListParser.js';
import { classifySearchCandidates } from '../utils/fuzzyMatcher.js';
import { getCreditProfile, getCustomerCredit } from './customerCreditAdapter.js';
import { evaluateDraft } from './billValidationService.js';
import { stockService } from './stockService.js';
import auditService from './auditService.js';
import { serializeDraftForRole } from '../utils/serializer.js';
import { assertDraftAccess } from '../utils/draftAccess.js';
import billingConfig from '../config/billingConfig.js';
import aiExtractionService from './aiExtractionService.js';

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Generates an auto-incremented, collision-free draftNumber (e.g. D-000001) for the store.
 */
export async function generateUniqueDraftNumber(storeId, session = null) {
  const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
  const filter = scopeToStore({ key: 'draftNo' }, storeObjectId);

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
          { $setOnInsert: { storeId: storeObjectId, key: 'draftNo', seq: 0 } },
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

    const candidate = `D-${String(counter.seq).padStart(6, '0')}`;
    const exists = await BillDraft.exists(
      scopeToStore({ draftNumber: candidate }, storeObjectId)
    ).session(session || null);

    if (!exists) {
      return candidate;
    }
  }

  return `D-${Date.now().toString().slice(-6)}`;
}

/**
 * Invalidate approvals hook (BRD APR-03).
 * Auto-invalidates pending or approved discounts upon any draft mutation.
 */
export async function invalidateApprovals(draft, actor = null, session = null) {
  draft.version = (draft.version || 1) + 1;

  if (draft.discountStatus === 'approved') {
    draft.discountStatus = 'none';
    draft.discountPaise = 0;
    draft.discountApprovedPaise = null;
    draft.discountApprovedPercent = null;
    draft.discountApprovedAt = null;
    draft.discountApprovedBy = null;
    draft.discountApprovalSnapshot = null;
    const oldRequestId = draft.discountRequestId;
    draft.discountRequestId = null;

    if (oldRequestId) {
      await DiscountRequest.updateOne(
        { _id: oldRequestId },
        { status: 'expired' },
        { session: session || undefined }
      );
    }
    await DiscountRequest.updateMany(
      { draftId: draft._id, status: { $in: ['pending', 'approved'] } },
      { status: 'expired' },
      { session: session || undefined }
    );

    await auditService.log({
      actor: actor || 'SYSTEM',
      storeId: draft.storeId,
      action: 'DISCOUNT_AUTO_INVALIDATED',
      entity: 'BillDraft',
      entityId: draft._id,
      reason: 'draft changed',
    });
  } else if (draft.discountStatus === 'pending') {
    const oldRequestId = draft.discountRequestId;
    draft.discountStatus = 'none';
    draft.discountPaise = 0;
    draft.discountRequestId = null;

    if (oldRequestId) {
      await DiscountRequest.updateOne(
        { _id: oldRequestId },
        { status: 'expired' },
        { session: session || undefined }
      );
    }
    await DiscountRequest.updateMany(
      { draftId: draft._id, status: 'pending' },
      { status: 'expired' },
      { session: session || undefined }
    );

    await auditService.log({
      actor: actor || 'SYSTEM',
      storeId: draft.storeId,
      action: 'DISCOUNT_AUTO_CANCELLED',
      entity: 'BillDraft',
      entityId: draft._id,
      reason: 'draft changed',
    });
  } else {
    draft.discountStatus = 'none';
    draft.discountPaise = 0;
  }

  // Credit Override Auto-Invalidation (BRD APR-04, Task 5C)
  if (draft.creditOverrideStatus === 'approved') {
    draft.creditOverrideStatus = 'none';
    draft.creditOverrideApprovedAt = null;
    draft.creditOverrideApprovedBy = null;
    draft.creditOverrideApprovalSnapshot = null;
    draft.creditOverrideReason = '';
    const oldOverrideId = draft.creditOverrideRequestId;
    draft.creditOverrideRequestId = null;

    if (oldOverrideId) {
      await CreditOverrideRequest.updateOne(
        { _id: oldOverrideId },
        { status: 'expired' },
        { session: session || undefined }
      );
    }
    await CreditOverrideRequest.updateMany(
      { draftId: draft._id, status: { $in: ['pending', 'approved'] } },
      { status: 'expired' },
      { session: session || undefined }
    );

    await auditService.log({
      actor: actor || 'SYSTEM',
      storeId: draft.storeId,
      action: 'CREDIT_OVERRIDE_AUTO_INVALIDATED',
      entity: 'BillDraft',
      entityId: draft._id,
      reason: 'draft changed',
    });
  } else if (draft.creditOverrideStatus === 'pending') {
    const oldOverrideId = draft.creditOverrideRequestId;
    draft.creditOverrideStatus = 'none';
    draft.creditOverrideRequestId = null;

    if (oldOverrideId) {
      await CreditOverrideRequest.updateOne(
        { _id: oldOverrideId },
        { status: 'expired' },
        { session: session || undefined }
      );
    }
    await CreditOverrideRequest.updateMany(
      { draftId: draft._id, status: 'pending' },
      { status: 'expired' },
      { session: session || undefined }
    );

    await auditService.log({
      actor: actor || 'SYSTEM',
      storeId: draft.storeId,
      action: 'CREDIT_OVERRIDE_AUTO_CANCELLED',
      entity: 'BillDraft',
      entityId: draft._id,
      reason: 'draft changed while pending',
    });
  }
}

/**
 * Prepares validation context and evaluates the draft against live store data.
 */
export async function buildValidationContext(storeId, draft, session = null) {
  const lines = draft.lines || [];
  const itemIds = lines
    .map((l) => l.itemId)
    .filter(Boolean)
    .map((id) => id.toString());

  const uniqueItemIds = [...new Set(itemIds)];

  let itemsMap = new Map();
  let stockBalances = {};

  if (uniqueItemIds.length > 0) {
    const objectIds = uniqueItemIds.map((id) => new mongoose.Types.ObjectId(id));
    const items = await Item.find(
      scopeToStore({ _id: { $in: objectIds } }, storeId)
    )
      .session(session || null)
      .lean();

    for (const item of items) {
      itemsMap.set(item._id.toString(), item);
    }

    stockBalances = await stockService.getStockBalances(storeId, uniqueItemIds, session);
  }

  let creditProfile = null;
  if (draft.customerId) {
    creditProfile = await getCreditProfile(storeId, draft.customerId, session);
  }

  const validation = evaluateDraft(draft, {
    itemsMap,
    stockBalances,
    creditProfile,
    config: billingConfig,
  });

  return {
    itemsMap,
    stockBalances,
    creditProfile,
    validation,
    config: billingConfig,
  };
}

/**
 * Formats specText from Item fields: classSeries, size, length, variant.
 */
function buildSpecText(item) {
  if (!item) return '';
  return [item.classSeries, item.size, item.length, item.variant].filter(Boolean).join(' ').trim();
}

function extractItemGstSnapshot(item) {
  const rawRate = item?.tax?.taxRatePercent;
  const taxRatePercent =
    rawRate !== undefined &&
    rawRate !== null &&
    rawRate !== '' &&
    Number.isFinite(Number(rawRate))
      ? Number(rawRate)
      : null;

  const rawSupply = item?.tax?.supplyType
    ? String(item.tax.supplyType).trim().toLowerCase()
    : '';
  let supplyType = GST_SUPPLY_TYPES.includes(rawSupply) ? rawSupply : undefined;
  if (taxRatePercent !== null && taxRatePercent > 0 && !supplyType) {
    supplyType = 'taxable';
  }

  return {
    hsnCode: String(item?.tax?.hsnCode || '').trim(),
    uqc: resolveGstUqc(item?.sellingUnit || 'PCS'),
    supplyType,
    taxRatePercent,
  };
}

function buildAtlasSearchPipeline(storeObjectId, searchText) {
  return [
    {
      $search: {
        index: 'default',
        compound: {
          should: [
            {
              text: {
                query: searchText,
                path: ['name', 'classSeries', 'size', 'variant'],
                fuzzy: {
                  maxEdits: 2,
                  prefixLength: 1,
                  maxExpansions: 50,
                },
              },
            },
            {
              text: {
                query: searchText,
                path: 'productCode',
                fuzzy: {
                  maxEdits: 1,
                  prefixLength: 1,
                  maxExpansions: 20,
                },
              },
            },
          ],
          minimumShouldMatch: 1,
        },
      },
    },
    {
      $match: {
        storeId: storeObjectId,
        status: 'active',
        sellingPricePaise: { $ne: null },
      },
    },
    {
      $addFields: {
        searchScore: { $meta: 'searchScore' },
      },
    },
    {
      $limit: 15,
    },
  ];
}

async function execItemFind(filter, session = null) {
  const q = Item.find(filter);
  const withSession = session && typeof q.session === 'function' ? q.session(session) : q;
  return typeof withSession.lean === 'function' ? withSession.lean() : withSession;
}

async function hasReadyAtlasSearchIndex() {
  try {
    const col = Item.collection;
    if (!col || typeof col.listSearchIndexes !== 'function') {
      return false;
    }
    const isStubbed = Object.prototype.hasOwnProperty.call(col, 'listSearchIndexes');
    const isConnected = Item.db?.readyState === 1 || mongoose.connection.readyState === 1;
    if (!isStubbed && !isConnected) {
      return false;
    }
    const indexes = await col.listSearchIndexes('default').toArray();
    return (
      Array.isArray(indexes) &&
      indexes.some((idx) => idx.queryable !== false && idx.status !== 'FAILED')
    );
  } catch {
    return false;
  }
}

async function resolveSmartSearchCandidates({ storeObjectId, queryName, session, catalogCache }) {
  const cleanName = String(queryName || '').trim();
  if (!cleanName) {
    return { state: 'none', items: [] };
  }

  // 1. Exact productCode match (unique code per store stays auto-matched 'perfect')
  const exactCodeItems = await execItemFind(
    scopeToStore(
      {
        status: 'active',
        sellingPricePaise: { $ne: null },
        productCode: new RegExp(`^${escapeRegex(cleanName)}$`, 'i'),
      },
      storeObjectId
    ),
    session
  );
  if (Array.isArray(exactCodeItems) && exactCodeItems.length === 1) {
    return { state: 'perfect', items: exactCodeItems };
  }
  if (Array.isArray(exactCodeItems) && exactCodeItems.length > 1) {
    return { state: 'multiple', items: exactCodeItems };
  }

  // 2. MongoDB Atlas Fuzzy Search ($search)
  let searchCandidates = [];
  let searchErrored = false;
  try {
    const pipeline = buildAtlasSearchPipeline(storeObjectId, cleanName);
    const aggQuery = Item.aggregate(pipeline);
    searchCandidates = await (
      session && typeof aggQuery?.session === 'function'
        ? aggQuery.session(session)
        : aggQuery
    );
  } catch {
    searchErrored = true;
    searchCandidates = [];
  }

  if (Array.isArray(searchCandidates) && searchCandidates.length > 0) {
    const classified = classifySearchCandidates(searchCandidates, cleanName, 10);
    if (classified.state !== 'none') {
      return classified;
    }
    return {
      state: searchCandidates.length === 1 ? 'perfect' : 'multiple',
      items: searchCandidates.slice(0, 10),
    };
  }

  // 3. Fallback when Atlas Search index is unavailable/unindexed or $search is unsupported (e.g. local/tests)
  if (!searchErrored && catalogCache.indexReady === null) {
    catalogCache.indexReady = await hasReadyAtlasSearchIndex();
  }
  if (searchErrored || !catalogCache.indexReady) {
    if (catalogCache.items === null) {
      catalogCache.items = await execItemFind(
        scopeToStore(
          {
            status: 'active',
            sellingPricePaise: { $ne: null },
          },
          storeObjectId
        ),
        session
      );
    }
    return classifySearchCandidates(catalogCache.items || [], cleanName, 10);
  }

  return { state: 'none', items: [] };
}

function formatSmartItemOption(item, stockMap, userRole) {
  const idStr = item._id.toString();
  const rawAvailable = stockMap[idStr];
  const availableQty =
    rawAvailable !== undefined && rawAvailable !== null && !isNaN(Number(rawAvailable))
      ? Math.round(Number(rawAvailable) * 1000) / 1000
      : null;

  const option = {
    id: idStr,
    _id: idStr,
    itemId: idStr,
    productCode: item.productCode,
    name: item.name,
    specText: buildSpecText(item),
    unitLabel: item.sellingUnit || 'PCS',
    unitsPerPack: item.unitsPerPack || 1,
    availableQty,
    stock: {
      availableBase: availableQty,
      enough: availableQty !== null ? availableQty > 0 : false,
    },
  };

  if (userRole === 'admin') {
    option.rate = toRupees(item.sellingPricePaise);
  }

  return option;
}

function appendOrMergeMatchedLine(draft, item, entry) {
  const requestedPack = entry.unitType === 'PACK' && Number(item.unitsPerPack || 1) > 1;
  const effectiveUnitType = requestedPack ? 'PACK' : 'UNIT';
  const unitsPerPack = effectiveUnitType === 'PACK' ? Number(item.unitsPerPack || 1) : 1;
  const qty = Number(entry.qty) > 0 ? Number(entry.qty) : 1;
  const quantityBase =
    effectiveUnitType === 'PACK'
      ? Math.round(qty * unitsPerPack * 1000) / 1000
      : qty;
  const amountPaise = computeLineAmount(quantityBase, item.sellingPricePaise);

  const existingLine = draft.lines.find(
    (l) =>
      l.status === 'matched' &&
      l.itemId &&
      l.itemId.toString() === item._id.toString() &&
      l.unitType === effectiveUnitType
  );

  if (existingLine) {
    existingLine.quantity = Math.round((existingLine.quantity + qty) * 1000) / 1000;
    existingLine.quantityBase =
      existingLine.unitType === 'PACK'
        ? Math.round(existingLine.quantity * unitsPerPack * 1000) / 1000
        : existingLine.quantity;
    existingLine.amountPaise = computeLineAmount(
      existingLine.quantityBase,
      existingLine.rateSnapshotPaise
    );
    return { merged: true, unitType: effectiveUnitType };
  }

  if (draft.lines.length >= billingConfig.MAX_LINES_PER_DRAFT) {
    throw new AppError(
      `Maximum limit of ${billingConfig.MAX_LINES_PER_DRAFT} lines per draft reached`,
      400
    );
  }

  const gstSnapshot = extractItemGstSnapshot(item);
  draft.lines.push({
    lineId: new mongoose.Types.ObjectId(),
    status: 'matched',
    itemId: item._id,
    productCode: item.productCode,
    itemName: item.name,
    specText: buildSpecText(item),
    unitType: effectiveUnitType,
    unitsPerPack,
    unitLabel: item.sellingUnit || 'PCS',
    quantity: qty,
    quantityBase,
    rateSnapshotPaise: item.sellingPricePaise,
    amountPaise,
    hsnCode: gstSnapshot.hsnCode,
    uqc: gstSnapshot.uqc,
    supplyType: gstSnapshot.supplyType,
    taxRatePercent: gstSnapshot.taxRatePercent,
    unclearReason: null,
    inputText: entry.inputText,
    sourceKind: 'typed',
    suggestions: [],
    addedAt: new Date(),
  });

  return { merged: false, unitType: effectiveUnitType };
}

/**
 * Billing Service - All business logic and database queries for Bill Drafts.
 */
export const billingService = {
  assertDraftAccess,
  buildValidationContext,
  /**
   * Creates a new bill draft.
   */
  async createDraft({ storeId, actor, userRole, data = {}, session = null }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const billType = data.billType === 'credit' ? 'credit' : 'cash';

    let customerId = null;
    if (data.customerId) {
      const customer = await Customer.findOne(
        scopeToStore({ _id: data.customerId }, storeObjectId)
      ).session(session || null);

      if (!customer) {
        throw new AppError('Customer not found in this store', 400);
      }
      if (!customer.isActive) {
        throw new AppError('Customer account is inactive', 400);
      }
      customerId = customer._id;
    }

    // WalkIn normalization
    let walkIn = { name: '', mobile: '' };
    if (data.walkIn && typeof data.walkIn === 'object') {
      const rawName = String(data.walkIn.name || '').trim().slice(0, 100);
      const rawMobile = data.walkIn.mobile ? String(data.walkIn.mobile).trim() : '';
      const normalized = normalizeIndianMobile(rawMobile);
      walkIn = {
        name: rawName,
        mobile: normalized || rawMobile,
      };
    }

    const draftNumber = await generateUniqueDraftNumber(storeObjectId, session);

    const draft = new BillDraft({
      storeId: storeObjectId,
      draftNumber,
      ownerId: actor._id,
      billType,
      customerId,
      walkIn,
      lines: [],
      status: 'open',
      version: 1,
      totalPaise: 0,
      discountStatus: 'none',
      discountPaise: 0,
      pricedAt: new Date(),
      createdBy: {
        id: actor._id.toString(),
        name: actor.name || 'Unknown',
        role: userRole,
      },
      updatedBy: {
        id: actor._id.toString(),
        name: actor.name || 'Unknown',
        role: userRole,
      },
    });

    await draft.save({ session: session || undefined });

    await auditService.log({
      actor,
      storeId: storeObjectId,
      action: 'DRAFT_CREATE',
      entity: 'BillDraft',
      entityId: draft._id,
      after: { draftNumber, billType, customerId },
    });

    const context = await buildValidationContext(storeObjectId, draft, session);
    return serializeDraftForRole(draft, userRole, context);
  },

  /**
   * Updates top-level bill draft attributes (billType, customerId, walkIn).
   */
  async updateDraft({ storeId, actor, userRole, draftId, data = {}, session = null }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const draft = await BillDraft.findOne(
      scopeToStore({ _id: draftId }, storeObjectId)
    ).session(session || null);

    assertDraftAccess(draft, actor, userRole, storeObjectId);

    if (draft.status !== 'open') {
      throw new AppError('Cannot edit a discarded or finalized draft', 400);
    }

    // Optimistic concurrency check
    if (data.expectedVersion !== undefined && data.expectedVersion !== null) {
      if (parseInt(data.expectedVersion, 10) !== draft.version) {
        const context = await buildValidationContext(storeObjectId, draft, session);
        throw new AppError('Draft has been modified by another request', 409, {
          code: 'STALE_DRAFT',
          draft: serializeDraftForRole(draft, userRole, context),
        });
      }
    }

    if (data.billType !== undefined) {
      draft.billType = data.billType === 'credit' ? 'credit' : 'cash';
    }

    if (data.customerId !== undefined) {
      if (data.customerId === null || data.customerId === '') {
        draft.customerId = null;
      } else {
        const customer = await Customer.findOne(
          scopeToStore({ _id: data.customerId }, storeObjectId)
        ).session(session || null);

        if (!customer) {
          throw new AppError('Customer not found in this store', 400);
        }
        if (!customer.isActive) {
          throw new AppError('Customer account is inactive', 400);
        }
        draft.customerId = customer._id;
      }
    }

    if (data.walkIn !== undefined) {
      const rawName = String(data.walkIn?.name || '').trim().slice(0, 100);
      const rawMobile = data.walkIn?.mobile ? String(data.walkIn.mobile).trim() : '';
      const normalized = normalizeIndianMobile(rawMobile);
      draft.walkIn = {
        name: rawName,
        mobile: normalized || rawMobile,
      };
    }

    await invalidateApprovals(draft, actor, session);
    draft.updatedBy = {
      id: actor._id.toString(),
      name: actor.name || 'Unknown',
      role: userRole,
    };

    await draft.save({ session: session || undefined });

    const context = await buildValidationContext(storeObjectId, draft, session);
    return serializeDraftForRole(draft, userRole, context);
  },

  /**
   * Parses raw natural/messy list entries using rule-based extraction + MongoDB Atlas Fuzzy Search ($search).
   * Auto-adds 'perfect' matches directly to the draft, and returns 'multiple' options or 'none' items for modal resolution.
   */
  async parseAndAddLines({ storeId, actor, userRole, draftId, text, expectedVersion, session = null }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const draft = await BillDraft.findOne(
      scopeToStore({ _id: draftId }, storeObjectId)
    ).session(session || null);

    assertDraftAccess(draft, actor, userRole, storeObjectId);

    if (draft.status !== 'open') {
      throw new AppError('Cannot edit a discarded draft', 400);
    }

    // Optimistic concurrency check
    if (expectedVersion !== undefined && expectedVersion !== null) {
      if (parseInt(expectedVersion, 10) !== draft.version) {
        const context = await buildValidationContext(storeObjectId, draft, session);
        throw new AppError('Draft has been modified by another request', 409, {
          code: 'STALE_DRAFT',
          draft: serializeDraftForRole(draft, userRole, context),
        });
      }
    }

    const entries = parseSmartList(text);
    const catalogCache = { indexReady: null, items: null };

    let matchedCount = 0;
    let perfectCount = 0;
    let multipleCount = 0;
    let noneCount = 0;
    let mergedCount = 0;

    const intermediateResults = [];
    const candidateItemIds = new Set();

    for (const entry of entries) {
      const searchResult = await resolveSmartSearchCandidates({
        storeObjectId,
        queryName: entry.name,
        session,
        catalogCache,
      });

      if (searchResult.state === 'perfect' && searchResult.items.length === 1) {
        const item = searchResult.items[0];
        const { merged, unitType } = appendOrMergeMatchedLine(draft, item, entry);
        perfectCount += 1;
        matchedCount += 1;
        if (merged) {
          mergedCount += 1;
        }
        candidateItemIds.add(item._id.toString());
        intermediateResults.push({
          status: 'perfect',
          inputText: entry.inputText,
          name: entry.name,
          qty: entry.qty,
          unitType,
          merged,
          rawItem: item,
        });
      } else if (searchResult.state === 'multiple' && searchResult.items.length > 1) {
        multipleCount += 1;
        for (const opt of searchResult.items) {
          candidateItemIds.add(opt._id.toString());
        }
        intermediateResults.push({
          status: 'multiple',
          inputText: entry.inputText,
          name: entry.name,
          qty: entry.qty,
          unitType: entry.unitType,
          rawOptions: searchResult.items,
        });
      } else {
        noneCount += 1;
        intermediateResults.push({
          status: 'none',
          inputText: entry.inputText,
          name: entry.name,
          rawName: entry.name,
          qty: entry.qty,
          unitType: entry.unitType,
          rawOptions: [],
        });
      }
    }

    if (perfectCount > 0) {
      await invalidateApprovals(draft, actor, session);
      draft.pricedAt = new Date();

      const totals = computeTotals(draft.lines, billingConfig);
      draft.totalPaise = totals.totalPaise;

      draft.updatedBy = {
        id: actor._id.toString(),
        name: actor.name || 'Unknown',
        role: userRole,
      };

      await draft.save({ session: session || undefined });
    }

    let stockMap = {};
    const allCandidateIds = [...candidateItemIds];
    if (allCandidateIds.length > 0) {
      try {
        stockMap = await stockService.getStockBalances(storeObjectId, allCandidateIds, session);
      } catch {
        stockMap = {};
      }
    }

    const results = intermediateResults.map((resItem) => {
      if (resItem.status === 'perfect') {
        return {
          status: 'perfect',
          inputText: resItem.inputText,
          name: resItem.name,
          qty: resItem.qty,
          unitType: resItem.unitType,
          merged: resItem.merged,
          item: formatSmartItemOption(resItem.rawItem, stockMap, userRole),
        };
      }
      if (resItem.status === 'multiple') {
        return {
          status: 'multiple',
          inputText: resItem.inputText,
          name: resItem.name,
          qty: resItem.qty,
          unitType: resItem.unitType,
          options: resItem.rawOptions.map((opt) =>
            formatSmartItemOption(opt, stockMap, userRole)
          ),
        };
      }
      return {
        status: 'none',
        inputText: resItem.inputText,
        name: resItem.name,
        rawName: resItem.rawName,
        qty: resItem.qty,
        unitType: resItem.unitType,
        options: [],
      };
    });

    const context = await buildValidationContext(storeObjectId, draft, session);
    const unresolvedCount = multipleCount + noneCount;

    return {
      draft: serializeDraftForRole(draft, userRole, context),
      results,
      parseSummary: {
        entries: entries.length,
        matched: matchedCount,
        perfect: perfectCount,
        multiple: multipleCount,
        none: noneCount,
        unclear: unresolvedCount,
        merged: mergedCount,
      },
      parsedSummary: {
        entries: entries.length,
        matchedCount,
        perfectCount,
        multipleCount,
        noneCount,
        unclearCount: unresolvedCount,
        mergedCount,
      },
    };
  },

  /**
   * Extracts items text from an uploaded image/PDF/DOCX via AI + document parsers,
   * then runs smart parsing & fuzzy item matching identically to parseAndAddLines.
   */
  async extractAndAddLinesFromFile({
    storeId,
    actor,
    userRole,
    draftId,
    file,
    expectedVersion,
    extractor = aiExtractionService,
    session = null,
  }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const draft = await BillDraft.findOne(
      scopeToStore({ _id: draftId }, storeObjectId)
    ).session(session || null);

    assertDraftAccess(draft, actor, userRole, storeObjectId);

    if (draft.status !== 'open') {
      throw new AppError('Cannot edit a discarded draft', 400);
    }

    if (expectedVersion !== undefined && expectedVersion !== null) {
      if (parseInt(expectedVersion, 10) !== draft.version) {
        const context = await buildValidationContext(storeObjectId, draft, session);
        throw new AppError('Draft has been modified by another request', 409, {
          code: 'STALE_DRAFT',
          draft: serializeDraftForRole(draft, userRole, context),
        });
      }
    }

    const extractedText = await extractor.extractItemsTextFromFile(file);
    const parseResult = await this.parseAndAddLines({
      storeId,
      actor,
      userRole,
      draftId,
      text: extractedText,
      expectedVersion,
      session,
    });

    return {
      ...parseResult,
      extractedText,
    };
  },

  /**
   * Adds a single line from the Find Item search UI.
   */
  async addLineByItem({ storeId, actor, userRole, draftId, data = {}, session = null }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const draft = await BillDraft.findOne(
      scopeToStore({ _id: draftId }, storeObjectId)
    ).session(session || null);

    assertDraftAccess(draft, actor, userRole, storeObjectId);

    if (draft.status !== 'open') {
      throw new AppError('Cannot edit a discarded draft', 400);
    }

    if (data.expectedVersion !== undefined && data.expectedVersion !== null) {
      if (parseInt(data.expectedVersion, 10) !== draft.version) {
        const context = await buildValidationContext(storeObjectId, draft, session);
        throw new AppError('Draft has been modified by another request', 409, {
          code: 'STALE_DRAFT',
          draft: serializeDraftForRole(draft, userRole, context),
        });
      }
    }

    if (draft.lines.length >= billingConfig.MAX_LINES_PER_DRAFT) {
      throw new AppError(`Maximum limit of ${billingConfig.MAX_LINES_PER_DRAFT} lines per draft reached`, 400);
    }

    const item = await Item.findOne(
      scopeToStore({ _id: data.itemId }, storeObjectId)
    ).session(session || null);

    if (!item) {
      throw new AppError('Item not found', 400);
    }
    if (item.status !== 'active') {
      throw new AppError('Cannot add an inactive item', 400);
    }
    if (item.sellingPricePaise === null || item.sellingPricePaise === undefined) {
      throw new AppError('Cannot add an item without a selling price', 400);
    }

    const unitType = data.unitType === 'PACK' ? 'PACK' : 'UNIT';
    if (unitType === 'PACK' && (!item.unitsPerPack || item.unitsPerPack <= 1)) {
      throw new AppError('Item has no pack conversion', 400);
    }

    const quantity = Number(data.quantity);
    const unitsPerPack = unitType === 'PACK' ? Number(item.unitsPerPack || 1) : 1;
    const quantityBase = unitType === 'PACK'
      ? Math.round(quantity * unitsPerPack * 1000) / 1000
      : quantity;
    const amountPaise = computeLineAmount(quantityBase, item.sellingPricePaise);

    // Merge check
    const existingLine = draft.lines.find(
      (l) =>
        l.status === 'matched' &&
        l.itemId &&
        l.itemId.toString() === item._id.toString() &&
        l.unitType === unitType
    );

    let mergedInto = null;
    if (existingLine) {
      mergedInto = existingLine.lineId.toString();
      existingLine.quantity = Math.round((existingLine.quantity + quantity) * 1000) / 1000;
      existingLine.quantityBase =
        existingLine.unitType === 'PACK'
          ? Math.round(existingLine.quantity * unitsPerPack * 1000) / 1000
          : existingLine.quantity;
      existingLine.amountPaise = computeLineAmount(
        existingLine.quantityBase,
        existingLine.rateSnapshotPaise
      );
    } else {
      const gstSnapshot = extractItemGstSnapshot(item);
      draft.lines.push({
        lineId: new mongoose.Types.ObjectId(),
        status: 'matched',
        itemId: item._id,
        productCode: item.productCode,
        itemName: item.name,
        specText: buildSpecText(item),
        unitType,
        unitsPerPack,
        unitLabel: item.sellingUnit || 'PCS',
        quantity,
        quantityBase,
        rateSnapshotPaise: item.sellingPricePaise,
        amountPaise,
        hsnCode: gstSnapshot.hsnCode,
        uqc: gstSnapshot.uqc,
        supplyType: gstSnapshot.supplyType,
        taxRatePercent: gstSnapshot.taxRatePercent,
        unclearReason: null,
        inputText: '',
        sourceKind: 'search',
        suggestions: [],
        addedAt: new Date(),
      });
    }

    await invalidateApprovals(draft, actor, session);
    draft.pricedAt = new Date();

    const totals = computeTotals(draft.lines, billingConfig);
    draft.totalPaise = totals.totalPaise;

    draft.updatedBy = {
      id: actor._id.toString(),
      name: actor.name || 'Unknown',
      role: userRole,
    };

    await draft.save({ session: session || undefined });

    const context = await buildValidationContext(storeObjectId, draft, session);

    return {
      draft: serializeDraftForRole(draft, userRole, context),
      mergedInto,
    };
  },

  /**
   * Updates an existing line (quantity, unitType, or resolves an unclear line with itemId).
   */
  async updateLine({ storeId, actor, userRole, draftId, lineId, data = {}, session = null }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const draft = await BillDraft.findOne(
      scopeToStore({ _id: draftId }, storeObjectId)
    ).session(session || null);

    assertDraftAccess(draft, actor, userRole, storeObjectId);

    if (draft.status !== 'open') {
      throw new AppError('Cannot edit a discarded draft', 400);
    }

    if (data.expectedVersion !== undefined && data.expectedVersion !== null) {
      if (parseInt(data.expectedVersion, 10) !== draft.version) {
        const context = await buildValidationContext(storeObjectId, draft, session);
        throw new AppError('Draft has been modified by another request', 409, {
          code: 'STALE_DRAFT',
          draft: serializeDraftForRole(draft, userRole, context),
        });
      }
    }

    const lineIndex = draft.lines.findIndex((l) => l.lineId.toString() === String(lineId));
    if (lineIndex === -1) {
      throw new AppError('Draft line not found', 404);
    }

    const line = draft.lines[lineIndex];

    // Resolving unclear line with itemId
    if (data.itemId) {
      const item = await Item.findOne(
        scopeToStore({ _id: data.itemId }, storeObjectId)
      ).session(session || null);

      if (!item) {
        throw new AppError('Item not found', 400);
      }
      if (item.status !== 'active') {
        throw new AppError('Cannot select an inactive item', 400);
      }
      if (item.sellingPricePaise === null || item.sellingPricePaise === undefined) {
        throw new AppError('Cannot select an item without a selling price', 400);
      }

      const gstSnapshot = extractItemGstSnapshot(item);
      line.itemId = item._id;
      line.productCode = item.productCode;
      line.itemName = item.name;
      line.specText = buildSpecText(item);
      line.unitLabel = item.sellingUnit || 'PCS';
      line.unitsPerPack = item.unitsPerPack || 1;
      line.rateSnapshotPaise = item.sellingPricePaise;
      line.hsnCode = gstSnapshot.hsnCode;
      line.uqc = gstSnapshot.uqc;
      line.supplyType = gstSnapshot.supplyType;
      line.taxRatePercent = gstSnapshot.taxRatePercent;
      line.status = 'matched';
      line.unclearReason = null;
      line.suggestions = [];

      if (data.quantity !== undefined) {
        line.quantity = Number(data.quantity);
      } else if (!line.quantity || line.quantity <= 0) {
        throw new AppError('Valid quantity is required to resolve this line', 400);
      }

      if (data.unitType !== undefined) {
        line.unitType = data.unitType === 'PACK' ? 'PACK' : 'UNIT';
      }

      if (line.unitType === 'PACK' && (!item.unitsPerPack || item.unitsPerPack <= 1)) {
        throw new AppError('Item has no pack conversion', 400);
      }

      const unitsPerPack = line.unitType === 'PACK' ? Number(item.unitsPerPack || 1) : 1;
      line.quantityBase = line.unitType === 'PACK'
        ? Math.round(line.quantity * unitsPerPack * 1000) / 1000
        : line.quantity;
      line.amountPaise = computeLineAmount(line.quantityBase, line.rateSnapshotPaise);

      // Check if identical item + unitType already exists in another line -> merge into it
      const duplicateIndex = draft.lines.findIndex(
        (l, idx) =>
          idx !== lineIndex &&
          l.status === 'matched' &&
          l.itemId &&
          l.itemId.toString() === item._id.toString() &&
          l.unitType === line.unitType
      );

      if (duplicateIndex !== -1) {
        const target = draft.lines[duplicateIndex];
        target.quantity = Math.round((target.quantity + line.quantity) * 1000) / 1000;
        target.quantityBase =
          target.unitType === 'PACK'
            ? Math.round(target.quantity * unitsPerPack * 1000) / 1000
            : target.quantity;
        target.amountPaise = computeLineAmount(target.quantityBase, target.rateSnapshotPaise);
        draft.lines.splice(lineIndex, 1);
      }
    } else {
      // Modifying quantity or unit of an existing line
      if (data.quantity !== undefined) {
        line.quantity = Number(data.quantity);
      }

      if (data.unitType !== undefined) {
        if (data.unitType === 'PACK') {
          if (!line.unitsPerPack || line.unitsPerPack <= 1) {
            throw new AppError('Item has no pack conversion', 400);
          }
          line.unitType = 'PACK';
        } else {
          line.unitType = 'UNIT';
        }
      }

      const unitsPerPack = line.unitType === 'PACK' ? Number(line.unitsPerPack || 1) : 1;
      line.quantityBase = line.unitType === 'PACK'
        ? Math.round(line.quantity * unitsPerPack * 1000) / 1000
        : line.quantity;
      line.amountPaise = computeLineAmount(line.quantityBase, line.rateSnapshotPaise);

      // Merge check if changed unitType matches another line
      if (line.status === 'matched' && line.itemId) {
        const duplicateIndex = draft.lines.findIndex(
          (l, idx) =>
            idx !== lineIndex &&
            l.status === 'matched' &&
            l.itemId &&
            l.itemId.toString() === line.itemId.toString() &&
            l.unitType === line.unitType
        );

        if (duplicateIndex !== -1) {
          const target = draft.lines[duplicateIndex];
          target.quantity = Math.round((target.quantity + line.quantity) * 1000) / 1000;
          target.quantityBase =
            target.unitType === 'PACK'
              ? Math.round(target.quantity * unitsPerPack * 1000) / 1000
              : target.quantity;
          target.amountPaise = computeLineAmount(target.quantityBase, target.rateSnapshotPaise);
          draft.lines.splice(lineIndex, 1);
        }
      }
    }

    await invalidateApprovals(draft, actor, session);
    draft.pricedAt = new Date();

    const totals = computeTotals(draft.lines, billingConfig);
    draft.totalPaise = totals.totalPaise;

    draft.updatedBy = {
      id: actor._id.toString(),
      name: actor.name || 'Unknown',
      role: userRole,
    };

    await draft.save({ session: session || undefined });

    const context = await buildValidationContext(storeObjectId, draft, session);
    return serializeDraftForRole(draft, userRole, context);
  },

  /**
   * Deletes a single line from the draft.
   */
  async deleteLine({ storeId, actor, userRole, draftId, lineId, expectedVersion, session = null }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const draft = await BillDraft.findOne(
      scopeToStore({ _id: draftId }, storeObjectId)
    ).session(session || null);

    assertDraftAccess(draft, actor, userRole, storeObjectId);

    if (draft.status !== 'open') {
      throw new AppError('Cannot edit a discarded draft', 400);
    }

    if (expectedVersion !== undefined && expectedVersion !== null) {
      if (parseInt(expectedVersion, 10) !== draft.version) {
        const context = await buildValidationContext(storeObjectId, draft, session);
        throw new AppError('Draft has been modified by another request', 409, {
          code: 'STALE_DRAFT',
          draft: serializeDraftForRole(draft, userRole, context),
        });
      }
    }

    const lineIndex = draft.lines.findIndex((l) => l.lineId.toString() === String(lineId));
    if (lineIndex === -1) {
      throw new AppError('Draft line not found', 404);
    }

    draft.lines.splice(lineIndex, 1);

    await invalidateApprovals(draft, actor, session);
    const totals = computeTotals(draft.lines, billingConfig);
    draft.totalPaise = totals.totalPaise;

    draft.updatedBy = {
      id: actor._id.toString(),
      name: actor.name || 'Unknown',
      role: userRole,
    };

    await draft.save({ session: session || undefined });

    const context = await buildValidationContext(storeObjectId, draft, session);
    return serializeDraftForRole(draft, userRole, context);
  },

  /**
   * Discards an open draft.
   */
  async discardDraft({ storeId, actor, userRole, draftId, expectedVersion, session = null }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const draft = await BillDraft.findOne(
      scopeToStore({ _id: draftId }, storeObjectId)
    ).session(session || null);

    assertDraftAccess(draft, actor, userRole, storeObjectId);

    if (draft.status !== 'open') {
      throw new AppError('Only open drafts can be discarded', 400);
    }

    if (expectedVersion !== undefined && expectedVersion !== null) {
      if (parseInt(expectedVersion, 10) !== draft.version) {
        const context = await buildValidationContext(storeObjectId, draft, session);
        throw new AppError('Draft has been modified by another request', 409, {
          code: 'STALE_DRAFT',
          draft: serializeDraftForRole(draft, userRole, context),
        });
      }
    }

    draft.status = 'discarded';
    draft.version = (draft.version || 1) + 1;
    draft.updatedBy = {
      id: actor._id.toString(),
      name: actor.name || 'Unknown',
      role: userRole,
    };

    await draft.save({ session: session || undefined });

    await auditService.log({
      actor,
      storeId: storeObjectId,
      action: 'DRAFT_DISCARD',
      entity: 'BillDraft',
      entityId: draft._id,
      after: { status: 'discarded', draftNumber: draft.draftNumber },
    });

    const context = await buildValidationContext(storeObjectId, draft, session);
    return serializeDraftForRole(draft, userRole, context);
  },

  /**
   * Re-reads current item selling prices and refreshes rate snapshots and amounts.
   */
  async refreshPrices({ storeId, actor, userRole, draftId, expectedVersion, session = null }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const draft = await BillDraft.findOne(
      scopeToStore({ _id: draftId }, storeObjectId)
    ).session(session || null);

    assertDraftAccess(draft, actor, userRole, storeObjectId);

    if (draft.status !== 'open') {
      throw new AppError('Cannot edit a discarded draft', 400);
    }

    if (expectedVersion !== undefined && expectedVersion !== null) {
      if (parseInt(expectedVersion, 10) !== draft.version) {
        const context = await buildValidationContext(storeObjectId, draft, session);
        throw new AppError('Draft has been modified by another request', 409, {
          code: 'STALE_DRAFT',
          draft: serializeDraftForRole(draft, userRole, context),
        });
      }
    }

    const matchedItemIds = draft.lines
      .filter((l) => l.status === 'matched' && l.itemId)
      .map((l) => l.itemId);

    let changedLines = 0;
    const oldTotal = toRupees(draft.totalPaise);

    if (matchedItemIds.length > 0) {
      const currentItems = await Item.find(
        scopeToStore({ _id: { $in: matchedItemIds } }, storeObjectId)
      )
        .session(session || null)
        .lean();

      const itemMap = new Map(currentItems.map((i) => [i._id.toString(), i]));

      for (const line of draft.lines) {
        if (line.status !== 'matched' || !line.itemId) continue;
        const currentItem = itemMap.get(line.itemId.toString());
        if (currentItem && currentItem.sellingPricePaise !== null && currentItem.sellingPricePaise !== undefined) {
          if (currentItem.sellingPricePaise !== line.rateSnapshotPaise) {
            changedLines += 1;
            line.rateSnapshotPaise = currentItem.sellingPricePaise;
            line.amountPaise = computeLineAmount(line.quantityBase, currentItem.sellingPricePaise);
          }
          const gstSnapshot = extractItemGstSnapshot(currentItem);
          line.hsnCode = gstSnapshot.hsnCode;
          line.uqc = gstSnapshot.uqc;
          line.supplyType = gstSnapshot.supplyType;
          line.taxRatePercent = gstSnapshot.taxRatePercent;
        }
      }
    }

    draft.pricedAt = new Date();
    await invalidateApprovals(draft, actor, session);

    const totals = computeTotals(draft.lines, billingConfig);
    draft.totalPaise = totals.totalPaise;
    const newTotal = toRupees(totals.totalPaise);

    draft.updatedBy = {
      id: actor._id.toString(),
      name: actor.name || 'Unknown',
      role: userRole,
    };

    await draft.save({ session: session || undefined });

    const context = await buildValidationContext(storeObjectId, draft, session);

    return {
      changedLines,
      oldTotal,
      newTotal,
      draft: serializeDraftForRole(draft, userRole, context),
    };
  },

  /**
   * Retrieves a single bill draft by ID with complete real-time validation.
   */
  async getDraftById({ storeId, actor, userRole, draftId, session = null }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const draft = await BillDraft.findOne(
      scopeToStore({ _id: draftId }, storeObjectId)
    ).session(session || null);

    assertDraftAccess(draft, actor, userRole, storeObjectId);

    const context = await buildValidationContext(storeObjectId, draft, session);
    return serializeDraftForRole(draft, userRole, context);
  },

  /**
   * Lists bill drafts with search, filtering, and role-based visibility.
   */
  async listDrafts({ storeId, actor, userRole, query = {}, session = null }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const filter = { storeId: storeObjectId };

    // Status filter: defaults to 'open'
    if (query.status && query.status !== 'all') {
      filter.status = query.status;
    } else if (!query.status) {
      filter.status = 'open';
    }

    // Bill type filter
    if (query.billType && query.billType !== 'all') {
      filter.billType = query.billType;
    }

    // Ownership: salesman sees ONLY own drafts; admin can filter by ownerId
    if (userRole === 'salesman') {
      filter.ownerId = actor._id;
    } else if (query.ownerId) {
      filter.ownerId = new mongoose.Types.ObjectId(String(query.ownerId));
    }

    // Search filter: draftNumber, walkIn name, customer name or mobile
    if (query.search && String(query.search).trim()) {
      const searchStr = String(query.search).trim();
      const searchRegex = new RegExp(escapeRegex(searchStr), 'i');

      // Find matching customers for search
      const matchingCustomers = await Customer.find(
        scopeToStore(
          {
            $or: [{ name: searchRegex }, { mobile: searchRegex }],
          },
          storeObjectId
        )
      )
        .select('_id')
        .session(session || null)
        .lean();

      const customerIds = matchingCustomers.map((c) => c._id);

      filter.$or = [
        { draftNumber: searchRegex },
        { 'walkIn.name': searchRegex },
        { 'walkIn.mobile': searchRegex },
        ...(customerIds.length > 0 ? [{ customerId: { $in: customerIds } }] : []),
      ];
    }

    // Exclude completely blank drafts (0 lines, no customerId, no walkIn name/mobile, no approvals)
    if (!query.includeEmpty) {
      filter.$nor = [
        {
          $and: [
            { $or: [{ lines: { $size: 0 } }, { lines: { $exists: false } }] },
            { customerId: null },
            { $or: [{ 'walkIn.name': null }, { 'walkIn.name': '' }, { 'walkIn.name': { $exists: false } }] },
            { $or: [{ 'walkIn.mobile': null }, { 'walkIn.mobile': '' }, { 'walkIn.mobile': { $exists: false } }] },
            { $or: [{ discountStatus: 'none' }, { discountStatus: null }, { discountStatus: { $exists: false } }] },
            { $or: [{ creditOverrideStatus: 'none' }, { creditOverrideStatus: null }, { creditOverrideStatus: { $exists: false } }] },
          ],
        },
      ];
    }

    const { docs: drafts, pagination } = await paginateQuery(BillDraft, filter, {
      query,
      sort: { updatedAt: -1, _id: -1 },
      populate: [
        { path: 'customerId', select: 'name customerCode mobile' },
        { path: 'ownerId', select: 'name' },
      ],
      lean: true,
      session,
    });

    const rows = drafts.map((d) => {
      let customerObj = null;
      if (d.customerId) {
        customerObj = {
          id: d.customerId._id ? d.customerId._id.toString() : d.customerId.toString(),
          name: d.customerId.name || 'Unknown',
          mobile: d.customerId.mobile || '',
        };
      } else if (d.walkIn && (d.walkIn.name || d.walkIn.mobile)) {
        customerObj = {
          id: null,
          name: d.walkIn.name ? `${d.walkIn.name} (Walk-in)` : 'Walk-in',
          mobile: d.walkIn.mobile || '',
        };
      }

      const lines = d.lines || [];
      const lineCount = lines.length;
      let totalPaise = typeof d.totalPaise === 'number' ? d.totalPaise : 0;
      if (totalPaise === 0 && lineCount > 0) {
        const calculated = computeTotals(lines, billingConfig);
        totalPaise = calculated.totalPaise;
      }
      const totalRupees = toRupees(totalPaise);

      return {
        id: d._id.toString(),
        draftNumber: d.draftNumber,
        billType: d.billType,
        customer: customerObj,
        lineCount,
        itemsCount: lineCount,
        status: d.status,
        discountStatus: d.discountStatus || 'none',
        version: d.version || 1,
        total: totalRupees,
        totals: {
          total: totalRupees,
        },
        summary: {
          lineCount,
          itemsCount: lineCount,
        },
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
        ...(userRole === 'admin'
          ? {
              ownerName: d.ownerId?.name || (d.createdBy?.name || 'Unknown'),
              createdByName: d.ownerId?.name || (d.createdBy?.name || 'Unknown'),
            }
          : {}),
      };
    });

    return {
      success: true,
      data: rows,
      pagination,
    };
  },

  /**
   * Searches active and priced items for the "Find item" box.
   * Scoped to store. Exact productCode match listed first.
   */
  async searchItems({ storeId, actor, userRole, q, limit = 20 }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const trimmed = String(q || '').trim();
    if (!trimmed) {
      return { success: true, data: [] };
    }

    const maxLimit = Math.min(20, Math.max(1, parseInt(limit, 10) || 20));

    // Word tokens for name match
    const words = trimmed.split(/\s+/).filter(Boolean);
    const wordRegexes = words.map((w) => new RegExp(escapeRegex(w), 'i'));

    const searchFilter = scopeToStore(
      {
        status: 'active',
        sellingPricePaise: { $ne: null },
        $or: [
          { productCode: new RegExp(escapeRegex(trimmed), 'i') },
          { barcode: new RegExp(escapeRegex(trimmed), 'i') },
          { name: { $all: wordRegexes } },
        ],
      },
      storeObjectId
    );

    const items = await Item.find(searchFilter)
      .populate('brandId', 'name')
      .populate('categoryId', 'name')
      .lean();

    // Sort exact productCode or barcode match first
    const cleanLower = trimmed.toLowerCase();
    items.sort((a, b) => {
      const aExact =
        a.productCode.toLowerCase() === cleanLower ||
        String(a.barcode || '').toLowerCase() === cleanLower
          ? 1
          : 0;
      const bExact =
        b.productCode.toLowerCase() === cleanLower ||
        String(b.barcode || '').toLowerCase() === cleanLower
          ? 1
          : 0;
      if (aExact !== bExact) return bExact - aExact;
      const aStarts = a.productCode.toLowerCase().startsWith(cleanLower) ? 1 : 0;
      const bStarts = b.productCode.toLowerCase().startsWith(cleanLower) ? 1 : 0;
      if (aStarts !== bStarts) return bStarts - aStarts;
      return a.name.localeCompare(b.name);
    });

    const sliced = items.slice(0, maxLimit);
    const itemIds = sliced.map((i) => i._id.toString());

    // Single grouped query for stock balances
    let stockMap = {};
    try {
      stockMap = await stockService.getStockBalances(storeObjectId, itemIds);
    } catch {
      stockMap = {};
    }

    const results = sliced.map((item) => {
      const idStr = item._id.toString();
      const rawAvailable = stockMap[idStr];
      const availableQty =
        rawAvailable !== undefined && rawAvailable !== null && !isNaN(Number(rawAvailable))
          ? Math.round(Number(rawAvailable) * 1000) / 1000
          : null;

      const baseResult = {
        id: idStr,
        _id: idStr,
        itemId: idStr,
        productCode: item.productCode,
        name: item.name,
        brand: item.brandId?.name || '',
        category: item.categoryId?.name || '',
        specText: buildSpecText(item),
        unitLabel: item.sellingUnit || 'PCS',
        unitsPerPack: item.unitsPerPack || 1,
        availableQty,
        stock: {
          availableBase: availableQty,
          enough: availableQty !== null ? availableQty > 0 : false,
        },
      };

      // Admin additionally gets selling rate per unit; Salesman gets NO price field
      if (userRole === 'admin') {
        baseResult.rate = toRupees(item.sellingPricePaise);
      }

      return baseResult;
    });

    return {
      success: true,
      data: results,
    };
  },

  /**
   * Retrieves customer credit status and balance overview.
   */
  async getCustomerCredit({ storeId, actor, userRole, customerId }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const credit = await getCustomerCredit(storeObjectId, customerId);

    if (!credit) {
      throw new AppError('Customer not found in this store', 404);
    }

    return {
      success: true,
      data: credit,
    };
  },
};

export { assertDraftAccess };
export default billingService;
