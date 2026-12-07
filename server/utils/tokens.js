import 'dotenv/config';
import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.JWT_SECRET || process.env.JWT_ACCESS_SECRET;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required. Server refusing to start.');
}
export const SESSION_TIMEOUT_MS = 60 * 60 * 1000;
export const JWT_EXPIRES_IN =
  process.env.JWT_EXPIRES_IN || process.env.ACCESS_TOKEN_EXPIRY || '1h';

/**
 * Generate a signed JWT for the authenticated user
 */
export function generateToken(user) {
  const payload = {
    id: user._id.toString(),
    role: user.role,
    storeIds: (user.storeIds || []).map((s) => (s._id ? s._id.toString() : s.toString())),
  };

  return jwt.sign(payload, JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || process.env.ACCESS_TOKEN_EXPIRY || '1h',
  });
}

/**
 * Verify a JWT and decode its payload
 */
export function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET);
}


