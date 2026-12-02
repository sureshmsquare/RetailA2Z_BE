import reportsService from '../services/reportsService.js';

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
   * GET /api/reports/tax-export?type=B2B&month=YYYY-MM
   */
  async exportTaxCsv(req, res, next) {
    try {
      const { filename, csv } = await reportsService.exportTaxCsv({
        storeId: req.storeId,
        store: req.store,
        type: req.query.type,
        month: req.query.month,
      });

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.status(200).send(csv);
    } catch (error) {
      next(error);
    }
  },
};

export default reportsController;
