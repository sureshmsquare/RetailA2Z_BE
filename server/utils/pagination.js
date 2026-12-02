/**
 * Shared Backend Pagination Helper for RetailA2Z.
 * Standardizes query parsing, skip/limit bounds, and response metadata across all list endpoints.
 */

export const DEFAULT_PAGE = 1;
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

/**
 * Parses and clamps page/limit values from request query or pagination objects.
 *
 * @param {object} query
 * @param {object} [options]
 * @param {number} [options.defaultLimit=20]
 * @param {number} [options.maxLimit=100]
 * @returns {{ page: number, limit: number, skip: number }}
 */
export function parsePagination(query = {}, { defaultLimit = DEFAULT_LIMIT, maxLimit = MAX_LIMIT } = {}) {
  const safeMaxLimit = Math.max(1, Number(maxLimit) || MAX_LIMIT);
  const safeDefaultLimit = Math.min(safeMaxLimit, Math.max(1, Number(defaultLimit) || DEFAULT_LIMIT));

  const parsedPage = parseInt(query?.page, 10);
  const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : DEFAULT_PAGE;

  const parsedLimit = parseInt(query?.limit, 10);
  const limit =
    Number.isFinite(parsedLimit) && parsedLimit >= 1
      ? Math.min(safeMaxLimit, parsedLimit)
      : safeDefaultLimit;

  const skip = (page - 1) * limit;

  return { page, limit, skip };
}

/**
 * Builds standardized pagination metadata for API responses.
 *
 * @param {object} params
 * @param {number} params.page
 * @param {number} params.limit
 * @param {number} params.total
 * @returns {{ total: number, page: number, limit: number, totalPages: number, hasNext: boolean, hasPrev: boolean }}
 */
export function buildPaginationMeta({ page, limit, total }) {
  const safeTotal = Math.max(0, Number(total) || 0);
  const safeLimit = Math.max(1, Number(limit) || DEFAULT_LIMIT);
  const totalPages = Math.max(1, Math.ceil(safeTotal / safeLimit));
  const safePage = Math.max(1, Number(page) || DEFAULT_PAGE);

  return {
    total: safeTotal,
    page: safePage,
    limit: safeLimit,
    totalPages,
    hasNext: safePage < totalPages,
    hasPrev: safePage > 1,
  };
}

/**
 * Paginates an already-computed in-memory array using the standard pagination contract.
 *
 * @param {Array} items
 * @param {object} query
 * @param {object} [options]
 * @returns {{ data: Array, pagination: ReturnType<typeof buildPaginationMeta> }}
 */
export function paginateArray(items = [], query = {}, options = {}) {
  const { page, limit, skip } = parsePagination(query, options);
  const total = Array.isArray(items) ? items.length : 0;
  const data = Array.isArray(items) ? items.slice(skip, skip + limit) : [];

  return {
    data,
    pagination: buildPaginationMeta({ page, limit, total }),
  };
}

/**
 * Executes a paginated Mongoose find + countDocuments query in parallel
 * using the standard RetailA2Z pagination contract.
 *
 * @param {import('mongoose').Model} Model
 * @param {object} [filter={}]
 * @param {object} [options]
 */
export async function paginateQuery(
  Model,
  filter = {},
  {
    query = {},
    defaultLimit = DEFAULT_LIMIT,
    maxLimit = MAX_LIMIT,
    sort = { createdAt: -1 },
    populate = null,
    select = null,
    lean = false,
    session = null,
  } = {}
) {
  const { page, limit, skip } = parsePagination(query, { defaultLimit, maxLimit });

  let findQuery = Model.find(filter).sort(sort).skip(skip).limit(limit);
  if (select) findQuery = findQuery.select(select);
  if (populate) {
    const pops = Array.isArray(populate) ? populate : [populate];
    for (const pop of pops) {
      findQuery = findQuery.populate(pop);
    }
  }
  if (lean) findQuery = findQuery.lean();
  if (session) findQuery = findQuery.session(session);

  let countQuery = Model.countDocuments(filter);
  if (session) countQuery = countQuery.session(session);

  const [docs, total] = await Promise.all([findQuery, countQuery]);
  const pagination = buildPaginationMeta({ page, limit, total });

  return {
    docs,
    pagination,
    ...pagination,
  };
}

export default {
  DEFAULT_PAGE,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  parsePagination,
  buildPaginationMeta,
  paginateArray,
  paginateQuery,
};
