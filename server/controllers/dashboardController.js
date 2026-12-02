import dashboardService from '../services/dashboardService.js';

export const dashboardController = {
  /**
   * GET /api/dashboard/summary
   */
  async getSummary(req, res, next) {
    try {
      const result = await dashboardService.getDashboardSummary({
        storeId: req.storeId,
        date: req.query.date,
      });
      return res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
};

export default dashboardController;
