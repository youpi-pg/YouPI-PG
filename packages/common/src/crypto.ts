import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit IV recommended for GCM
const AUTH_TAG_LENGTH = 16; // 128-bit auth tag

/**
 * Encrypts plaintext string using AES-256-GCM.
 * Output format: iv_hex:authTag_hex:cipher_hex
 */
export function encrypt(plaintext: string, masterKeyHex: string): string {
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
 */
export function decrypt(encryptedPayload: string, masterKeyHex: string): string {
  const key = Buffer.from(masterKeyHex, 'hex');
  if (key.length !== 32) {
    throw new Error('Master key must be a 32-byte (64 hex characters) string.');
  }

  const parts = encryptedPayload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted payload format. Expected iv:authTag:cipher.');
  }

  const iv = Buffer.from(parts[0]!, 'hex');
  const authTag = Buffer.from(parts[1]!, 'hex');
  const encryptedText = Buffer.from(parts[2]!, 'hex');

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
 */
export function generateHmac(data: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(data, 'utf8').digest('hex');
}

/**
 * Timing-safe HMAC signature verification.
 */
export function verifyHmac(data: string, secret: string, expectedSignature: string): boolean {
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
 */
export function generateRandomToken(bytes: number = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SCRYPT_KEY_LENGTH = 64;

/**
 * Hashes a password with scrypt and a random salt.
 * Format: scrypt$N$r$p$salt_hex$hash_hex
 */
export function hashPassword(password: string): string {
  const { N, r, p, maxmem } = SCRYPT_PARAMS;
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEY_LENGTH, { N, r, p, maxmem }).toString('hex');
  return ['scrypt', N, r, p, salt, hash].join('$');
}

/**
 * Verifies a password against a stored scrypt hash, or a legacy PBKDF2 hash (iterations:salt:hash).
 */
export function verifyPassword(password: string, storedHash: string | null | undefined): boolean {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  let expected: Buffer;
  let actual: Buffer;
  if (storedHash.startsWith('scrypt$')) {
    const [, N, r, p, salt, hash] = storedHash.split('$');
    if (!salt || !hash) return false;
    expected = Buffer.from(hash, 'hex');
    actual = crypto.scryptSync(password, salt, expected.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT_PARAMS.maxmem });
  } else {
    const [iterations, salt, hash] = storedHash.split(':');
    if (!iterations || !salt || !hash) return false;
    expected = Buffer.from(hash, 'hex');
    actual = crypto.pbkdf2Sync(password, salt, parseInt(iterations, 10), expected.length, 'sha512');
  }
  return expected.length > 0 && crypto.timingSafeEqual(actual, expected);
}

/**
 * True when a stored hash predates scrypt and should be replaced after a successful login.
 */
export function needsPasswordRehash(storedHash: string | null | undefined): boolean {
  return typeof storedHash === 'string' && !storedHash.startsWith('scrypt$');
}

const generatedDevSecrets = new Map<string, string>();

/**
 * Reads a secret from the environment. Production refuses to start without it;
 * elsewhere a random per-process value is used, so no default secret lives in source.
 */
export function requireSecret(name: string): string {
  const value = process.env[name];
  if (value) return value;
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`Missing required secret: set ${name} in the environment.`);
  }
  if (!generatedDevSecrets.has(name)) {
    generatedDevSecrets.set(name, crypto.randomBytes(32).toString('hex'));
    console.warn(`[youpi] ${name} is not set; using a random value for this process only.`);
  }
  return generatedDevSecrets.get(name)!;
}

export const ADMIN_SESSION_COOKIE = 'youpi_admin';
export const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export interface AdminSessionClaims {
  sub: string;
  jti: string;
  exp: number;
}

const MIN_JWT_SECRET_LENGTH = 32;
let isAdminSessionRevoked: (jti: string) => boolean = () => false;

/** JWT_SECRET, refusing a short (guessable) value in production. */
function adminSigningSecret(): string {
  const secret = requireSecret('JWT_SECRET');
  if (process.env.NODE_ENV === 'production' && secret.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(`JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters (use: openssl rand -hex 32).`);
  }
  return secret;
}

/** Registers how this process checks logged-out sessions (the shared revoked_admin_sessions table). */
export function setAdminSessionRevocationCheck(check: (jti: string) => boolean): void {
  isAdminSessionRevoked = check;
}

/** Signs an admin session token with a random jti so logout can revoke exactly that token. */
export function signAdminSession(subject: string, ttlMs: number = ADMIN_SESSION_TTL_MS): string {
  const claims = { sub: subject, jti: crypto.randomUUID(), exp: Date.now() + ttlMs };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${payload}.${generateHmac(payload, adminSigningSecret())}`;
}

export function verifyAdminSession(token: unknown): AdminSessionClaims | null {
  if (typeof token !== 'string') return null;
  const [payload, signature] = token.split('.');
  if (!payload || !signature || !verifyHmac(payload, adminSigningSecret(), signature)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof claims.exp !== 'number' || claims.exp <= Date.now() || typeof claims.jti !== 'string') return null;
    return isAdminSessionRevoked(claims.jti) ? null : claims;
  } catch {
    return null;
  }
}

/** Reads the admin session from `Authorization: Bearer <token>` or the session cookie. */
export function readAdminSession(headers: Record<string, string | string[] | undefined> = {}): AdminSessionClaims | null {
  const auth = String(headers.authorization || '');
  if (auth.startsWith('Bearer ')) return verifyAdminSession(auth.slice(7));
  const match = String(headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${ADMIN_SESSION_COOKIE}=([^;]+)`));
  return match ? verifyAdminSession(match[1]) : null;
}
