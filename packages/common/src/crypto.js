import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit IV recommended for GCM
const AUTH_TAG_LENGTH = 16; // 128-bit auth tag

/**
 * Encrypts plaintext string using AES-256-GCM.
 * Output format: iv_hex:authTag_hex:cipher_hex
 * @param {string} plaintext
 * @param {string} masterKeyHex
 * @returns {string}
 */
export function encrypt(plaintext, masterKeyHex) {
  const key = Buffer.from(masterKeyHex, 'hex');
  if (key.length !== 32) {
    throw new Error('Master key must be a 32-byte (64 hex characters) string.');
  }

  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final()
  ]);

  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts an AES-256-GCM ciphertext payload.
 * @param {string} encryptedPayload
 * @param {string} masterKeyHex
 * @returns {string}
 */
export function decrypt(encryptedPayload, masterKeyHex) {
  const key = Buffer.from(masterKeyHex, 'hex');
  if (key.length !== 32) {
    throw new Error('Master key must be a 32-byte (64 hex characters) string.');
  }

  const parts = encryptedPayload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted payload format. Expected iv:authTag:cipher.');
  }

  const iv = Buffer.from(parts[0], 'hex');
  const authTag = Buffer.from(parts[1], 'hex');
  const encryptedText = Buffer.from(parts[2], 'hex');

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(encryptedText),
    decipher.final()
  ]);

  return decrypted.toString('utf8');
}

/**
 * Generates an HMAC-SHA256 signature for webhooks and device authentication.
 * @param {string} data
 * @param {string} secret
 * @returns {string}
 */
export function generateHmac(data, secret) {
  return crypto.createHmac('sha256', secret).update(data, 'utf8').digest('hex');
}

/**
 * Timing-safe HMAC signature verification.
 * @param {string} data
 * @param {string} secret
 * @param {string} expectedSignature
 * @returns {boolean}
 */
export function verifyHmac(data, secret, expectedSignature) {
  const actualSignature = generateHmac(data, secret);
  const actualBuffer = Buffer.from(actualSignature, 'hex');
  const expectedBuffer = Buffer.from(expectedSignature, 'hex');

  if (actualBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

/**
 * Generates a cryptographically secure random hex string.
 * @param {number} [bytes=32]
 * @returns {string}
 */
export function generateRandomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Hashes a password using PBKDF2 with SHA-512 and salt.
 * Format: iterations:salt_hex:hash_hex
 * @param {string} password
 * @returns {string}
 */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const iterations = 100000;
  const hash = crypto.pbkdf2Sync(password, salt, iterations, 64, 'sha512').toString('hex');
  return `${iterations}:${salt}:${hash}`;
}

/**
 * Verifies a password against a stored PBKDF2 hash.
 * @param {string} password
 * @param {string} storedHash
 * @returns {boolean}
 */
export function verifyPassword(password, storedHash) {
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;

  const iterations = parseInt(parts[0], 10);
  const salt = parts[1];
  const originalHash = parts[2];

  const checkHash = crypto.pbkdf2Sync(password, salt, iterations, 64, 'sha512').toString('hex');
  return crypto.timingSafeEqual(Buffer.from(checkHash, 'hex'), Buffer.from(originalHash, 'hex'));
}

const generatedDevSecrets = new Map();

/**
 * Reads a secret from the environment. Production refuses to start without it;
 * elsewhere a random per-process value is used, so no default secret lives in source.
 * @param {string} name
 * @returns {string}
 */
export function requireSecret(name) {
  const value = process.env[name];
  if (value) return value;
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`Missing required secret: set ${name} in the environment.`);
  }
  if (!generatedDevSecrets.has(name)) {
    generatedDevSecrets.set(name, crypto.randomBytes(32).toString('hex'));
    console.warn(`[youpi] ${name} is not set; using a random value for this process only.`);
  }
  return generatedDevSecrets.get(name);
}

export const ADMIN_SESSION_COOKIE = 'youpi_admin';
export const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Signs a stateless admin session token: base64url(claims).hmac, keyed by JWT_SECRET.
 * shortcut: no server-side revocation; logout only clears the cookie. Rotate JWT_SECRET to kill all sessions.
 * @param {string} subject
 * @param {number} [ttlMs]
 * @returns {string}
 */
export function signAdminSession(subject, ttlMs = ADMIN_SESSION_TTL_MS) {
  const payload = Buffer.from(JSON.stringify({ sub: subject, exp: Date.now() + ttlMs })).toString('base64url');
  return `${payload}.${generateHmac(payload, requireSecret('JWT_SECRET'))}`;
}

/**
 * @param {string} token
 * @returns {{ sub: string, exp: number } | null} claims when the signature is valid and not expired
 */
export function verifyAdminSession(token) {
  if (typeof token !== 'string') return null;
  const [payload, signature] = token.split('.');
  if (!payload || !signature || !verifyHmac(payload, requireSecret('JWT_SECRET'), signature)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof claims.exp === 'number' && claims.exp > Date.now() ? claims : null;
  } catch {
    return null;
  }
}

/**
 * Reads the admin session from `Authorization: Bearer <token>` or the session cookie.
 * @param {Record<string, string | string[] | undefined>} headers
 */
export function readAdminSession(headers = {}) {
  const auth = String(headers.authorization || '');
  if (auth.startsWith('Bearer ')) return verifyAdminSession(auth.slice(7));
  const match = String(headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${ADMIN_SESSION_COOKIE}=([^;]+)`));
  return match ? verifyAdminSession(match[1]) : null;
}
