import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import Store from '../models/Store.js';
import User, { MODULE_PERMISSIONS } from '../models/User.js';
import auditService from './auditService.js';
import { AppError } from '../utils/AppError.js';

function normalizePermissionsList(permissions) {
  if (!Array.isArray(permissions)) return [];
  const seen = new Set();
  const valid = [];
  for (const p of permissions) {
    const clean = String(p || '').trim().toLowerCase();
    if (MODULE_PERMISSIONS.includes(clean) && !seen.has(clean)) {
      seen.add(clean);
      valid.push(clean);
    }
  }
  return valid;
}

export function formatStaffMember(userDoc) {
  if (!userDoc) return null;
  return {
    id: String(userDoc._id),
    name: userDoc.name || '',
    email: userDoc.email || '',
    role: userDoc.role,
    isActive: Boolean(userDoc.isActive),
    permissions: Array.isArray(userDoc.permissions) ? userDoc.permissions : [],
  };
}

export function formatCompanySettings(storeDoc) {
  if (!storeDoc) return null;
  return {
    id: String(storeDoc._id),
    name: storeDoc.name || '',
    legalName: storeDoc.legalName || '',
    storeCode: storeDoc.storeCode || '',
    gstin: storeDoc.gstin || '',
    address: {
      line1: storeDoc.address?.line1 || '',
      line2: storeDoc.address?.line2 || '',
      city: storeDoc.address?.city || '',
      state: storeDoc.address?.state || '',
      pincode: storeDoc.address?.pincode || '',
    },
    phone: storeDoc.phone || '',
    email: storeDoc.email || '',
    currency: storeDoc.currency || 'INR',
    lowStockAlert: storeDoc.lowStockAlert ?? 5,
    allowNegativeStock: Boolean(storeDoc.allowNegativeStock),
    taxSettings: {
      defaultTaxRate: storeDoc.taxSettings?.defaultTaxRate ?? 18,
      isTaxInclusive: storeDoc.taxSettings?.isTaxInclusive ?? true,
    },
    paymentModes: {
      cash: storeDoc.paymentModes?.cash ?? true,
      upi: storeDoc.paymentModes?.upi ?? true,
      card: storeDoc.paymentModes?.card ?? true,
      credit: storeDoc.paymentModes?.credit ?? true,
    },
    notifications: {
      creditAlerts: storeDoc.notifications?.creditAlerts ?? true,
      overdueAlerts: storeDoc.notifications?.overdueAlerts ?? true,
    },
    receiptSettings: {
      billLayout: storeDoc.receiptSettings?.billLayout || '80mm',
      signatoryName: storeDoc.receiptSettings?.signatoryName || '',
      terms: storeDoc.receiptSettings?.terms || '',
    },
    authorisedSignature: storeDoc.authorisedSignature ?? null,
    timezone: storeDoc.timezone || 'Asia/Kolkata',
    updatedAt: storeDoc.updatedAt || null,
  };
}

/**
 * Settings Service factory supporting dependency injection in tests.
 */
export function createSettingsService({
  StoreModel = Store,
  UserModel = User,
  AuditService = auditService,
  Bcrypt = bcrypt,
} = {}) {
  return {
    /**
     * Fetches company settings for the active store.
     */
    async getCompanySettings({ storeId }) {
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const storeDoc = await StoreModel.findById(storeObjectId).lean();
      if (!storeDoc) {
        throw new AppError('Store not found', 404);
      }
      return formatCompanySettings(storeDoc);
    },

    /**
     * Updates company settings for the active store and logs the change.
     */
    async updateCompanySettings({ storeId, payload = {}, actor = null }) {
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const storeDoc = await StoreModel.findById(storeObjectId);
      if (!storeDoc) {
        throw new AppError('Store not found', 404);
      }

      const before = formatCompanySettings(storeDoc);

      storeDoc.name = String(payload.name || '').trim();
      storeDoc.legalName =
        payload.legalName !== undefined && payload.legalName !== null
          ? String(payload.legalName).trim()
          : '';
      storeDoc.address = {
        line1: String(payload.address?.line1 || '').trim(),
        line2: String(payload.address?.line2 || '').trim(),
        city: String(payload.address?.city || '').trim(),
        state: String(payload.address?.state || '').trim(),
        pincode: String(payload.address?.pincode || '').trim(),
      };
      storeDoc.phone =
        payload.phone !== undefined && payload.phone !== null
          ? String(payload.phone).trim()
          : '';
      storeDoc.email =
        payload.email !== undefined && payload.email !== null
          ? String(payload.email).trim().toLowerCase()
          : '';
      storeDoc.currency =
        payload.currency !== undefined && payload.currency !== null && String(payload.currency).trim() !== ''
          ? String(payload.currency).trim().toUpperCase()
          : storeDoc.currency || 'INR';

      if (payload.lowStockAlert !== undefined && payload.lowStockAlert !== null && payload.lowStockAlert !== '') {
        storeDoc.lowStockAlert = Math.max(0, Math.round(Number(payload.lowStockAlert)));
      }
      if (payload.allowNegativeStock !== undefined) {
        storeDoc.allowNegativeStock = Boolean(payload.allowNegativeStock);
      }

      await storeDoc.save();
      const after = formatCompanySettings(storeDoc);

      if (AuditService?.log) {
        await AuditService.log({
          actor,
          storeId: storeObjectId,
          action: 'UPDATE_COMPANY_SETTINGS',
          entity: 'Store',
          entityId: storeDoc._id,
          before,
          after,
        });
      }

      return after;
    },

    /**
     * Updates store operational preferences (tax, billing, stock behavior, notifications).
     */
    async updatePreferences({ storeId, payload = {}, actor = null }) {
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const storeDoc = await StoreModel.findById(storeObjectId);
      if (!storeDoc) {
        throw new AppError('Store not found', 404);
      }

      const before = formatCompanySettings(storeDoc);

      if (
        payload.lowStockAlert !== undefined &&
        payload.lowStockAlert !== null &&
        payload.lowStockAlert !== ''
      ) {
        storeDoc.lowStockAlert = Math.max(0, Math.round(Number(payload.lowStockAlert)));
      }
      if (payload.allowNegativeStock !== undefined && payload.allowNegativeStock !== null) {
        storeDoc.allowNegativeStock = Boolean(payload.allowNegativeStock);
      }

      if (payload.taxSettings && typeof payload.taxSettings === 'object') {
        const currentTax = storeDoc.taxSettings || {};
        storeDoc.taxSettings = {
          defaultTaxRate:
            payload.taxSettings.defaultTaxRate !== undefined &&
            payload.taxSettings.defaultTaxRate !== null &&
            payload.taxSettings.defaultTaxRate !== ''
              ? Number(payload.taxSettings.defaultTaxRate)
              : currentTax.defaultTaxRate ?? 18,
          isTaxInclusive:
            payload.taxSettings.isTaxInclusive !== undefined
              ? Boolean(payload.taxSettings.isTaxInclusive)
              : currentTax.isTaxInclusive ?? true,
        };
      }

      if (payload.paymentModes && typeof payload.paymentModes === 'object') {
        const currentModes = storeDoc.paymentModes || {};
        storeDoc.paymentModes = {
          cash:
            payload.paymentModes.cash !== undefined
              ? Boolean(payload.paymentModes.cash)
              : currentModes.cash ?? true,
          upi:
            payload.paymentModes.upi !== undefined
              ? Boolean(payload.paymentModes.upi)
              : currentModes.upi ?? true,
          card:
            payload.paymentModes.card !== undefined
              ? Boolean(payload.paymentModes.card)
              : currentModes.card ?? true,
          credit:
            payload.paymentModes.credit !== undefined
              ? Boolean(payload.paymentModes.credit)
              : currentModes.credit ?? true,
        };
      }

      if (payload.notifications && typeof payload.notifications === 'object') {
        const currentNotif = storeDoc.notifications || {};
        storeDoc.notifications = {
          creditAlerts:
            payload.notifications.creditAlerts !== undefined
              ? Boolean(payload.notifications.creditAlerts)
              : currentNotif.creditAlerts ?? true,
          overdueAlerts:
            payload.notifications.overdueAlerts !== undefined
              ? Boolean(payload.notifications.overdueAlerts)
              : currentNotif.overdueAlerts ?? true,
        };
      }

      await storeDoc.save();
      const after = formatCompanySettings(storeDoc);

      if (AuditService?.log) {
        await AuditService.log({
          actor,
          storeId: storeObjectId,
          action: 'UPDATE_STORE_PREFERENCES',
          entity: 'Store',
          entityId: storeDoc._id,
          before,
          after,
        });
      }

      return after;
    },

    /**
     * Updates store receipt layout, signatory/terms, and authorised signature Base64 image.
     */
    async updateReceiptSettings({ storeId, payload = {}, actor = null }) {
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const storeDoc = await StoreModel.findById(storeObjectId);
      if (!storeDoc) {
        throw new AppError('Store not found', 404);
      }

      const before = formatCompanySettings(storeDoc);

      if (payload.receiptSettings && typeof payload.receiptSettings === 'object') {
        const currentReceipt = storeDoc.receiptSettings || {};
        storeDoc.receiptSettings = {
          billLayout:
            payload.receiptSettings.billLayout === 'A4' ||
            payload.receiptSettings.billLayout === '80mm'
              ? payload.receiptSettings.billLayout
              : currentReceipt.billLayout || '80mm',
          signatoryName:
            payload.receiptSettings.signatoryName !== undefined &&
            payload.receiptSettings.signatoryName !== null
              ? String(payload.receiptSettings.signatoryName).trim()
              : currentReceipt.signatoryName || '',
          terms:
            payload.receiptSettings.terms !== undefined &&
            payload.receiptSettings.terms !== null
              ? String(payload.receiptSettings.terms).trim()
              : currentReceipt.terms || '',
        };
      }

      if (payload.authorisedSignature !== undefined) {
        storeDoc.authorisedSignature =
          payload.authorisedSignature === null || payload.authorisedSignature === ''
            ? null
            : String(payload.authorisedSignature).trim();
      }

      await storeDoc.save();
      const after = formatCompanySettings(storeDoc);

      if (AuditService?.log) {
        await AuditService.log({
          actor,
          storeId: storeObjectId,
          action: 'UPDATE_RECEIPT_SETTINGS',
          entity: 'Store',
          entityId: storeDoc._id,
          before: {
            ...before,
            authorisedSignature: before.authorisedSignature ? '[signature-image]' : null,
          },
          after: {
            ...after,
            authorisedSignature: after.authorisedSignature ? '[signature-image]' : null,
          },
        });
      }

      return after;
    },

    /**
     * Lists all staff members assigned to the active store (never returning passwordHash).
     */
    async listStaff({ storeId }) {
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const users = await UserModel.find({ storeIds: storeObjectId })
        .select('name email role isActive permissions createdAt')
        .sort({ createdAt: 1, name: 1 })
        .lean();

      return users.map(formatStaffMember);
    },

    /**
     * Creates a new staff user assigned to the active store and logs STAFF_CREATED.
     */
    async createStaff({ storeId, payload = {}, actor = null }) {
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const cleanName = String(payload.name || '').trim();
      const normalizedEmail = String(payload.email || '').trim().toLowerCase();
      const role = String(payload.role || '').trim().toLowerCase();
      const password = String(payload.password || '');
      const permissions = normalizePermissionsList(payload.permissions);

      const existing = await UserModel.findOne({ email: normalizedEmail })
        .select('_id')
        .lean();
      if (existing) {
        throw new AppError('A user with this email is already registered.', 409);
      }

      const salt = await Bcrypt.genSalt(10);
      const passwordHash = await Bcrypt.hash(password, salt);

      let createdUser;
      try {
        createdUser = await UserModel.create({
          name: cleanName,
          email: normalizedEmail,
          passwordHash,
          role,
          permissions,
          storeIds: [storeObjectId],
          isActive: true,
          createdBy: actor?._id || actor?.id || null,
        });
      } catch (err) {
        if (err && err.code === 11000) {
          throw new AppError('A user with this email is already registered.', 409);
        }
        throw err;
      }

      const formatted = formatStaffMember(createdUser);

      if (AuditService?.log) {
        await AuditService.log({
          actor,
          storeId: storeObjectId,
          action: 'STAFF_CREATED',
          entity: 'User',
          entityId: createdUser._id,
          after: formatted,
        });
      }

      return formatted;
    },

    /**
     * Updates an existing staff user's name, role, and permissions (blocks self role-change).
     */
    async updateStaff({ storeId, staffId, payload = {}, actor = null }) {
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const staffObjectId = new mongoose.Types.ObjectId(String(staffId));

      const user = await UserModel.findOne({
        _id: staffObjectId,
        storeIds: storeObjectId,
      });

      if (!user) {
        throw new AppError('Staff member not found in this store.', 404);
      }

      const nextName =
        payload.name !== undefined ? String(payload.name || '').trim() : user.name;
      const nextRole =
        payload.role !== undefined ? String(payload.role || '').trim().toLowerCase() : user.role;
      const nextPermissions =
        payload.permissions !== undefined
          ? normalizePermissionsList(payload.permissions)
          : Array.isArray(user.permissions)
            ? user.permissions
            : [];

      const actorId = actor?._id || actor?.id;
      if (actorId && String(actorId) === String(user._id) && nextRole !== user.role) {
        throw new AppError('You cannot change your own role.', 400);
      }

      const before = formatStaffMember(user);
      user.name = nextName;
      user.role = nextRole;
      user.permissions = nextPermissions;
      await user.save();

      const after = formatStaffMember(user);

      if (AuditService?.log) {
        await AuditService.log({
          actor,
          storeId: storeObjectId,
          action: 'STAFF_UPDATED',
          entity: 'User',
          entityId: user._id,
          before,
          after,
        });
      }

      return after;
    },

    /**
     * Toggles or sets active status for a staff user in the current store (blocks self-deactivation).
     */
    async toggleStaffStatus({ storeId, staffId, isActive, actor = null }) {
      const storeObjectId = new mongoose.Types.ObjectId(String(storeId));
      const staffObjectId = new mongoose.Types.ObjectId(String(staffId));

      const user = await UserModel.findOne({
        _id: staffObjectId,
        storeIds: storeObjectId,
      });

      if (!user) {
        throw new AppError('Staff member not found in this store.', 404);
      }

      const nextIsActive = typeof isActive === 'boolean' ? isActive : !user.isActive;
      const actorId = actor?._id || actor?.id;
      if (actorId && String(actorId) === String(user._id) && nextIsActive === false) {
        throw new AppError('You cannot deactivate your own account.', 400);
      }

      const before = { isActive: Boolean(user.isActive) };
      user.isActive = nextIsActive;
      await user.save();

      const formatted = formatStaffMember(user);

      if (AuditService?.log) {
        await AuditService.log({
          actor,
          storeId: storeObjectId,
          action: 'STAFF_STATUS_CHANGED',
          entity: 'User',
          entityId: user._id,
          before,
          after: { isActive: nextIsActive },
        });
      }

      return formatted;
    },
  };
}

const settingsService = createSettingsService();
export default settingsService;

