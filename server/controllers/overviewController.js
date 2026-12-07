import overviewService from '../services/overviewService.js';

export const overviewController = {
  /**
   * GET /api/overview/summary
   */
  async getSummary(req, res, next) {
    try {
      const result = await overviewService.getOverviewSummary({
        storeId: req.storeId,
        user: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
};

export default overviewController;
