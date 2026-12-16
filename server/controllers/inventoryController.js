import inventoryService from '../services/inventoryService.js';
import { sendExcelBuffer } from '../utils/fileResponse.js';

/**
 * Inventory Controller - Thin Controller Layer.
 * Reads req, delegates to inventoryService, and formats HTTP response.
 */
export const inventoryController = {
  /**
   * GET /api/inventory
   */
  async listInventory(req, res, next) {
    try {
      const result = await inventoryService.listInventory({
        storeId: req.storeId,
        store: req.store,
        filters: req.query,
        pagination: req.query,
      });

      return res.status(200).json({
        success: true,
        data: result.items,
        lowStockAlert: result.lowStockAlert,
        summary: result.summary,
        pagination: result.pagination,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * GET /api/inventory/export (Admin only)
   */
  async exportInventory(req, res, next) {
    try {
      const result = await inventoryService.exportInventoryExcel({
        storeId: req.storeId,
        store: req.store,
        filters: req.query,
      });
      return sendExcelBuffer(res, result);
    } catch (error) {
      next(error);
    }
  },

  /**
   * POST /api/inventory/:itemId/adjust
   */
  async adjustStock(req, res, next) {
    try {
      const result = await inventoryService.adjustStock({
        storeId: req.storeId,
        actor: req.user || req.user?._id || req.user?.id || 'admin',
        itemId: req.params.itemId,
        quantity: req.body.quantity,
        reason: req.body.reason,
        notes: req.body.notes,
        reference: req.body.reference,
      });

      return res.status(201).json({
        success: true,
        message: 'Stock adjustment recorded successfully.',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * GET /api/inventory/:itemId/history
   */
  async getItemHistory(req, res, next) {
    try {
      const result = await inventoryService.getItemHistory({
        storeId: req.storeId,
        itemId: req.params.itemId,
      });

      return res.status(200).json({
        success: true,
        item: result.item,
        data: result.movements,
      });
    } catch (error) {
      next(error);
    }
  },
};

export default inventoryController;

