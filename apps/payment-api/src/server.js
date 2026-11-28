import http from 'node:http';
import { URL } from 'node:url';
import { readAdminSession, internalErrorBody, applySecurityHeaders, resolveAllowedOrigins } from '@youpi/common';

const ADMIN_PREFIX = '/api/v1/admin/';
const PUBLIC_ADMIN_PATHS = new Set(['/api/v1/admin/login']);
// Observer service tokens (sub "service:*") may only read/save the Gmail credentials, never run the admin API.
const SERVICE_ADMIN_PATHS = new Set(['/api/v1/admin/gmail/credentials']);
const CORS_METHODS_AND_HEADERS = {
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key, X-Device-Id, X-Timestamp, X-Signature'
};

/**
 * CORS for browser calls from merchant sites (the youpi.js SDK creates payments cross-origin).
 * Only origins in ALLOWED_ORIGINS are reflected; "*" there opts into public. Unset: public in development,
 * none in production (where the API refuses to start without it). Admin routes are same-origin only.
 * Credentials are never allowed cross-origin, which is what keeps the cookie session CSRF-safe.
 */
function corsHeadersFor(url = '', origin = '') {
  if (url.startsWith(ADMIN_PREFIX)) return {};
  const allowed = resolveAllowedOrigins();
  if (allowed.includes('*') || (allowed.length === 0 && process.env.NODE_ENV !== 'production')) {
    return { 'Access-Control-Allow-Origin': '*', ...CORS_METHODS_AND_HEADERS };
  }
  if (origin && allowed.includes(origin)) {
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', ...CORS_METHODS_AND_HEADERS };
  }
  return {};
}

/**
 * Lightweight, high-performance HTTP router and server with native SSE and CORS.
 */
export class HttpServer {
  constructor() {
    this.routes = [];
    this.sseClients = new Map(); // sessionId -> Set of res objects
  }

  /**
   * Registers a route.
   * @param {'GET'|'POST'|'PUT'|'DELETE'} method
   * @param {string} pattern E.g. "/api/v1/checkout/:id/state"
   * @param {(req: any, res: any, params: Record<string, string>) => void} handler
   */
  register(method, pattern, handler) {
    const paramNames = [];
    const regexPattern = pattern.replace(/:([a-zA-Z0-9_]+)/g, (_, name) => {
      paramNames.push(name);
      return '([^/]+)';
    });

    this.routes.push({
      method: method.toUpperCase(),
      regex: new RegExp(`^${regexPattern}$`),
      paramNames,
      handler
    });
  }

  get(pattern, handler) {
    this.register('GET', pattern, handler);
  }

  post(pattern, handler) {
    this.register('POST', pattern, handler);
  }

  delete(pattern, handler) {
    this.register('DELETE', pattern, handler);
  }

  /**
   * Dispatches SSE event to all connected clients listening on a specific topic/key.
   * @param {string} topic
   * @param {string} event
   * @param {any} data
   */
  broadcastSse(topic, event, data) {
    const clients = this.sseClients.get(topic);
    if (!clients || clients.size === 0) return;

    const safeJson = (obj) => JSON.stringify(obj, (k, v) => typeof v === 'bigint' ? v.toString() : v);
    const namedPayload = `event: ${event}\ndata: ${safeJson(data)}\n\n`;
    const defaultPayload = `data: ${safeJson({ type: event, ...data, event })}\n\n`;
    const combinedPayload = namedPayload + defaultPayload;
    for (const res of clients) {
      try {
        res.write(combinedPayload);
      } catch {
        clients.delete(res);
      }
    }
  }

  /**
   * Sets up SSE connection for a client response.
   * @param {string} topic
   * @param {http.ServerResponse} res
   */
  initSse(topic, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      ...corsHeadersFor(res.req?.url, res.req?.headers.origin)
    });

    res.write('event: connected\ndata: {"status":"connected"}\n\n');

    if (!this.sseClients.has(topic)) {
      this.sseClients.set(topic, new Set());
    }
    const set = this.sseClients.get(topic);
    set.add(res);

    // Keepalive ping every 15s
    const pingInterval = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(pingInterval);
      }
    }, 15000);

    res.on('close', () => {
      clearInterval(pingInterval);
      set.delete(res);
      if (set.size === 0) {
        this.sseClients.delete(topic);
      }
    });
  }

  /**
   * Helper to send JSON responses with standard headers.
   */
  static json(res, statusCode, data) {
    const jsonStr = JSON.stringify(data, (key, value) =>
      typeof value === 'bigint' ? value.toString() : value
    );
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      ...corsHeadersFor(res.req?.url, res.req?.headers.origin)
    });
    res.end(jsonStr);
  }

  /**
   * Parses JSON body from request.
   */
  static async parseBody(req) {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 2 * 1024 * 1024) { // 2MB limit
          reject(new Error('Payload Too Large'));
        }
      });
      req.on('end', () => {
        if (!body.trim()) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error('Malformed JSON body'));
        }
      });
      req.on('error', reject);
    });
  }

  /**
   * Creates native HTTP server.
   */
  createServer() {
    return http.createServer(async (req, res) => {
      applySecurityHeaders(res);
      // Handle CORS preflight
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeadersFor(req.url, req.headers.origin));
        res.end();
        return;
      }

      const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;
      const method = req.method.toUpperCase();

      if (pathname.startsWith(ADMIN_PREFIX) && !PUBLIC_ADMIN_PATHS.has(pathname)) {
        req.adminSession = readAdminSession(req.headers);
        if (!req.adminSession) {
          req.resume(); // drain any body so keep-alive sockets stay usable
          HttpServer.json(res, 401, { error: 'Admin login required' });
          return;
        }
        if (req.adminSession.sub.startsWith('service:') && !SERVICE_ADMIN_PATHS.has(pathname)) {
          req.resume();
          HttpServer.json(res, 403, { error: 'Not allowed for service tokens' });
          return;
        }
      }

      for (const route of this.routes) {
        if (route.method === method) {
          const match = pathname.match(route.regex);
          if (match) {
            const params = {};
            route.paramNames.forEach((name, index) => {
              params[name] = match[index + 1];
            });

            req.query = Object.fromEntries(parsedUrl.searchParams.entries());

            try {
              await route.handler(req, res, params);
            } catch (err) {
              HttpServer.json(res, 500, internalErrorBody(err, `${method} ${pathname}`));
            }
            return;
          }
        }
      }

      // Not found
      HttpServer.json(res, 404, { error: `Route not found: ${method} ${pathname}` });
    });
  }
}
