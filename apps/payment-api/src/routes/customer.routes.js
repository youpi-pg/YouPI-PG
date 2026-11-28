import crypto from 'node:crypto';
import { HttpServer } from '../server.js';
import { readCustomerToken, buildCustomerSessionCookie } from '../customer-session.js';
import { clientIp, createRateLimiter, AUTH_RATE_LIMITS } from '../rate-limit.js';
import { normalizeEmail, normalizeMobile, isValidEmail, isValidMobile, isValidPassword, clientErrorBody } from '@youpi/common';

/**
 * Registers gateway-owned customer identity and session routes.
 * @param {HttpServer} server
 * @param {{
 *   customerRepo: import('@youpi/db').CustomerRepository,
 *   customerSessionRepo: import('@youpi/db').CustomerSessionRepository,
 *   sessionRepo: import('@youpi/db').PaymentSessionRepository,
 *   auditRepo: import('@youpi/db').AuditLogRepository
 * }} ctx
 */
export function registerCustomerRoutes(server, ctx) {

  const limiters = Object.fromEntries(Object.entries(AUTH_RATE_LIMITS).map(([name, config]) => [name, createRateLimiter(config)]));

  /** Sends 429 and returns true when any [limiterName, key] pair is over its limit. */
  function rejectIfLimited(res, checks) {
    if (!checks.some(([name, key]) => limiters[name](key))) return false;
    res.setHeader('Retry-After', '60');
    HttpServer.json(res, 429, { error: 'Too many attempts. Please wait a minute and try again.' });
    return true;
  }

  // Names are shown on the admin dashboard: plain text up to 80 characters, no markup characters.
  const NAME_PATTERN = /^[^<>`]{1,80}$/;
  const NAME_ERROR = 'Please enter your name (up to 80 characters, no < > or `).';

  // The OTP is echoed in the response only for automated tests or when a developer opts in explicitly.
  const exposeDevOtp = process.env.NODE_ENV === 'test' || process.env.YOUPI_DEV_OTP === '1';

  // Pending signup challenges cache: mobileNumber -> { otpCode, expiresAt, name, email }
  const pendingOtpChallenges = new Map();

  // Helper to get Berry Service
  function getBerry() {
    return ctx.whatsappBerryService || null;
  }

  // 1. POST /api/v1/customer/check-user
  // Check whether a customer exists by mobile number
  server.post('/api/v1/customer/check-user', async (req, res) => {
    const body = await HttpServer.parseBody(req).catch(() => ({}));
    if (rejectIfLimited(res, [['checkUser', clientIp(req)]])) return;
    const rawMobile = body.mobileNumber || body.phoneNumber || body.mobile || body.phone;

    if (!rawMobile) {
      HttpServer.json(res, 400, { error: 'Mobile number is required.' });
      return;
    }

    const cleanMobile = normalizeMobile(rawMobile);
    if (!cleanMobile || !isValidMobile(cleanMobile)) {
      HttpServer.json(res, 400, { error: 'Please enter a valid 10-digit mobile number.' });
      return;
    }

    const existingUser = ctx.customerRepo.findByMobile(cleanMobile);

    HttpServer.json(res, 200, {
      success: true,
      exists: Boolean(existingUser),
      mobileNumber: cleanMobile
    });
  });

  // 2. POST /api/v1/customer/send-otp
  // Dispatches 6-digit verification code to customer's WhatsApp via Berry Protocol
  server.post('/api/v1/customer/send-otp', async (req, res) => {
    const body = await HttpServer.parseBody(req).catch(() => ({}));
    const rawMobile = body.mobileNumber || body.phoneNumber || body.mobile || body.phone;
    const name = (body.name || body.fullName || '').trim();
    const email = normalizeEmail(body.email);
    const isNewUser = Boolean(body.isNewUser);

    if (!rawMobile) {
      HttpServer.json(res, 400, { error: 'Mobile number is required.' });
      return;
    }

    const cleanMobile = normalizeMobile(rawMobile);
    if (!cleanMobile || !isValidMobile(cleanMobile)) {
      HttpServer.json(res, 400, { error: 'Please enter a valid 10-digit mobile number.' });
      return;
    }

    if (rejectIfLimited(res, [['sendOtpPerIp', clientIp(req)], ['sendOtpPerMobile', cleanMobile]])) return;

    const existingUser = ctx.customerRepo.findByMobile(cleanMobile);

    // If new user signing up, validate name and email
    if (!existingUser && isNewUser) {
      if (!name) {
        HttpServer.json(res, 400, { error: 'Full name is required for registration.' });
        return;
      }
      if (!NAME_PATTERN.test(name)) {
        HttpServer.json(res, 400, { error: NAME_ERROR });
        return;
      }
      if (!email || !isValidEmail(email)) {
        HttpServer.json(res, 400, { error: 'A valid email address is required for registration.' });
        return;
      }
      // Check unique email
      const existingByEmail = ctx.customerRepo.findByEmail(email);
      if (existingByEmail) {
        HttpServer.json(res, 409, { error: 'An account with this email address already exists. Please log in.' });
        return;
      }
    }

    // Generate 6-digit cryptographic OTP
    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    if (existingUser) {
      ctx.customerRepo.setOtp(cleanMobile, otpCode, expiresAt);
    } else {
      const nowIso = new Date().toISOString();
      for (const [mobile, challenge] of pendingOtpChallenges) {
        if (challenge.expiresAt < nowIso) pendingOtpChallenges.delete(mobile);
      }
      pendingOtpChallenges.set(cleanMobile, {
        otpCode,
        expiresAt,
        name: name || `Customer ${cleanMobile.slice(-4)}`,
        email: email || `${cleanMobile}@customer.youpi.local`
      });
    }

    // Dispatch via WhatsApp Berry Protocol
    const berry = getBerry();
    let dispatchResult = { success: true, delivered: false, simulated: true };

    if (berry) {
      try {
        dispatchResult = await berry.sendOtp(cleanMobile, otpCode);
      } catch (err) {
        console.warn(`[CustomerAuth] WhatsApp OTP dispatch failed: ${err.message}`);
      }
    } else {
      console.warn('[CustomerAuth] WhatsApp service not loaded; OTP was not delivered.');
    }

    HttpServer.json(res, 200, {
      success: true,
      message: 'OTP sent to your WhatsApp number.',
      mobileNumber: cleanMobile,
      expiresInSeconds: 300,
      devOtp: exposeDevOtp ? otpCode : undefined,
      dispatch: { delivered: Boolean(dispatchResult?.delivered) }
    });
  });

  // 3. POST /api/v1/customer/verify-otp
  // Verifies 6-digit WhatsApp OTP, registers new user if needed, and logs them in
  server.post('/api/v1/customer/verify-otp', async (req, res) => {
    const body = await HttpServer.parseBody(req).catch(() => ({}));
    const rawMobile = body.mobileNumber || body.phoneNumber || body.mobile || body.phone;
    const otp = String(body.otp || body.code || '').trim();

    if (!rawMobile || !otp) {
      HttpServer.json(res, 400, { error: 'Mobile number and 6-digit OTP code are required.' });
      return;
    }

    const cleanMobile = normalizeMobile(rawMobile);
    if (!cleanMobile) {
      HttpServer.json(res, 400, { error: 'Invalid mobile number.' });
      return;
    }

    if (rejectIfLimited(res, [['verifyOtpPerIp', clientIp(req)], ['verifyOtpPerMobile', cleanMobile]])) return;

    let customer = ctx.customerRepo.findByMobile(cleanMobile);

    if (customer) {
      // Existing User Verification
      const verified = ctx.customerRepo.verifyOtp(cleanMobile, otp);
      if (!verified) {
        HttpServer.json(res, 400, { error: 'Invalid or expired verification code. Please request a new OTP.' });
        return;
      }
      customer = verified;
    } else {
      // New User Registration Verification
      const pending = pendingOtpChallenges.get(cleanMobile);
      if (!pending) {
        HttpServer.json(res, 400, { error: 'No active OTP request found. Please request a new OTP.' });
        return;
      }
      if (pending.otpCode !== otp) {
        HttpServer.json(res, 400, { error: 'Invalid verification code. Please check and try again.' });
        return;
      }
      if (new Date() > new Date(pending.expiresAt)) {
        pendingOtpChallenges.delete(cleanMobile);
        HttpServer.json(res, 400, { error: 'Verification code has expired. Please request a new OTP.' });
        return;
      }

      // Create new customer account in DB
      const resolvedName = (body.name || body.fullName || pending.name || `Customer ${cleanMobile.slice(-4)}`).trim();
      if (!NAME_PATTERN.test(resolvedName)) {
        HttpServer.json(res, 400, { error: NAME_ERROR });
        return;
      }
      const resolvedEmail = normalizeEmail(body.email || pending.email) || `${cleanMobile}@customer.youpi.local`;

      try {
        customer = ctx.customerRepo.create({
          name: resolvedName,
          email: resolvedEmail,
          mobileNumber: cleanMobile,
          isPhoneVerified: true
        });
      } catch (err) {
        HttpServer.json(res, 400, clientErrorBody(err, 'POST /api/v1/customer/verify-otp'));
        return;
      }

      pendingOtpChallenges.delete(cleanMobile);
    }

    // Server-side Ban Enforcement (Section 3)
    if (customer.status === 'BANNED') {
      HttpServer.json(res, 403, {
        error: 'ACCESS BLOCKED',
        message: 'Your account has been temporarily blocked because suspicious payment activity was detected. Our team will review the activity before access can be restored.',
        isBanned: true
      });
      return;
    }

    // Issue server-authoritative session
    const ipAddress = req.socket?.remoteAddress || null;
    const userAgent = req.headers['user-agent'] || null;
    const session = ctx.customerSessionRepo.create({
      customerId: customer.id,
      ipAddress,
      userAgent
    });

    res.setHeader('Set-Cookie', buildCustomerSessionCookie(req, session.token));

    if (ctx.auditRepo) {
      ctx.auditRepo.log({
        entityType: 'CUSTOMER',
        entityId: customer.id,
        action: 'CUSTOMER_WHATSAPP_OTP_LOGGED_IN',
        actorType: 'CUSTOMER',
        actorId: customer.id,
        details: {}
      });
    }

    HttpServer.json(res, 200, {
      success: true,
      token: session.token,
      customerId: customer.id,
      phoneNumber: customer.mobileNumber,
      fullName: customer.name,
      customer: {
        id: customer.id,
        name: customer.name,
        email: customer.email,
        mobileNumber: customer.mobileNumber,
        status: customer.status,
        lastLoginAt: customer.lastLoginAt
      }
    });
  });

  // POST /api/v1/customer/register (Gateway-owned Sign Up)
  // Input: exactly name, email, mobileNumber, password
  server.post('/api/v1/customer/register', async (req, res) => {
    const body = await HttpServer.parseBody(req);
    if (rejectIfLimited(res, [['register', clientIp(req)]])) return;
    const { name, email, mobileNumber, password } = body;

    // Backward-compatibility field fallback if legacy fields are sent
    const resolvedName = (name || body.fullName || '').trim();
    const resolvedMobile = normalizeMobile(mobileNumber || body.phoneNumber);
    let resolvedEmail = normalizeEmail(email);
    if (!resolvedEmail && resolvedMobile) {
      resolvedEmail = `${resolvedMobile}@customer.youpi.local`;
    }
    const resolvedPassword = password;

    if (!resolvedName) {
      HttpServer.json(res, 400, { error: 'Name is required.' });
      return;
    }
    if (!NAME_PATTERN.test(resolvedName)) {
      HttpServer.json(res, 400, { error: NAME_ERROR });
      return;
    }
    if (!resolvedEmail || !isValidEmail(resolvedEmail)) {
      HttpServer.json(res, 400, { error: 'A valid email address is required.' });
      return;
    }
    if (!resolvedMobile || !isValidMobile(resolvedMobile)) {
      HttpServer.json(res, 400, { error: 'A valid 10-digit mobile number is required.' });
      return;
    }
    if (!isValidPassword(resolvedPassword)) {
      HttpServer.json(res, 400, { error: 'Password must be at least 6 characters long.' });
      return;
    }

    // Check unique email
    const existingByEmail = ctx.customerRepo.findByEmail(resolvedEmail);
    if (existingByEmail) {
      HttpServer.json(res, 409, { error: 'An account with this email address already exists.' });
      return;
    }

    // Check unique mobile
    const existingByMobile = ctx.customerRepo.findByMobile(resolvedMobile);
    if (existingByMobile) {
      HttpServer.json(res, 409, { error: 'An account with this mobile number already exists.' });
      return;
    }

    let customer;
    try {
      customer = ctx.customerRepo.create({
        name: resolvedName,
        email: resolvedEmail,
        mobileNumber: resolvedMobile,
        password: resolvedPassword
      });
    } catch (err) {
      HttpServer.json(res, 400, clientErrorBody(err, 'POST /api/v1/customer/register'));
      return;
    }

    // Create authenticated server-authoritative session
    const ipAddress = req.socket?.remoteAddress || null;
    const userAgent = req.headers['user-agent'] || null;
    const session = ctx.customerSessionRepo.create({
      customerId: customer.id,
      ipAddress,
      userAgent
    });

    res.setHeader('Set-Cookie', buildCustomerSessionCookie(req, session.token));

    if (ctx.auditRepo) {
      ctx.auditRepo.log({
        entityType: 'CUSTOMER',
        entityId: customer.id,
        action: 'CUSTOMER_REGISTERED',
        actorType: 'CUSTOMER',
        actorId: customer.id,
        details: {}
      });
    }

    HttpServer.json(res, 201, {
      success: true,
      token: session.token,
      customerId: customer.id,
      phoneNumber: customer.mobileNumber,
      fullName: customer.name,
      customer: {
        id: customer.id,
        name: customer.name,
        email: customer.email,
        mobileNumber: customer.mobileNumber,
        status: customer.status,
        createdAt: customer.createdAt
      }
    });
  });

  // POST /api/v1/customer/login (Gateway-owned Sign In)
  // Input: identifier (email or mobile) + password
  server.post('/api/v1/customer/login', async (req, res) => {
    const body = await HttpServer.parseBody(req);
    if (rejectIfLimited(res, [['login', clientIp(req)]])) return;
    const identifier = (body.identifier || body.email || body.mobileNumber || body.phoneNumber || '').trim();
    const password = body.password;

    if (!identifier || !password) {
      HttpServer.json(res, 400, { error: 'Email/mobile number and password are required.' });
      return;
    }

    const verified = ctx.customerRepo.verifyCredentials(identifier, password);
    if (!verified) {
      HttpServer.json(res, 401, { error: 'Invalid credentials. Please check your email/mobile and password.' });
      return;
    }

    // Server-side Ban Enforcement (Section 3)
    if (verified.status === 'BANNED') {
      HttpServer.json(res, 403, {
        error: 'ACCESS BLOCKED',
        message: 'Your account has been temporarily blocked because suspicious payment activity was detected. Our team will review the activity before access can be restored.',
        isBanned: true
      });
      return;
    }

    // Create session
    const ipAddress = req.socket?.remoteAddress || null;
    const userAgent = req.headers['user-agent'] || null;
    const session = ctx.customerSessionRepo.create({
      customerId: verified.id,
      ipAddress,
      userAgent
    });

    res.setHeader('Set-Cookie', buildCustomerSessionCookie(req, session.token));

    if (ctx.auditRepo) {
      ctx.auditRepo.log({
        entityType: 'CUSTOMER',
        entityId: verified.id,
        action: 'CUSTOMER_LOGGED_IN',
        actorType: 'CUSTOMER',
        actorId: verified.id,
        details: {}
      });
    }

    HttpServer.json(res, 200, {
      success: true,
      token: session.token,
      customerId: verified.id,
      phoneNumber: verified.mobileNumber,
      fullName: verified.name,
      customer: {
        id: verified.id,
        name: verified.name,
        email: verified.email,
        mobileNumber: verified.mobileNumber,
        status: verified.status,
        lastLoginAt: verified.lastLoginAt
      }
    });
  });

  // GET /api/v1/customer/me (Verify active session & return profile)
  server.get('/api/v1/customer/me', async (req, res) => {
    const token = readCustomerToken(req);
    if (!token) {
      HttpServer.json(res, 401, { error: 'No active session token provided.' });
      return;
    }

    const authContext = ctx.customerSessionRepo.findByToken(token);
    if (!authContext) {
      HttpServer.json(res, 401, { error: 'Session expired or invalid.' });
      return;
    }

    const { customer, session } = authContext;
    HttpServer.json(res, 200, {
      authenticated: true,
      customer: {
        id: customer.id,
        name: customer.name,
        email: customer.email,
        mobileNumber: customer.mobileNumber,
        status: customer.status,
        lastLoginAt: customer.lastLoginAt
      },
      session: {
        id: session.id,
        expiresAt: session.expiresAt
      }
    });
  });

  // POST /api/v1/customer/logout (Revoke active session token)
  server.post('/api/v1/customer/logout', async (req, res) => {
    const body = await HttpServer.parseBody(req).catch(() => ({}));
    const token = readCustomerToken(req) || body.token;

    if (token) {
      ctx.customerSessionRepo.revokeToken(token);
    }

    res.setHeader('Set-Cookie', buildCustomerSessionCookie(req, '', 0));
    HttpServer.json(res, 200, { success: true, message: 'Logged out successfully.' });
  });

  // POST /api/v1/customer/switch-account (Validates target saved account token)
  server.post('/api/v1/customer/switch-account', async (req, res) => {
    const body = await HttpServer.parseBody(req);
    const targetToken = body.token || body.sessionToken;

    if (!targetToken) {
      HttpServer.json(res, 400, { error: 'Target account session token is required.' });
      return;
    }

    const authContext = ctx.customerSessionRepo.findByToken(targetToken);
    if (!authContext) {
      HttpServer.json(res, 401, { error: 'Target account session has expired. Please log in again.' });
      return;
    }

    res.setHeader('Set-Cookie', buildCustomerSessionCookie(req, authContext.session.token));

    HttpServer.json(res, 200, {
      success: true,
      token: authContext.session.token,
      customer: {
        id: authContext.customer.id,
        name: authContext.customer.name,
        email: authContext.customer.email,
        mobileNumber: authContext.customer.mobileNumber
      }
    });
  });

  // DELETE /api/v1/customer/me (Account deletion: erases the logged-in customer's personal data)
  server.delete('/api/v1/customer/me', async (req, res) => {
    const authContext = ctx.customerSessionRepo.findByToken(readCustomerToken(req));
    if (!authContext) {
      HttpServer.json(res, 401, { error: 'Session expired or invalid.' });
      return;
    }
    const { customer } = authContext;
    // Banned accounts keep their fraud evidence; deletion goes through the merchant instead.
    if (customer.status === 'BANNED') {
      HttpServer.json(res, 403, { error: 'This account is under review and cannot be deleted online. Please contact the merchant.' });
      return;
    }

    ctx.customerRepo.anonymize(customer.id);
    if (ctx.auditRepo) {
      ctx.auditRepo.log({
        entityType: 'CUSTOMER',
        entityId: customer.id,
        action: 'CUSTOMER_ACCOUNT_DELETED',
        actorType: 'CUSTOMER',
        actorId: customer.id,
        details: {}
      });
    }

    res.setHeader('Set-Cookie', buildCustomerSessionCookie(req, '', 0));
    HttpServer.json(res, 200, { success: true, message: 'Your account and personal data have been deleted.' });
  });

  // Decommissioned Customer Endpoints (HTTP 404)
  server.get('/api/v1/customer/payments', async (req, res) => {
    HttpServer.json(res, 404, { error: 'Feature not available' });
  });

  server.post('/api/v1/customer/tickets', async (req, res) => {
    HttpServer.json(res, 404, { error: 'Feature not available' });
  });

  server.get('/api/v1/customer/tickets/:id/messages', async (req, res) => {
    HttpServer.json(res, 404, { error: 'Feature not available' });
  });

  server.post('/api/v1/customer/tickets/:id/messages', async (req, res) => {
    HttpServer.json(res, 404, { error: 'Feature not available' });
  });

  server.get('/api/v1/customer/tickets/:id/stream', async (req, res) => {
    HttpServer.json(res, 404, { error: 'Feature not available' });
  });
}
