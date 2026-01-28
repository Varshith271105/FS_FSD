import { httpError } from './httpErrors.js';

/**
 * Build ETag
 * Format: "<prefix>-<mongoId>-<updatedAtMillis>"
 */
export function buildEtag({ prefix, id, updatedAt }) {
  const ts =
    updatedAt instanceof Date
      ? updatedAt.getTime()
      : new Date(updatedAt).getTime();

  return `"${prefix}-${id}-${ts}"`;
}

/**
 * Handles If-None-Match for GET requests
 * Returns true if response already sent (304)
 */
export function handleIfNoneMatch(req, res, currentEtag) {
  const ifNoneMatch = req.headers['if-none-match'];

  if (ifNoneMatch && ifNoneMatch === currentEtag) {
    res.status(304).end();
    return true;
  }

  return false;
}

/**
 * Enforces If-Match for update requests
 * - Missing If-Match -> 428
 * - Stale If-Match -> 412
 */
export function requireIfMatch(req, currentEtag) {
  const ifMatch = req.headers['if-match'];

  if (!ifMatch) {
    throw httpError(428, 'If-Match header required');
  }

  if (ifMatch !== currentEtag) {
    throw httpError(412, 'ETag mismatch');
  }
}
