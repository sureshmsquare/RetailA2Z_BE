import mongoose from 'mongoose';
import Item from '../models/Item.js';
import Store from '../models/Store.js';
import { scopeToStore } from '../middleware/auth.js';
import { AppError } from '../utils/AppError.js';
import { paginateQuery } from '../utils/pagination.js';
import stockService from './stockService.js';
import { getStoreToday } from '../utils/storeDate.js';
import { exportToExcelBuffer } from '../utils/excelExport.js';

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildInventoryListQuery(storeObjectId, filters = {}) {
  const query = {};
  if (filters.search && String(filters.search).trim()) {
    const term = String(filters.search).trim();
    const regex = new RegExp(escapeRegex(term), 'i');
    query.$or = [{ name: regex }, { productCode: regex }];
  }

  if (filters.categoryId && String(filters.categoryId).trim() && filters.categoryId !== 'all') {
    const rawCategoryId = String(filters.categoryId).trim();
    if (!mongoose.Types.ObjectId.isValid(rawCategoryId)) {
      throw new AppError('Invalid category', 400);
    }
    query.categoryId = new mongoose.Types.ObjectId(rawCategoryId);
  }

  if (filters.status && ['draft', 'active', 'inactive'].includes(filters.status)) {
    query.status = filters.status;
  }

  return scopeToStore(query, storeObjectId);
}

/**
 * Inventory Service - Business Logic for Store Inventory Dashboard, Stock Balances,
 * Quick Stock Adjustments, and Stock Movement History.
 * Reuses stockService for balance aggregation and StockMovement as the append-only ledger.
 */
export const inventoryService = {
  /**
   * Lists paginated inventory items with aggregated stock balances,
   * store lowStockAlert threshold, and store-wide summary KPI counts.
   */
  async listInventory({ storeId, store = null, filters = {}, pagination = {} }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));

    let lowStockAlert = store?.lowStockAlert;
    if (lowStockAlert === undefined || lowStockAlert === null) {
      const storeDoc = await Store.findById(storeObjectId).select('lowStockAlert').lean();
      lowStockAlert = storeDoc?.lowStockAlert ?? 5;
    }
    const alertThreshold = Number.isFinite(Number(lowStockAlert)) ? Number(lowStockAlert) : 5;

    // 1. Fetch all store item IDs and compute store-wide summary counts via stockService
    const allStoreItems = await Item.find(scopeToStore({}, storeObjectId))
      .select('_id')
      .lean();
    const allItemIds = allStoreItems.map((i) => i._id);
    const allStockMap = await stockService.getStockBalances(storeObjectId, allItemIds);

    let totalItems = allStoreItems.length;
    let lowStockItems = 0;
    let outOfStockItems = 0;

    for (const item of allStoreItems) {
      const qty = Number(allStockMap[String(item._id)] ?? 0);
      if (qty <= 0) {
        outOfStockItems += 1;
      } else if (qty <= alertThreshold) {
        lowStockItems += 1;
      }
    }

    // 2. Build filtered query for paginated table
    const scopedQuery = buildInventoryListQuery(storeObjectId, filters);

    const { docs: items, pagination: paginationMeta } = await paginateQuery(Item, scopedQuery, {
      query: pagination,
      sort: { name: 1, createdAt: -1 },
      populate: { path: 'categoryId', select: 'name' },
      lean: true,
    });

    const formattedItems = items.map((item) => {
      const idStr = String(item._id);
      const currentStock = Number(allStockMap[idStr] ?? 0);
      const categoryName =
        item.categoryId && typeof item.categoryId === 'object' ? item.categoryId.name : null;
      const categoryId =
        item.categoryId && typeof item.categoryId === 'object'
          ? String(item.categoryId._id)
          : item.categoryId
          ? String(item.categoryId)
          : null;

      return {
        itemId: idStr,
        id: idStr,
        _id: idStr,
        name: item.name,
        code: item.productCode,
        productCode: item.productCode,
        category: categoryName,
        categoryId,
        sellingUnit: item.sellingUnit || 'PCS',
        status: item.status || 'draft',
        currentStock,
        reorderPoint: item.reorderPoint ?? 0,
        lowStockAlert: alertThreshold,
      };
    });

    return {
      items: formattedItems,
      lowStockAlert: alertThreshold,
      summary: {
        totalItems,
        lowStockItems,
        outOfStockItems,
      },
      ...paginationMeta,
      pagination: paginationMeta,
    };
  },

  /**
   * Exports filtered inventory balances as an Excel (.xlsx) workbook for Admin users.
   * Columns: Item Name & Code, Category, Current Stock.
   */
  async exportInventoryExcel({ storeId, store = null, filters = {} }) {
    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    let timezone = store?.timezone;
    if (!timezone) {
      const storeDoc = await Store.findById(storeObjectId).select('timezone').lean();
      timezone = storeDoc?.timezone || 'Asia/Kolkata';
    }

    const scopedQuery = buildInventoryListQuery(storeObjectId, filters);
    const items = await Item.find(scopedQuery)
      .sort({ name: 1, createdAt: -1 })
      .populate({ path: 'categoryId', select: 'name' })
      .select('name productCode categoryId sellingUnit')
      .lean();

    const itemIds = items.map((i) => i._id);
    const stockMap = await stockService.getStockBalances(storeObjectId, itemIds);

    const rows = items.map((item) => {
      const qty = Number(stockMap[String(item._id)] ?? 0);
      const unit = item.sellingUnit || 'PCS';
      return {
        itemNameAndCode: item.productCode ? `${item.name} (${item.productCode})` : item.name,
        category: item.categoryId?.name || '—',
        currentStock: `${qty} ${unit}`,
      };
    });

    const todayIso = getStoreToday(timezone).isoDateString;

    return exportToExcelBuffer({
      sheetName: 'Inventory',
      columns: [
        { header: 'Item Name & Code', key: 'itemNameAndCode', width: 42 },
        { header: 'Category', key: 'category', width: 24 },
        { header: 'Current Stock', key: 'currentStock', width: 18 },
      ],
      rows,
      filename: `retaila2z-inventory-${todayIso}.xlsx`,
      rightAlignKeys: ['currentStock'],
    });
  },

  /**
   * Records a stock adjustment inside a MongoDB transaction using stockService & StockMovement.
   * Reason is mandatory (BRD INV-01).
   */
  async adjustStock({ storeId, actor, itemId, quantity, reason, notes = '', reference = '' }) {
    if (!mongoose.Types.ObjectId.isValid(String(itemId))) {
      throw new AppError('Invalid item ID format', 400);
    }

    if (!reason || !String(reason).trim()) {
      throw new AppError('Reason is mandatory for stock adjustment', 400);
    }

    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty === 0) {
      throw new AppError('Adjustment quantity must be a non-zero number', 400);
    }

    const session = await mongoose.startSession();
    let result = null;

    try {
      await session.withTransaction(async () => {
        result = await stockService.postAdjustment({
          storeId,
          actor,
          itemId,
          quantity: qty,
          reason: String(reason).trim(),
          notes: notes ? String(notes).trim() : '',
          reference: reference ? String(reference).trim() : 'Stock Adjustment',
          allowNegative: false,
          session,
        });
      });
    } finally {
      await session.endSession();
    }

    return {
      movement: result.movement,
      currentBalance: result.currentBalance,
      currentStock: result.currentBalance,
    };
  },

  /**
   * Fetches StockMovement history for a store item, sorted by date descending.
   */
  async getItemHistory({ storeId, itemId }) {
    if (!mongoose.Types.ObjectId.isValid(String(itemId))) {
      throw new AppError('Invalid item ID format', 400);
    }

    const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
    const item = await Item.findOne(scopeToStore({ _id: itemId }, storeObjectId))
      .populate('categoryId', 'name')
      .lean();

    if (!item) {
      throw new AppError('Item not found in this store', 404);
    }

    const [movements, currentStock] = await Promise.all([
      stockService.getStockMovements({ storeId: storeObjectId, itemId }),
      stockService.getStockBalance(storeObjectId, itemId),
    ]);

    return {
      item: {
        itemId: String(item._id),
        name: item.name,
        code: item.productCode,
        category:
          item.categoryId && typeof item.categoryId === 'object' ? item.categoryId.name : null,
        sellingUnit: item.sellingUnit || 'PCS',
        reorderPoint: item.reorderPoint ?? 0,
        currentStock,
      },
      movements,
    };
  },
};

export default inventoryService;

