import { IdempotencyRecord } from '../models/IdempotencyRecord.js';
import { sha256Json } from '../utils/hash.js';
import { httpError } from '../utils/httpErrors.js';

// For sample: store idempotency records for 24 hours.
const TTL_MS = 24 * 60 * 60 * 1000;

export async function beginIdempotentRequest({ req, scopeParts }) {
  const key = req.header('Idempotency-Key');

  // ❌ Missing Idempotency-Key
  if (!key) {
    throw httpError(400, 'Missing Idempotency-Key header');
  }

  // Make scope stable: method + route + patientId
  const scope = scopeParts.filter(Boolean).join('::');
  const requestHash = sha256Json(req.body || {});
  const expireAt = new Date(Date.now() + TTL_MS);

  try {
    // First attempt → create record
    const created = await IdempotencyRecord.create({
      scope,
      key,
      requestHash,
      status: 'IN_PROGRESS',
      expireAt
    });

    return { mode: 'NEW', record: created };
  } catch (e) {
    // Duplicate key
    if (e && e.code === 11000) {
      const record = await IdempotencyRecord.findOne({ scope, key });

      // Safety check
      if (!record) {
        throw httpError(500, 'Idempotency record missing after duplicate key');
      }

      // Same key, different body
      if (record.requestHash !== requestHash) {
        throw httpError(409, 'Idempotency-Key reused with a different request body');
      }

      // Completed → replay
      if (record.status === 'COMPLETED') {
        return { mode: 'REPLAY', record };
      }

      // Still processing
      if (record.status === 'IN_PROGRESS') {
        return { mode: 'IN_PROGRESS', record };
      }

      // Failed previously → disallow reuse
      throw httpError(
        409,
        'Previous attempt for this Idempotency-Key failed. Use a new key to retry.'
      );
    }

    throw e;
  }
}

export async function finalizeIdempotentRequest({ recordId, statusCode, body, success }) {
  await IdempotencyRecord.findByIdAndUpdate(recordId, {
    status: success ? 'COMPLETED' : 'FAILED',
    responseStatus: statusCode,
    responseBody: body
  });
}
