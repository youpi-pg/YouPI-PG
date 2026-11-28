// Response hardening shared by every HTTP server (the apps use node:http, so this replaces helmet).

const BASE_CSP = Object.freeze({
  'default-src': "'self'",
  // The pages are built with inline <script> blocks and on* handlers, so 'unsafe-inline' stays until they move
  // to external files; scripts from any other domain are still blocked.
  'script-src': "'self' 'unsafe-inline'",
  'style-src': "'self' 'unsafe-inline'",
  'img-src': "'self' data: https:",
  'font-src': "'self' data:",
  'connect-src': "'self'",
  'frame-src': "'self'",
  'object-src': "'none'",
  'base-uri': "'self'",
  'form-action': "'self'",
  'frame-ancestors': "'none'"
});

const ONE_YEAR_SECONDS = 31536000;

/**
 * Origins allowed to call the public API from a browser and to embed the checkout (ALLOWED_ORIGINS,
 * comma-separated, e.g. "https://shop.example.com,https://www.example.com"). "*" opts into fully public.
 * @returns {string[]}
 */
export function resolveAllowedOrigins() {
  return String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

/**
 * Sets the security headers on a response before any route writes it (writeHead merges them).
 * @param {import('node:http').ServerResponse} res
 * @param {{ csp?: Record<string, string>, frameAncestors?: string }} [options]
 *   frameAncestors: CSP frame-ancestors value for pages other sites may embed (the checkout); omit to deny framing.
 */
export function applySecurityHeaders(res, options = {}) {
  const policy = { ...BASE_CSP, ...(options.csp || {}) };
  if (options.frameAncestors) {
    policy['frame-ancestors'] = options.frameAncestors;
  } else {
    res.setHeader('X-Frame-Options', 'DENY');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Strict-Transport-Security', `max-age=${ONE_YEAR_SECONDS}`);
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', Object.entries(policy).map(([key, value]) => `${key} ${value}`).join('; '));
}
