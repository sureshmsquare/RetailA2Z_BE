import settingsService from '../services/settingsService.js';

/**
 * Settings Controller - Thin Controller Layer.
 * Reads store scope and request body, delegates to settingsService.
 */
export const settingsController = {
  /**
   * GET /api/settings/company
   */
  async getCompanySettings(req, res, next) {
    try {
      const data = await settingsService.getCompanySettings({
        storeId: req.storeId,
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
   * PUT /api/settings/company
   */
  async updateCompanySettings(req, res, next) {
    try {
      const data = await settingsService.updateCompanySettings({
        storeId: req.storeId,
        payload: req.body,
        actor: req.user,
      });
      return res.status(200).json({
        success: true,
        message: 'Company settings updated successfully.',
        data,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * PUT /api/settings/preferences
   */
  async updatePreferences(req, res, next) {
    try {
      const data = await settingsService.updatePreferences({
        storeId: req.storeId,
        payload: req.body,
        actor: req.user,
      });
      return res.status(200).json({
        success: true,
        message: 'Store preferences updated successfully.',
        data,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * GET /api/settings/receipt
   */
  async getReceiptSettings(req, res, next) {
    try {
      const data = await settingsService.getCompanySettings({
        storeId: req.storeId,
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
   * PUT /api/settings/receipt
   */
  async updateReceiptSettings(req, res, next) {
    try {
      const data = await settingsService.updateReceiptSettings({
        storeId: req.storeId,
        payload: req.body,
        actor: req.user,
      });
      return res.status(200).json({
        success: true,
        message: 'Receipt settings updated successfully.',
        data,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * GET /api/settings/staff
   */
  async listStaff(req, res, next) {
    try {
      const data = await settingsService.listStaff({
        storeId: req.storeId,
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
   * POST /api/settings/staff
   */
  async createStaff(req, res, next) {
    try {
      const data = await settingsService.createStaff({
        storeId: req.storeId,
        payload: req.body,
        actor: req.user,
      });
      return res.status(201).json({
        success: true,
        message: 'Staff account created successfully.',
        data,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * PUT /api/settings/staff/:id
   */
  async updateStaff(req, res, next) {
    try {
      const data = await settingsService.updateStaff({
        storeId: req.storeId,
        staffId: req.params.id,
        payload: req.body,
        actor: req.user,
      });
      return res.status(200).json({
        success: true,
        message: 'Staff account updated successfully.',
        data,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * PATCH /api/settings/staff/:id/status
   */
  async toggleStaffStatus(req, res, next) {
    try {
      const data = await settingsService.toggleStaffStatus({
        storeId: req.storeId,
        staffId: req.params.id,
        isActive: req.body?.isActive,
        actor: req.user,
      });
      return res.status(200).json({
        success: true,
        message: `Staff account ${data.isActive ? 'activated' : 'deactivated'} successfully.`,
        data,
      });
    } catch (error) {
      next(error);
    }
  },
};

export default settingsController;

