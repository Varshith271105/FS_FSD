export function buildEtag({ prefix, id, updatedAt }) {
  const ts = updatedAt instanceof Date ? updatedAt.getTime() : new Date(updatedAt).getTime();
  return `"${prefix}-${id}-${ts}"`;
}

export function handleIfNoneMatch(req, currentEtag) {
  //WRITE YOUR CODE
  let etag = req.header('If-None-Match');
  return etag === currentEtag; // returns true if 304 should be sent
}

export function requireIfMatch(req, currentEtag) {
  //WRITE YOUR CODE
  let etag = req.header('If-Match');
  if (!etag) return { valid: false, code: 428 };
  if (etag !== currentEtag) return { valid: false, code: 412 };
  return { valid: true };
}
