import { AppError } from './AppError.js';

/**
 * Asserts draft ownership and store access control (BRD BIL-07).
 *
 * Business Rules:
 * 1. If draft is missing/falsy, throw 404 "Bill draft not found".
 * 2. If actor is admin, access is granted across all drafts within the store.
 * 3. If actor is salesman (or non-admin):
 *    - Must be the owner of the draft (draft.ownerId === actor._id).
 *    - If draft.ownerId does not match actor._id, throw 404 "Bill draft not found" (no data leak).
 *    - Fail closed: if draft.ownerId or actor._id is missing or unreadable, deny access with 404.
 * 4. If storeId is provided and doesn't match draft.storeId, throw 404 "Bill draft not found".
 */
export function assertDraftAccess(draft, actor, userRole = null, storeId = null) {
  if (!draft) {
    throw new AppError('Bill draft not found', 404);
  }

  if (storeId && draft.storeId) {
    const storeIdStr = storeId.toString ? storeId.toString() : String(storeId);
    const draftStoreStr = draft.storeId.toString ? draft.storeId.toString() : String(draft.storeId);
    if (storeIdStr !== draftStoreStr) {
      throw new AppError('Bill draft not found', 404);
    }
  }

  const role = userRole || actor?.role;

  if (role === 'admin') {
    return;
  }

  // Fail closed: if ownerId is missing or cannot be read, deny access with 404
  if (!draft.ownerId) {
    throw new AppError('Bill draft not found', 404);
  }

  const draftOwnerStr = draft.ownerId.toString ? draft.ownerId.toString() : String(draft.ownerId);
  const actorIdStr = actor?._id
    ? (actor._id.toString ? actor._id.toString() : String(actor._id))
    : (actor?.id ? (actor.id.toString ? actor.id.toString() : String(actor.id)) : null);

  if (!actorIdStr || draftOwnerStr !== actorIdStr) {
    throw new AppError('Bill draft not found', 404);
  }
}

export default assertDraftAccess;
