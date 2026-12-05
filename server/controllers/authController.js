import bcrypt from 'bcryptjs';
import User, { USER_ROLES } from '../models/User.js';
import { generateToken, SESSION_TIMEOUT_MS } from '../utils/tokens.js';
import auditService from '../services/auditService.js';

function getAuthCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: SESSION_TIMEOUT_MS,
  };
}

function formatStoreSummary(s, { includeDetails = false } = {}) {
  const base = {
    id: s._id ? s._id.toString() : s.toString(),
    name: s.name || 'Store',
    lowStockAlert: s.lowStockAlert ?? 5,
    allowNegativeStock: Boolean(s.allowNegativeStock),
    taxSettings: {
      defaultTaxRate: s.taxSettings?.defaultTaxRate ?? 18,
      isTaxInclusive: s.taxSettings?.isTaxInclusive ?? true,
    },
    paymentModes: {
      cash: s.paymentModes?.cash ?? true,
      upi: s.paymentModes?.upi ?? true,
      card: s.paymentModes?.card ?? true,
      credit: s.paymentModes?.credit ?? true,
    },
    notifications: {
      creditAlerts: s.notifications?.creditAlerts ?? true,
      overdueAlerts: s.notifications?.overdueAlerts ?? true,
    },
  };
  if (includeDetails) {
    base.address = s.address;
    base.timezone = s.timezone;
    base.isActive = s.isActive;
  }
  return base;
}

export const authController = {
  /**
   * POST /api/auth/login
   * Body: { identifier, password } (identifier = email OR 10-digit mobile)
   */
  async login(req, res) {
    try {
      const { identifier, password } = req.body;

      if (!identifier || !password) {
        return res.status(400).json({
          success: false,
          message: 'Both identifier (email/mobile) and password are required.',
        });
      }

      const cleanIdentifier = String(identifier).trim();
      const isMobile = /^\d{10}$/.test(cleanIdentifier);

      // Search for user by email or 10-digit mobile
      const query = isMobile
        ? { mobile: cleanIdentifier }
        : { email: cleanIdentifier.toLowerCase() };

      const user = await User.findOne(query)
        .select('+passwordHash')
        .populate(
          'storeIds',
          'name address gstin timezone isActive lowStockAlert allowNegativeStock taxSettings paymentModes notifications'
        );

      // Generic error on missing user or invalid password
      if (!user) {
        await auditService.log({
          actor: `IP:${req.ip || 'unknown'}`,
          action: 'LOGIN_FAILURE',
          entity: 'User',
          entityId: cleanIdentifier,
          reason: 'Attempted login with non-existent user identifier',
        });

        return res.status(401).json({
          success: false,
          message: 'Invalid ID or password',
        });
      }

      // Check password using bcrypt
      const isMatch = await bcrypt.compare(password, user.passwordHash);
      if (!isMatch) {
        await auditService.log({
          actor: user,
          action: 'LOGIN_FAILURE',
          entity: 'User',
          entityId: user._id,
          reason: 'Invalid password provided',
        });

        return res.status(401).json({
          success: false,
          message: 'Invalid ID or password',
        });
      }

      // Deactivated user check
      if (!user.isActive) {
        await auditService.log({
          actor: user,
          action: 'LOGIN_BLOCKED_INACTIVE',
          entity: 'User',
          entityId: user._id,
          reason: 'Deactivated user attempted to log in',
        });

        return res.status(403).json({
          success: false,
          message: 'User account is deactivated. Access revoked.',
        });
      }

      // Update last login timestamp
      user.lastLoginAt = new Date();
      await user.save({ validateBeforeSave: false });

      // Generate JWT (sliding session, 60m / 1h default)
      const token = generateToken(user);

      if (typeof res.cookie === 'function') {
        res.cookie('token', token, getAuthCookieOptions());
      }

      // Format response stores with preferences so UI controls stay in sync
      const stores = (user.storeIds || [])
        .filter((s) => s && s.isActive !== false)
        .map((s) => formatStoreSummary(s));

      return res.status(200).json({
        success: true,
        token,
        user: {
          id: user._id.toString(),
          name: user.name,
          email: user.email,
          mobile: user.mobile,
          role: user.role,
          permissions: Array.isArray(user.permissions) ? user.permissions : [],
          stores,
        },
      });
    } catch (error) {
      console.error('[AuthController.login error]', error);
      return res.status(500).json({
        success: false,
        message: 'Internal server error during login.',
      });
    }
  },

  /**
   * POST /api/auth/logout
   */
  async logout(req, res) {
    if (res.clearCookie) {
      res.clearCookie('token', {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
      });
    }
    return res.status(200).json({
      success: true,
      message: 'Logged out successfully.',
    });
  },

  /**
   * GET /api/auth/me
   * Returns logged-in user with assigned stores (used on page refresh)
   */
  async me(req, res) {
    const user = req.user;

    const stores = (user.storeIds || []).map((s) =>
      formatStoreSummary(s, { includeDetails: true })
    );

    return res.status(200).json({
      success: true,
      user: {
        id: user._id.toString(),
        name: user.name,
        email: user.email,
        mobile: user.mobile,
        role: user.role,
        permissions: Array.isArray(user.permissions) ? user.permissions : [],
        isActive: user.isActive,
        lastLoginAt: user.lastLoginAt,
        stores,
      },
    });
  },

  /**
   * POST /api/auth/refresh
   * Sliding session: issues a fresh token if current session/token is valid
   */
  async refresh(req, res) {
    const user = req.user;
    const freshToken = generateToken(user);

    if (typeof res.cookie === 'function') {
      res.cookie('token', freshToken, getAuthCookieOptions());
    }

    const stores = (user.storeIds || []).map((s) => formatStoreSummary(s));

    return res.status(200).json({
      success: true,
      token: freshToken,
      user: {
        id: user._id.toString(),
        name: user.name,
        email: user.email,
        mobile: user.mobile,
        role: user.role,
        permissions: Array.isArray(user.permissions) ? user.permissions : [],
        stores,
      },
    });
  },
};

export default authController;

