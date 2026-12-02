import mongoose from 'mongoose';
import StockMovement from '../models/StockMovement.js';
import Item from '../models/Item.js';
import Purchase from '../models/Purchase.js';
import User from '../models/User.js';
import { scopeToStore } from '../middleware/auth.js';
import { AppError } from '../utils/AppError.js';
import auditService from './auditService.js';

/**
 * Stock Service - Business Logic for Stock Balances and Append-Only Movements.
 * Every function accepts storeId and actor explicitly, with an optional Mongoose session.
 * Every DB query is scoped to storeId.
 */
export const stockService = {
  /**
   * Calculates current stock balance for a single item via aggregation: SUM(quantityBase).
   * @param {string|ObjectId} storeId
   * @param {string|ObjectId} itemId
   * @param {ClientSession} [session]
   * @returns {Promise<number>} Current quantity in base units
   */
  async getStockBalance(storeId, itemId, session = null) {
    const itemObjectId = new mongoose.Types.ObjectId(String(itemId));
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));

    const pipeline = [
      {
        $match: {
          storeId: storeObjectId,
          itemId: itemObjectId,
        },
      },
      {
        $group: {
          _id: '$itemId',
          balance: { $sum: '$quantityBase' },
        },
      },
    ];

    const result = await StockMovement.aggregate(pipeline).session(session || null);
    return result.length > 0 ? Math.round(Number(result[0].balance) * 1000) / 1000 : 0;
  },

  /**
   * Batch calculates stock balances for multiple items.
   * @param {string|ObjectId} storeId
   * @param {Array<string|ObjectId>} itemIds
   * @param {ClientSession} [session]
   * @returns {Promise<Record<string, number>>} Map of itemId -> balance
   */
  async getStockBalances(storeId, itemIds, session = null) {
    if (!itemIds || itemIds.length === 0) return {};

    const objectIds = itemIds.map((id) => new mongoose.Types.ObjectId(String(id)));
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));

    const pipeline = [
      {
        $match: {
          storeId: storeObjectId,
          itemId: { $in: objectIds },
        },
      },
      {
        $group: {
          _id: '$itemId',
          balance: { $sum: '$quantityBase' },
        },
      },
    ];

    const results = await StockMovement.aggregate(pipeline).session(session || null);
    const balanceMap = {};

    // Initialize all requested items to 0
    for (const id of itemIds) {
      balanceMap[String(id)] = 0;
    }

    for (const row of results) {
      balanceMap[String(row._id)] = Math.round(Number(row.balance) * 1000) / 1000;
    }

    return balanceMap;
  },

  /**
   * Posts opening stock.
   * RULE: Only ONE opening stock entry per item per store. Corrections must use adjustments.
   */
  async postOpeningStock({ storeId, actor, itemId, quantity, effectiveDate, reference, session = null }) {
    // 1. Verify item exists and belongs to the store
    const item = await Item.findOne(scopeToStore({ _id: itemId }, storeId)).session(session || null);
    if (!item) {
      throw new AppError('Item not found in this store', 404);
    }

    // 2. Quantity validation
    const qty = Number(quantity);
    if (isNaN(qty) || qty < 0) {
      throw new AppError('Opening stock quantity cannot be negative', 400);
    }

    // 3. Ensure no prior OPENING stock movement exists for this item in this store
    const existingOpening = await StockMovement.findOne(
      scopeToStore({ itemId, type: 'OPENING' }, storeId)
    ).session(session || null);

    if (existingOpening) {
      throw new AppError(
        'Opening stock already recorded for this item. Use stock adjustment for subsequent corrections.',
        400
      );
    }

    // 4. Create append-only StockMovement
    const movement = new StockMovement({
      storeId,
      itemId,
      type: 'OPENING',
      sourceType: 'Opening',
      sourceId: item._id,
      quantityBase: qty,
      effectiveDate: effectiveDate || new Date(),
      reference: reference || 'Initial Opening Stock',
      reason: 'Opening stock entry',
      createdBy: actor,
    });

    await movement.save({ session: session || undefined });

    // 5. Audit entry
    await auditService.log({
      actor,
      storeId,
      action: 'STOCK_OPENING',
      entity: 'Item',
      entityId: itemId,
      after: { quantityBase: qty, movementId: movement._id },
      reason: reference || 'Opening stock established',
    });

    const newBalance = await this.getStockBalance(storeId, itemId, session);

    return {
      movement,
      currentBalance: newBalance,
    };
  },

  /**
   * Posts an adjustment (+/-).
   * RULE: Reason is mandatory.
   * RULE: Must not make balance negative unless config flag allows it (default: block).
   */
  async postAdjustment({
    storeId,
    actor,
    itemId,
    quantity,
    reason,
    notes = '',
    reference,
    effectiveDate,
    allowNegative = false,
    session = null,
  }) {
    if (!reason || !String(reason).trim()) {
      throw new AppError('Reason is mandatory for stock adjustment', 400);
    }

    const rawQty = Number(quantity);
    if (!Number.isFinite(rawQty) || rawQty === 0) {
      throw new AppError('Adjustment quantity must be a non-zero number', 400);
    }
    const qty = Math.round(rawQty * 1000) / 1000;
    if (qty === 0) {
      throw new AppError('Adjustment quantity must be a non-zero number', 400);
    }

    // Verify item belongs to store
    const item = await Item.findOne(scopeToStore({ _id: itemId }, storeId)).session(session || null);
    if (!item) {
      throw new AppError('Item not found in this store', 404);
    }

    // Check balance if reducing stock
    const currentBalance = await this.getStockBalance(storeId, itemId, session);
    const projectedBalance = Math.round((currentBalance + qty) * 1000) / 1000;

    if (projectedBalance < 0 && !allowNegative) {
      throw new AppError(
        `Adjustment would result in negative stock balance (${projectedBalance}). Current balance: ${currentBalance}.`,
        400
      );
    }

    const cleanReason = String(reason).trim();
    const cleanNotes = notes ? String(notes).trim() : '';
    const createdByValue =
      actor && typeof actor === 'object' && (actor._id || actor.id)
        ? {
            id: actor._id || actor.id,
            name: actor.name || 'Admin',
            role: actor.role || 'admin',
          }
        : actor || 'admin';

    // Create append-only StockMovement
    const movement = new StockMovement({
      storeId,
      itemId,
      type: 'ADJUSTMENT',
      sourceType: 'Adjustment',
      sourceId: item._id,
      quantityBase: qty,
      effectiveDate: effectiveDate || new Date(),
      reference: reference || 'Stock Adjustment',
      reason: cleanReason,
      notes: cleanNotes,
      createdBy: createdByValue,
    });

    await movement.save({ session: session || undefined });

    // Audit log
    await auditService.log({
      actor,
      storeId,
      action: 'STOCK_ADJUSTMENT',
      entity: 'Item',
      entityId: itemId,
      before: { balance: currentBalance },
      after: {
        adjustment: qty,
        balance: projectedBalance,
        movementId: movement._id,
        notes: cleanNotes,
      },
      reason: cleanReason,
    });

    return {
      movement,
      currentBalance: projectedBalance,
    };
  },

  /**
   * Retrieves chronological stock movements for an item in a store.
   * Includes sourceType, sourceId, resolved createdBy user name, and for purchase movements: purchaseNumber & supplier name.
   */
  async getStockMovements({ storeId, itemId, session = null }) {
    const rawMovements = await StockMovement.find(scopeToStore({ itemId }, storeId))
      .sort({ createdAt: -1, effectiveDate: -1 })
      .session(session || null)
      .lean();

    const purchaseIds = rawMovements
      .filter((m) => (m.sourceType === 'Purchase' || m.sourceType === 'PurchaseCancel') && m.sourceId)
      .map((m) => m.sourceId);

    const purchaseMap = new Map();
    if (purchaseIds.length > 0) {
      const purchases = await Purchase.find({ _id: { $in: purchaseIds } })
        .populate('supplierId', 'name')
        .lean()
        .session(session || null);

      for (const p of purchases) {
        purchaseMap.set(String(p._id), p);
      }
    }

    // Batch-resolve user names when createdBy is stored as an ObjectId / string ID
    const userIdsToResolve = [];
    for (const m of rawMovements) {
      const cb = m.createdBy;
      if (cb && typeof cb === 'object' && cb.name) continue;
      if (cb && mongoose.Types.ObjectId.isValid(String(cb))) {
        userIdsToResolve.push(new mongoose.Types.ObjectId(String(cb)));
      }
    }

    const userMap = new Map();
    if (userIdsToResolve.length > 0) {
      const users = await User.find({ _id: { $in: userIdsToResolve } })
        .select('name role')
        .lean()
        .session(session || null);
      for (const u of users) {
        userMap.set(String(u._id), u);
      }
    }

    return rawMovements.map((m) => {
      const doc = {
        ...m,
        id: String(m._id),
        date: m.effectiveDate || m.createdAt,
        notes: m.notes || '',
      };

      if (m.sourceType === 'Purchase' || m.sourceType === 'PurchaseCancel') {
        const p = m.sourceId ? purchaseMap.get(String(m.sourceId)) : null;
        doc.purchaseNumber = p ? p.purchaseNumber : null;
        doc.supplierName = p?.supplierId?.name || null;
        doc.supplier = p?.supplierId
          ? { id: String(p.supplierId._id || p.supplierId.id), name: p.supplierId.name }
          : null;
      }

      const cb = m.createdBy;
      if (cb && typeof cb === 'object' && cb.name) {
        doc.createdByName = cb.name;
      } else if (cb && userMap.has(String(cb))) {
        const resolved = userMap.get(String(cb));
        doc.createdByName = resolved.name;
        doc.createdBy = {
          id: String(resolved._id),
          name: resolved.name,
          role: resolved.role,
        };
      } else {
        doc.createdByName = cb ? String(cb) : 'System';
      }

      return doc;
    });
  },
};

export default stockService;

