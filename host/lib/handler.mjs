// Failure responses for requests whose handler throws unexpectedly, and the
// request-id bounds every outbound reply relies on.
import { makeError } from './errors.mjs';

export const MAX_REQUEST_ID_LENGTH = 128;

/**
 * Bound a request id so a giant id from the extension can never inflate an
 * outbound reply past Chrome's 1 MiB native message limit. Short strings and
 * finite numbers are kept unchanged; everything else becomes null.
 */
export function normalizeRequestId(value) {
  if (typeof value === 'string') {
    return value.length <= MAX_REQUEST_ID_LENGTH ? value : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function requestIdentity(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { id: null, action: undefined };
  }
  return {
    id: normalizeRequestId(message.id),
    action: message.action,
  };
}

/** Matching failure reply so the extension never waits on a rejected request. */
export function handlerFailureResponse(message, err) {
  const { id, action } = requestIdentity(message);
  const detail = String(err?.message || err || 'Request handler failed');
  if (action === 'probe') {
    return { id, event: 'probe', ok: false, error: makeError('PROBE_FAILED', detail) };
  }
  if (action === 'download') {
    return { id, event: 'done', ok: false, error: makeError('DOWNLOAD_FAILED', detail) };
  }
  return { id, event: 'error', ok: false, error: makeError('BAD_REQUEST', detail) };
}

/** Run a request handler and convert an unexpected rejection into a response. */
export async function runRequestSafely(message, handler, { send, logError } = {}) {
  try {
    await handler(message);
  } catch (err) {
    logError?.(`request failed: ${err?.stack || err}`);
    try {
      send?.(handlerFailureResponse(message, err));
    } catch (sendErr) {
      logError?.(`failure response write failed: ${sendErr?.message || sendErr}`);
    }
  }
}
