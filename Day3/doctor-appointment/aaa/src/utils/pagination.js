import { encodeCursor, decodeCursor } from './cursor.js';

export function parseOffsetPagination(query) {
  //WRITE YOUR CODE HERE
  const { page = 1, limit = 10 } = query;
  const pageNum = Number(page);
  const limitNum = Number(limit);
  return {
    page: pageNum,
    limit: limitNum,
    skip: (pageNum - 1) * limitNum
  };
}

export function parseCursorPagination(query) {
  //WRITE YOUR CODE HERE
  const { cursor = '', limit = 10 } = query;
  return {
    cursor: cursor ? decodeCursor(cursor) : null,
    limit: Number(limit)
  };
}

export function buildNextCursorFromDocs(docs) {
  //WRITE YOUR CODE HERE
  if (docs.length === 0) return null;
  return encodeCursor({ createdAt: docs[docs.length - 1].createdAt, id: docs[docs.length - 1]._id });
}
