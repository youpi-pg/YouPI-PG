import crypto from 'node:crypto';

/**
 * Body for a 5xx response: a generic message and a correlation id. The full error (with stack) goes to the
 * server log under the same id, so support can find it without the client ever seeing internals.
 * @param {unknown} err
 * @param {string} where short label for the log line, e.g. "POST /api/v1/payments"
 * @returns {{ error: string, errorId: string }}
 */
export function internalErrorBody(err, where) {
  const errorId = crypto.randomUUID();
  console.error(`[error ${errorId}] ${where}:`, err instanceof Error ? err.stack : err);
  return { error: 'Internal Server Error', errorId };
}

/**
 * Body for a 4xx response built from a caught error. Messages our own code throws (plain Errors, e.g.
 * "A valid email address is required.") are meant for the user and pass through. Errors raised by the
 * runtime carry a `code` (SQLite constraint text, ENOENT file paths, socket errors), so they are replaced
 * by a generic message and logged with a correlation id.
 * @param {unknown} err
 * @param {string} where
 * @returns {{ error: string, errorId?: string }}
 */
export function clientErrorBody(err, where) {
  if (err instanceof Error && !('code' in err) && err.message) {
    return { error: err.message };
  }
  const errorId = crypto.randomUUID();
  console.error(`[error ${errorId}] ${where}:`, err instanceof Error ? err.stack : err);
  return { error: 'The request could not be processed.', errorId };
}
