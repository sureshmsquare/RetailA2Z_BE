import reportsService from '../services/reportsService.js';
import { sendCsvResponse } from '../utils/fileResponse.js';

/**
 * Reports Controller - Thin Controller Layer.
 * Reads request parameters, delegates aggregation/export to reportsService, and formats response.
 */
export const reportsController = {
  /**
   * GET /api/reports/summary
   */
  async getSummary(req, res, next) {
    try {
      const data = await reportsService.getSummary({
        storeId: req.storeId,
        store: req.store,
        startDate: req.query.startDate,
        endDate: req.query.endDate,
        range: req.query.range || '30d',
        limit: req.query.limit,
      });

      return res.status(200).json({
        success: true,
        data,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * GET /api/reports/tax-status?month=YYYY-MM
   */
  async getTaxStatus(req, res, next) {
    try {
      const data = await reportsService.getTaxStatus({
        storeId: req.storeId,
        store: req.store,
        month: req.query.month,
      });

      return res.status(200).json({
        success: true,
        data,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * GET /api/reports/tax-export?type=B2B&month=YYYY-MM[&section=B2B|B2C]
   */
  async exportTaxCsv(req, res, next) {
    try {
      const result = await reportsService.exportTaxCsv({
        storeId: req.storeId,
        store: req.store,
        type: req.query.type,
        section: req.query.section,
        month: req.query.month,
      });

      return sendCsvResponse(res, result);
    } catch (error) {
      next(error);
    }
  },
};

export default reportsController;
