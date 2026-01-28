import { encodeCursor, decodeCursor } from './cursor.js';

/**
 * Offset pagination
 * page starts from 1
 */
export function parseOffsetPagination(query) {
  const page = Math.max(parseInt(query.page || '1', 10), 1);
  const limit = Math.min(parseInt(query.limit || '10', 10), 100);

  const skip = (page - 1) * limit;

  return {
    page,
    limit,
    skip
  };
}

/**
 * Cursor pagination
 * cursor = base64({ createdAt, id })
 */
export function parseCursorPagination(query) {
  const limit = Math.min(parseInt(query.limit || '10', 10), 100);
  const cursor = query.cursor;

  let cursorQuery = {};

  if (cursor) {
    const decoded = decodeCursor(cursor);

    cursorQuery = {
      $or: [
        { createdAt: { $lt: new Date(decoded.createdAt) } },
        {
          createdAt: new Date(decoded.createdAt),
          _id: { $lt: decoded.id }
        }
      ]
    };
  }

  return {
    limit,
    cursorQuery
  };
}

/**
 * Builds next cursor using limit + 1 strategy
 */
export function buildNextCursorFromDocs(docs, limit) {
  if (docs.length <= limit) return null;

  const last = docs[limit - 1];

  return encodeCursor({
    createdAt: last.createdAt,
    id: last._id
  });
}
