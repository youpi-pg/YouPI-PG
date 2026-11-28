// In-memory, per-process rate limiting for the authentication endpoints.
// shortcut: counters live in this process and reset on restart; move to a shared store if payment-api ever
// runs as more than one process.

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PRUNE_THRESHOLD = 10000;

/**
 * The caller's IP. A direct connection is identified by its socket address (headers can be forged).
 * Requests arriving over loopback came through cloudflared or our own proxies, which pass the visitor's
 * address in cf-connecting-ip, or as the last x-forwarded-for entry (earlier entries are client-written).
 * @param {import('node:http').IncomingMessage} req
 * @returns {string}
 */
export function clientIp(req) {
  const remote = req.socket?.remoteAddress || 'unknown';
  if (!LOOPBACK_ADDRESSES.has(remote)) return remote;
  const forwarded = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
  return forwarded || remote;
}

/**
 * Fixed-window limiter. Returns isLimited(key): true once `key` exceeds `limit` hits inside `windowMs`.
 * Off under NODE_ENV=test (the suites log in hundreds of times from 127.0.0.1) unless
 * YOUPI_ENFORCE_RATE_LIMITS=1, which the rate-limit tests set.
 * @param {{ limit: number, windowMs: number }} options
 * @returns {(key: string) => boolean}
 */
export function createRateLimiter({ limit, windowMs }) {
  const windows = new Map();
  return function isLimited(key) {
    if (process.env.NODE_ENV === 'test' && process.env.YOUPI_ENFORCE_RATE_LIMITS !== '1') return false;
    const now = Date.now();
    if (windows.size > PRUNE_THRESHOLD) {
      for (const [k, w] of windows) if (now - w.start >= windowMs) windows.delete(k);
    }
    const current = windows.get(key);
    if (!current || now - current.start >= windowMs) {
      windows.set(key, { start: now, count: 1 });
      return false;
    }
    windows.set(key, { start: current.start, count: current.count + 1 });
    return current.count + 1 > limit;
  };
}

const MINUTE_MS = 60 * 1000;

/** Limits per endpoint. Password reset does not exist; add `passwordReset: 3/hour` with it. */
export const AUTH_RATE_LIMITS = Object.freeze({
  login: { limit: 5, windowMs: MINUTE_MS },
  register: { limit: 5, windowMs: MINUTE_MS },
  checkUser: { limit: 10, windowMs: MINUTE_MS },
  sendOtpPerIp: { limit: 3, windowMs: MINUTE_MS },
  sendOtpPerMobile: { limit: 5, windowMs: 60 * MINUTE_MS },
  verifyOtpPerIp: { limit: 5, windowMs: MINUTE_MS },
  verifyOtpPerMobile: { limit: 5, windowMs: 10 * MINUTE_MS },
  adminLogin: { limit: 5, windowMs: MINUTE_MS },
  paymentCreate: { limit: 60, windowMs: MINUTE_MS }
});
