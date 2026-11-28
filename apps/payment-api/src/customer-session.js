// Customer session transport shared by the customer, checkout and device routes.
// The checkout page keeps no token in the browser: it relies on the HttpOnly cookie below.

const CUSTOMER_SESSION_COOKIE = 'youpi_session';
const CHECKOUT_CLIENT_HEADER = 'x-youpi-client';

/**
 * Customer session token from `Authorization: Bearer`, `x-customer-token`, or the session cookie.
 * The cookie only counts when the checkout's custom header is present: a cross-site form cannot set it,
 * and a cross-site fetch that sets it needs a CORS preflight that never allows credentials (CSRF guard).
 * @param {import('node:http').IncomingMessage} req
 * @returns {string | null}
 */
export function readCustomerToken(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim() || null;
  if (req.headers['x-customer-token']) return String(req.headers['x-customer-token']);
  if (!req.headers[CHECKOUT_CLIENT_HEADER]) return null;
  const match = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${CUSTOMER_SESSION_COOKIE}=([^;]+)`));
  return match ? match[1].trim() : null;
}

/**
 * Over https the checkout runs inside the merchant's iframe (third-party context), so the cookie must be
 * SameSite=None; Secure, and Partitioned keeps it in a jar per embedding site (CHIPS).
 * @param {import('node:http').IncomingMessage} req
 * @param {string} token empty string with maxAgeSeconds 0 clears it
 * @param {number} [maxAgeSeconds]
 * @returns {string}
 */
export function buildCustomerSessionCookie(req, token, maxAgeSeconds = 30 * 24 * 3600) {
  const crossSite = req.headers['x-forwarded-proto'] === 'https' ? '; SameSite=None; Secure; Partitioned' : '; SameSite=Lax';
  return `${CUSTOMER_SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly${crossSite}`;
}
