import { test, describe, before, after } from 'node:test';
import { signAdminSession, ADMIN_SESSION_COOKIE } from '@youpi/common';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Database } from '@youpi/db';
import { startServer } from '../index.js';
import { PaymentStatus, ObserverSource, verifyHmac } from '@youpi/common';

describe('Payment API End-to-End HTTP Integration Tests', () => {
  let serverInstance;
  let baseUrl;
  let testDb;

  before(async () => {
    process.env.INITIAL_ADMIN_EMAIL = 'admin@test.local';
    process.env.INITIAL_ADMIN_PASSWORD = 'correct horse battery';
    testDb = new Database({ inMemory: true });
    // Use an ephemeral random port (e.g. 0 or high port 6199) to prevent collisions
    serverInstance = await startServer(6199, testDb);
    baseUrl = `http://localhost:${serverInstance.port}`;
  });

  after(async () => {
    await serverInstance.close();
    testDb.close();
  });

  function request(path, options = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, baseUrl);
      const reqOpts = {
        method: options.method || 'GET',
        headers: { ...(/\/api\/v1\/(admin\/|pollers\/events)/.test(String(path)) ? { authorization: `Bearer ${signAdminSession('test')}` } : {}), ...options.headers }
      };

      const req = http.request(url, reqOpts, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          let body;
          try {
            body = JSON.parse(data);
          } catch {
            body = data;
          }
          resolve({ status: res.statusCode, headers: res.headers, body });
        });
      });

      req.on('error', reject);

      if (options.body) {
        const payload = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
        req.setHeader('Content-Type', 'application/json');
        req.write(payload);
      }

      req.end();
    });
  }

  test('GET /health returns status UP and recovery statistics', async () => {
    const res = await request('/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'UP');
    assert.equal(res.body.service, 'payment-api');
    assert.ok(res.body.recoveryStats);
  });

  test('Complete payment lifecycle: creation, queue, payment-done, observation attribution & promotion', async () => {
    // 1. Create first payment session (Customer A -> ₹200)
    const payA = await request('/api/v1/payments', {
      method: 'POST',
      body: {
        orderId: 'HTTP-ORD-001',
        amount: '200.00',
        currency: 'INR',
        returnUrl: 'https://merchant.example/success',
        autoActivate: true
      }
    });

    assert.equal(payA.status, 201);
    assert.ok(payA.body.paymentId);
    assert.equal(payA.body.status, PaymentStatus.ACTIVE);
    assert.equal(payA.body.queuePosition, 0);
    assert.ok(payA.body.checkoutUrl);

    const paymentIdA = payA.body.paymentId;

    // 2. Create second payment session concurrently (Customer B -> ₹200)
    const payB = await request('/api/v1/payments', {
      method: 'POST',
      body: {
        orderId: 'HTTP-ORD-002',
        amount: '200.00',
        currency: 'INR',
        autoActivate: true
      }
    });

    assert.equal(payB.status, 201);
    assert.equal(payB.body.status, PaymentStatus.QUEUED);
    assert.equal(payB.body.queuePosition, 1);

    const paymentIdB = payB.body.paymentId;

    // 3. Customer A checks checkout state
    const stateA = await request(`/api/v1/checkout/${paymentIdA}/state`);
    assert.equal(stateA.status, 200);
    assert.equal(stateA.body.status, PaymentStatus.ACTIVE);
    assert.ok(stateA.body.upiUri.startsWith('upi://pay?'));
    assert.equal(stateA.body.canClickPaymentDone, true);
    assert.ok(stateA.body.timeRemainingSeconds > 0);

    // 4. Customer A clicks "PAYMENT DONE — CHECK MY PAYMENT"
    const doneA = await request(`/api/v1/checkout/${paymentIdA}/payment-done`, {
      method: 'POST'
    });

    assert.equal(doneA.status, 200);
    assert.equal(doneA.body.status, PaymentStatus.PROCESSING);

    // 5. Observer reports incoming ₹200 UPI payment
    const obsRes = await request('/api/v1/pollers/events', {
      method: 'POST',
      body: {
        source: ObserverSource.GOOGLE_MESSAGES,
        receivingAccountId: '00000000-0000-0000-0000-000000000002',
        amount: '200.00',
        utr: 'UTR-HTTP-999',
        observedAt: new Date().toISOString()
      }
    });

    assert.equal(obsRes.status, 200);
    assert.equal(obsRes.body.attribution.attributed, true);
    assert.equal(obsRes.body.attribution.outcomeStatus, PaymentStatus.SUCCESS);
    assert.equal(obsRes.body.attribution.paymentSessionId, paymentIdA);

    // 6. Verify Payment A is SUCCESS via public API
    const verifyA = await request(`/api/v1/payments/${paymentIdA}`);
    assert.equal(verifyA.status, 200);
    assert.equal(verifyA.body.status, 'SUCCESS');
    assert.ok(verifyA.body.completedAt);

    // 7. Verify Payment B has been automatically promoted to ACTIVE in the queue!
    const stateB = await request(`/api/v1/checkout/${paymentIdB}/state`);
    assert.equal(stateB.status, 200);
    assert.equal(stateB.body.status, PaymentStatus.ACTIVE);
    assert.equal(stateB.body.queuePosition, 0);
    assert.ok(stateB.body.upiUri);
  });

  test('Customer registration, login, and decommissioned customer ticket routes', async () => {
    // 1. Customer registration
    const regRes = await request('/api/v1/customer/register', {
      method: 'POST',
      body: {
        phoneNumber: '9988776655',
        fullName: 'Rohit Verma',
        password: 'Password123!'
      }
    });
    assert.equal(regRes.status, 201);
    assert.ok(regRes.body.customerId);

    const customerId = regRes.body.customerId;

    // 2. Customer login
    const loginRes = await request('/api/v1/customer/login', {
      method: 'POST',
      body: {
        phoneNumber: '9988776655',
        password: 'Password123!'
      }
    });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.body.token);

    // 3. Customer support ticket endpoints are decommissioned (return 404)
    const ticketRes = await request('/api/v1/customer/tickets', {
      method: 'POST',
      body: {
        customerId,
        subject: 'Need help with UPI payment',
        message: 'My app closed while paying.'
      }
    });
    assert.equal(ticketRes.status, 404);
    assert.equal(ticketRes.body.error, 'Feature not available');

    const msgRes = await request('/api/v1/customer/tickets/ticket_1/messages', {
      method: 'POST',
      body: {
        senderType: 'CUSTOMER',
        senderId: customerId,
        message: 'Hello'
      }
    });
    assert.equal(msgRes.status, 404);
    assert.equal(msgRes.body.error, 'Feature not available');
  });

  test('Counter manual payment confirmation flow', async () => {
    // Create payment session for Cash at Counter
    const payCounter = await request('/api/v1/payments', {
      method: 'POST',
      body: {
        orderId: 'COUNTER-ORD-777',
        amount: '150.00',
        method: 'CASH_COUNTER'
      }
    });
    assert.equal(payCounter.status, 201);
    const paymentId = payCounter.body.paymentId;

    // Operator confirms cash received at physical counter
    const confirmRes = await request('/api/v1/admin/counter-confirm', {
      method: 'POST',
      body: {
        paymentId,
        operatorId: 'operator_desk_1',
        method: 'CASH_COUNTER'
      }
    });

    assert.equal(confirmRes.status, 200);
    assert.equal(confirmRes.body.confirmed, true);
    assert.equal(confirmRes.body.status, PaymentStatus.SUCCESS);

    const check = await request(`/api/v1/payments/${paymentId}`);
    assert.equal(check.body.status, 'SUCCESS');
  });

  test('Custom UPI ID persistence & dynamic QR injection', async () => {
    // Free slot from earlier test runs so session becomes ACTIVE
    const prevActive = serverInstance.app.context.sessionRepo.findCurrentActiveOrProcessing('00000000-0000-0000-0000-000000000002');
    if (prevActive) {
      serverInstance.app.context.sessionRepo.transitionToTerminal(prevActive.id, PaymentStatus.CANCELLED);
    }

    // 1. Update merchant receiving UPI VPA
    const upiUpdateRes = await request('/api/v1/admin/upi-settings', {
      method: 'POST',
      body: {
        upiId: 'customstore@okhdfcbank',
        payeeName: 'Custom Store India'
      }
    });

    assert.equal(upiUpdateRes.status, 200);
    assert.equal(upiUpdateRes.body.success, true);
    assert.equal(upiUpdateRes.body.receivingAccount.upiId, 'customstore@okhdfcbank');

    // 2. Create a new payment session
    const payRes = await request('/api/v1/payments', {
      method: 'POST',
      body: {
        orderId: 'CUSTOM-UPI-ORD-1',
        amount: '350.00',
        autoActivate: true
      }
    });

    assert.equal(payRes.status, 201);
    const paymentId = payRes.body.paymentId;

    // 3. Verify state generates UPI URI with the new custom VPA
    const stateRes = await request(`/api/v1/checkout/${paymentId}/state`);
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.body.payeeVpa, 'customstore@okhdfcbank');
    assert.ok(stateRes.body.upiUri.includes('customstore%40okhdfcbank') || stateRes.body.upiUri.includes('customstore@okhdfcbank'));
  });

  test('Payment method toggles and white-label branding persistence', async () => {
    // 1. Merchant disables CASH_COUNTER and customizes all white-label branding elements
    const settingsRes = await request('/api/v1/admin/merchant-settings', {
      method: 'POST',
      body: {
        businessName: 'Astra Superstore',
        enabledPaymentMethods: ['UPI', 'CARD_COUNTER'],
        branding: {
          appName: 'AstraPay',
          primaryColor: '#7c3aed',
          logoUrl: 'https://cdn.example.com/astra-logo.png',
          sidebarNotice: 'Exclusive AstraPay UPI Partner',
          checkoutNotice: 'Flat 10% instant rebate on UPI',
          footerGuarantee: 'Protected by 256-Bit AstraShield'
        }
      }
    });

    assert.equal(settingsRes.status, 200);
    assert.equal(settingsRes.body.businessName, 'Astra Superstore');
    assert.deepEqual(settingsRes.body.branding.enabledPaymentMethods, ['UPI', 'CARD_COUNTER']);
    assert.equal(settingsRes.body.branding.logoUrl, 'https://cdn.example.com/astra-logo.png');
    assert.equal(settingsRes.body.branding.sidebarNotice, 'Exclusive AstraPay UPI Partner');

    // 2. Create payment and inspect checkout state
    const payRes = await request('/api/v1/payments', {
      method: 'POST',
      body: {
        orderId: 'BRANDED-ORD-9',
        amount: '199.00',
        autoActivate: true
      }
    });

    const stateRes = await request(`/api/v1/checkout/${payRes.body.paymentId}/state`);
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.body.merchantName, 'Astra Superstore');
    assert.equal(stateRes.body.branding.appName, 'AstraPay');
    assert.equal(stateRes.body.branding.primaryColor, '#7c3aed');
    assert.equal(stateRes.body.branding.logoUrl, 'https://cdn.example.com/astra-logo.png');
    assert.equal(stateRes.body.branding.sidebarNotice, 'Exclusive AstraPay UPI Partner');
    assert.equal(stateRes.body.branding.checkoutNotice, 'Flat 10% instant rebate on UPI');
    assert.equal(stateRes.body.branding.footerGuarantee, 'Protected by 256-Bit AstraShield');
    assert.deepEqual(stateRes.body.enabledMethods, ['UPI', 'CARD_COUNTER']);
    assert.equal(stateRes.body.enabledMethods.includes('CASH_COUNTER'), false);
  });

  test('Customer auth binding and trigger-hook dispatch', async () => {
    // 1. Create a customer
    const regRes = await request('/api/v1/customer/register', {
      method: 'POST',
      body: {
        phoneNumber: '9111222333',
        fullName: 'Astra VIP',
        password: 'Password123!'
      }
    });
    assert.equal(regRes.status, 201);
    const customerId = regRes.body.customerId;

    // 2. Create a payment
    const payRes = await request('/api/v1/payments', {
      method: 'POST',
      body: {
        orderId: 'AUTH-ORD-99',
        amount: '89.00'
      }
    });
    const paymentId = payRes.body.paymentId;

    // 3. Bind customer to payment session
    const bindRes = await request(`/api/v1/checkout/${paymentId}/bind-customer`, {
      method: 'POST',
      body: { customerId, token: regRes.body.token }
    });
    assert.equal(bindRes.status, 200);
    assert.equal(bindRes.body.success, true);
    assert.equal(bindRes.body.customer.id, customerId);
    // A bare customerId (no login) can no longer attach anyone to a payment.
    const pay2 = await request('/api/v1/payments', { method: 'POST', body: { orderId: 'AUTH-ORD-IDOR', amount: '5.00' } });
    const forged = await request(`/api/v1/checkout/${pay2.body.paymentId}/bind-customer`, { method: 'POST', body: { customerId } });
    assert.equal(forged.status, 401);

    // 4. Inspect state: the payment link alone reveals nothing; the customer's own token sees their details.
    const anonymousState = await request(`/api/v1/checkout/${paymentId}/state`);
    assert.equal(anonymousState.body.customer, null);
    const ownState = await request(`/api/v1/checkout/${paymentId}/state`, { headers: { authorization: `Bearer ${regRes.body.token}` } });
    assert.equal(ownState.body.customer.phoneNumber, '9111222333');
    assert.equal(ownState.body.branding.gmailConfig, undefined, 'admin secrets never reach the public state');

    // 5. Test action trigger hook
    const hookRes = await request(`/api/v1/checkout/${paymentId}/trigger-hook`, {
      method: 'POST',
      body: {
        action: 'CANCEL_CLICKED',
        details: { reason: 'changed_mind' }
      }
    });
    assert.equal(hookRes.status, 200);
    assert.equal(hookRes.body.success, true);
    assert.equal(hookRes.body.action, 'CANCEL_CLICKED');
  });

  test('Payment timer does not start until customer logs in or signs up', async () => {
    // Ensure slot is clean
    const prevActive = serverInstance.app.context.sessionRepo.findCurrentActiveOrProcessing('00000000-0000-0000-0000-000000000002');
    if (prevActive) {
      serverInstance.app.context.sessionRepo.transitionToTerminal(prevActive.id, PaymentStatus.CANCELLED);
    }

    // 1. Create a payment without pre-authenticated customer
    const createRes = await request('/api/v1/payments', {
      method: 'POST',
      body: {
        orderId: 'DEFERRED-TIMER-ORD-1',
        amount: '500.00'
      }
    });

    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.status, 'INITIATED');
    const paymentId = createRes.body.paymentId;

    // 2. Inspect state: timer MUST NOT be running while user is unauthenticated
    const stateBeforeAuth = await request(`/api/v1/checkout/${paymentId}/state`);
    assert.equal(stateBeforeAuth.status, 200);
    assert.equal(stateBeforeAuth.body.status, 'INITIATED');
    assert.equal(stateBeforeAuth.body.timeRemainingSeconds, 0); // Timer is paused!
    assert.equal(stateBeforeAuth.body.canClickPaymentDone, false);

    // 3. User registers or signs in
    const regRes = await request('/api/v1/customer/register', {
      method: 'POST',
      body: {
        phoneNumber: '9444555666',
        fullName: 'Deferred User',
        password: 'Password123!'
      }
    });
    const customerId = regRes.body.customerId;

    // 4. User logs in and binds customer to payment session
    const bindRes = await request(`/api/v1/checkout/${paymentId}/bind-customer`, {
      method: 'POST',
      body: { customerId, token: regRes.body.token }
    });

    assert.equal(bindRes.status, 200);
    assert.equal(bindRes.body.status, 'ACTIVE');
    assert.ok(bindRes.body.expiresAt);

    // 5. Inspect state: 5-minute timer is NOW active and counting down!
    const stateAfterAuth = await request(`/api/v1/checkout/${paymentId}/state`);
    assert.equal(stateAfterAuth.body.status, 'ACTIVE');
    assert.ok(stateAfterAuth.body.timeRemainingSeconds > 280); // Full 5 minutes started only now!
    assert.equal(stateAfterAuth.body.canClickPaymentDone, true);
  });

  test('Queue Sync Invariant: When Session A expires, queued Session B is immediately promoted to ACTIVE with armed timer', async () => {
    // Ensure slot and queue are clean
    testDb.execute(`
      UPDATE payment_sessions
      SET status = 'CANCELLED'
      WHERE receiving_account_id = ? AND status IN ('ACTIVE', 'PROCESSING', 'QUEUED')
    `, ['00000000-0000-0000-0000-000000000002']);
    testDb.execute(`
      UPDATE payment_receiving_accounts
      SET is_slot_busy = 0, current_active_session_id = NULL
      WHERE id = ?
    `, ['00000000-0000-0000-0000-000000000002']);

    // 1. Session A is ACTIVE
    const payA = await request('/api/v1/payments', {
      method: 'POST',
      body: {
        orderId: 'QUEUE-SYNC-A',
        amount: '200.00',
        autoActivate: true
      }
    });
    assert.equal(payA.body.status, PaymentStatus.ACTIVE);
    assert.equal(payA.body.queuePosition, 0);

    // 2. Session B is created and placed in QUEUED
    const payB = await request('/api/v1/payments', {
      method: 'POST',
      body: {
        orderId: 'QUEUE-SYNC-B',
        amount: '200.00',
        autoActivate: true
      }
    });
    assert.equal(payB.body.status, PaymentStatus.QUEUED);
    assert.equal(payB.body.queuePosition, 1);

    // 3. User A expires (via client expiry trigger / endpoint)
    const expireRes = await request(`/api/v1/checkout/${payA.body.paymentId}/expire`, {
      method: 'POST'
    });
    assert.equal(expireRes.status, 200);

    // Verify Session A is EXPIRED
    const checkA = await request(`/api/v1/payments/${payA.body.paymentId}`);
    assert.equal(checkA.body.status, 'EXPIRED');

    // 4. Session B MUST now be ACTIVE!
    const checkB = await request(`/api/v1/checkout/${payB.body.paymentId}/state`);
    assert.equal(checkB.body.status, PaymentStatus.ACTIVE);
    assert.equal(checkB.body.queuePosition, 0);
    assert.ok(checkB.body.timeRemainingSeconds > 280); // Timer started!
    assert.ok(checkB.body.upiUri); // QR code generated!
  });

  test('2-Level Payment Verification Engine: Upgrades verification tier from L1 (SMS) to L2 (Dual: SMS + Gmail)', async () => {
    // Ensure slot and queue are clean
    testDb.execute(`
      UPDATE payment_sessions
      SET status = 'CANCELLED'
      WHERE receiving_account_id = ? AND status IN ('ACTIVE', 'PROCESSING', 'QUEUED')
    `, ['00000000-0000-0000-0000-000000000002']);
    testDb.execute(`
      UPDATE payment_receiving_accounts
      SET is_slot_busy = 0, current_active_session_id = NULL
      WHERE id = ?
    `, ['00000000-0000-0000-0000-000000000002']);

    // 1. Create a payment session for ₹650.00
    const payRes = await request('/api/v1/payments', {
      method: 'POST',
      body: {
        orderId: 'VERIFY-TIER-ORD-1',
        amount: '650.00',
        autoActivate: true
      }
    });
    const paymentId = payRes.body.paymentId;

    // 2. Customer clicks Payment Done -> moves to PROCESSING
    await request(`/api/v1/checkout/${paymentId}/payment-done`, { method: 'POST' });

    // 3. Observation 1: Google Messages SMS arrives -> Level 1 (L1 Single Verification)
    const obs1 = await request('/api/v1/pollers/events', {
      method: 'POST',
      body: {
        source: 'GOOGLE_MESSAGES',
        receivingAccountId: '00000000-0000-0000-0000-000000000002',
        amount: '650.00',
        utr: 'UTR-TIER-001',
        observedAt: new Date().toISOString()
      }
    });

    assert.equal(obs1.status, 200);
    assert.equal(obs1.body.attribution.attributed, true);
    assert.equal(obs1.body.attribution.verificationLevel, 1);
    assert.ok(obs1.body.attribution.verificationTag.includes('Single Verification') || obs1.body.attribution.verificationTag.includes('SMS'));

    // Check payment status: must be SUCCESS with Level 1
    const checkL1 = await request(`/api/v1/payments/${paymentId}`);
    assert.equal(checkL1.body.status, 'SUCCESS');
    assert.equal(checkL1.body.verificationLevel, 1);
    assert.deepEqual(checkL1.body.verificationSources, ['GOOGLE_MESSAGES']);

    // 4. Observation 2: Gmail arrives 2 seconds later -> Upgrades to Level 2 (Dual Verification: SMS + Gmail)
    const obs2 = await request('/api/v1/pollers/events', {
      method: 'POST',
      body: {
        source: 'GMAIL',
        receivingAccountId: '00000000-0000-0000-0000-000000000002',
        amount: '650.00',
        utr: 'UTR-TIER-001',
        observedAt: new Date().toISOString()
      }
    });

    assert.equal(obs2.status, 200);
    assert.equal(obs2.body.attribution.verificationLevel, 2);
    assert.ok(obs2.body.attribution.verificationTag.includes('Dual Verification'));

    const checkL2 = await request(`/api/v1/payments/${paymentId}`);
    assert.equal(checkL2.body.verificationLevel, 2);
    assert.ok(checkL2.body.verificationSources.includes('GOOGLE_MESSAGES'));
    assert.ok(checkL2.body.verificationSources.includes('GMAIL'));

    // Final verification from Admin API: Level 2 Dual Standard
    const adminCheck = await request('/api/v1/admin/payments');
    const pRecord = adminCheck.body.payments.find(p => p.id === paymentId);
    assert.ok(pRecord);
    assert.equal(pRecord.verificationLevel, 2);
    assert.equal(pRecord.verificationSources.length, 2);
  });

  test('Merchant webhook URL & secret persistence and HMAC-SHA256 signed event delivery', async () => {
    // 1. Start an ephemeral mock webhook receiver
    let receivedPayload = null;
    let receivedHeaders = null;
    let webhookResolve;
    const webhookReceivedPromise = new Promise(resolve => {
      webhookResolve = resolve;
    });

    const mockReceiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        receivedHeaders = req.headers;
        receivedPayload = body;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ received: true }));
        webhookResolve();
      });
    });

    await new Promise(resolve => mockReceiver.listen(0, resolve));
    const receiverPort = mockReceiver.address().port;
    const receiverUrl = `http://localhost:${receiverPort}/api/webhook`;

    try {
      // 2. Persist custom webhook URL and secret via admin API
      const customSecret = 'sec_wh_supersecret_key_778899';
      const updateRes = await request('/api/v1/admin/merchant-settings', {
        method: 'POST',
        body: {
          webhookUrl: receiverUrl,
          webhookSecret: customSecret
        }
      });

      assert.equal(updateRes.status, 200);
      assert.equal(updateRes.body.webhookUrl, receiverUrl);
      assert.equal(updateRes.body.webhookSecret, customSecret);

      // 3. Read back via GET /api/v1/admin/merchant-settings
      const getMerchantRes = await request('/api/v1/admin/merchant-settings');
      assert.equal(getMerchantRes.status, 200);
      assert.equal(getMerchantRes.body.webhookUrl, receiverUrl);
      assert.equal(getMerchantRes.body.webhookSecret, customSecret);

      // 4. Also read back via GET /api/v1/admin/all-settings
      const getAllRes = await request('/api/v1/admin/all-settings');
      assert.equal(getAllRes.status, 200);
      assert.equal(getAllRes.body.webhookUrl, receiverUrl);
      assert.equal(getAllRes.body.webhookSecret, customSecret);

      // 5. Create a payment session
      const createRes = await request('/api/v1/payments', {
        method: 'POST',
        body: {
          orderId: 'WEBHOOK-TEST-ORD-1',
          amount: '450.00',
          autoActivate: true
        }
      });
      assert.equal(createRes.status, 201);
      const paymentId = createRes.body.paymentId;

      // 6. Complete payment via counter confirmation to trigger PAYMENT.SUCCESS
      const confirmRes = await request('/api/v1/admin/counter-confirm', {
        method: 'POST',
        body: {
          paymentId,
          operatorId: 'admin_wh_tester'
        }
      });
      assert.equal(confirmRes.status, 200);
      assert.equal(confirmRes.body.confirmed, true);

      // 7. Wait for webhook delivery to arrive at mockReceiver
      await Promise.race([
        webhookReceivedPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Webhook delivery timed out')), 5000))
      ]);

      assert.ok(receivedPayload);
      assert.ok(receivedHeaders);

      // 8. Verify delivery headers
      assert.equal(receivedHeaders['x-gateway-event'], 'SUCCESS');
      assert.ok(receivedHeaders['x-gateway-signature'].startsWith('sha256='));
      assert.ok(receivedHeaders['x-gateway-delivery-id']);
      assert.ok(receivedHeaders['x-gateway-timestamp']);

      // 9. Verify payload contents
      const parsedBody = JSON.parse(receivedPayload);
      assert.equal(parsedBody.event, 'SUCCESS');
      assert.equal(parsedBody.paymentId, paymentId);
      assert.equal(parsedBody.orderId, 'WEBHOOK-TEST-ORD-1');
      assert.equal(parsedBody.amount, '450.00');

      // 10. Cryptographically verify signature using the custom secret
      const sig = receivedHeaders['x-gateway-signature'].replace('sha256=', '');
      const validSig = verifyHmac(receivedPayload, customSecret, sig);
      assert.equal(validSig, true);

      // Verify wrong secret fails
      const invalidSig = verifyHmac(receivedPayload, 'wrong_secret_123', sig);
      assert.equal(invalidSig, false);

      // 11. Test non-destructive update: update only businessName and verify webhook config is preserved!
      const partialUpdate = await request('/api/v1/admin/merchant-settings', {
        method: 'POST',
        body: {
          businessName: 'Preserved Store LLC'
        }
      });
      assert.equal(partialUpdate.status, 200);
      assert.equal(partialUpdate.body.businessName, 'Preserved Store LLC');
      assert.equal(partialUpdate.body.webhookUrl, receiverUrl);
      assert.equal(partialUpdate.body.webhookSecret, customSecret);

    } finally {
      await new Promise(cb => mockReceiver.close(cb));
    }
  });

  test('Auto-detection in ACTIVE state without Payment Done click: immediate SUCCESS, L1 to L2 upgrade, exactly 1 webhook', async () => {
    // 1. Clean slot and queue
    testDb.execute(`
      UPDATE payment_sessions
      SET status = 'CANCELLED'
      WHERE receiving_account_id = ? AND status IN ('ACTIVE', 'PROCESSING', 'QUEUED')
    `, ['00000000-0000-0000-0000-000000000002']);
    testDb.execute(`
      UPDATE payment_receiving_accounts
      SET is_slot_busy = 0, current_active_session_id = NULL
      WHERE id = ?
    `, ['00000000-0000-0000-0000-000000000002']);

    // 2. Setup mock receiver tracking webhook count
    let webhookDeliveries = [];
    const mockReceiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        webhookDeliveries.push({ headers: req.headers, body: JSON.parse(body || '{}') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ received: true }));
      });
    });

    await new Promise(resolve => mockReceiver.listen(0, resolve));
    const receiverPort = mockReceiver.address().port;
    const receiverUrl = `http://localhost:${receiverPort}/autodetect-webhook`;

    try {
      // 3. Configure webhook URL
      await request('/api/v1/admin/merchant-settings', {
        method: 'POST',
        body: {
          webhookUrl: receiverUrl,
          webhookSecret: 'secret_autodetect_test_9988'
        }
      });

      // 4. Create payment session in ACTIVE state (customer scanning QR, did NOT click Payment Done)
      const payRes = await request('/api/v1/payments', {
        method: 'POST',
        body: {
          orderId: 'AUTODETECT-ORD-777',
          amount: '320.00',
          autoActivate: true
        }
      });
      assert.equal(payRes.status, 201);
      assert.equal(payRes.body.status, PaymentStatus.ACTIVE);
      const paymentId = payRes.body.paymentId;

      // Ensure customer is in ACTIVE state, not PROCESSING
      const checkBefore = await request(`/api/v1/payments/${paymentId}`);
      assert.equal(checkBefore.body.status, PaymentStatus.ACTIVE);

      // 5. Channel 1: Google Messages SMS arrives while user is on QR screen (NO manual button click!)
      const obs1 = await request('/api/v1/pollers/events', {
        method: 'POST',
        body: {
          source: 'GOOGLE_MESSAGES',
          receivingAccountId: '00000000-0000-0000-0000-000000000002',
          amount: '320.00',
          utr: 'UTR-NOCLICK-999',
          observedAt: new Date().toISOString()
        }
      });
      assert.equal(obs1.status, 200);
      assert.equal(obs1.body.attribution.attributed, true);
      assert.equal(obs1.body.attribution.verificationLevel, 1);

      // Payment MUST be immediately SUCCESS for customer
      const checkAfterObs1 = await request(`/api/v1/payments/${paymentId}`);
      assert.equal(checkAfterObs1.body.status, 'SUCCESS');
      assert.equal(checkAfterObs1.body.verificationLevel, 1);

      // Checkout state MUST reflect SUCCESS immediately
      const stateAfterObs1 = await request(`/api/v1/checkout/${paymentId}/state`);
      assert.equal(stateAfterObs1.body.status, 'SUCCESS');

      // Wait 150ms for webhook dispatch
      await new Promise(r => setTimeout(r, 150));
      assert.equal(webhookDeliveries.length, 1);
      assert.equal(webhookDeliveries[0].body.event, 'SUCCESS');
      assert.equal(webhookDeliveries[0].body.orderId, 'AUTODETECT-ORD-777');
      assert.equal(webhookDeliveries[0].body.amount, '320.00');

      // 6. Channel 2: Gmail credit notification arrives 500ms later during verification sweep
      const obs2 = await request('/api/v1/pollers/events', {
        method: 'POST',
        body: {
          source: 'GMAIL',
          receivingAccountId: '00000000-0000-0000-0000-000000000002',
          amount: '320.00',
          utr: 'UTR-NOCLICK-999',
          observedAt: new Date().toISOString()
        }
      });
      assert.equal(obs2.status, 200);
      assert.equal(obs2.body.attribution.verificationLevel, 2);

      // Invariant: Verification level in admin upgrades to L2 (Dual Verification)
      const checkAfterObs2 = await request(`/api/v1/payments/${paymentId}`);
      assert.equal(checkAfterObs2.body.verificationLevel, 2);
      assert.deepEqual(checkAfterObs2.body.verificationSources.sort(), ['GMAIL', 'GOOGLE_MESSAGES'].sort());

      // Invariant: Second observation MUST NOT trigger duplicate webhook delivery!
      await new Promise(r => setTimeout(r, 150));
      assert.equal(webhookDeliveries.length, 1); // Exactly 1 delivery!

    } finally {
      await new Promise(cb => mockReceiver.close(cb));
    }
  });

  test('public checkout state never exposes merchant secrets stored in branding', async () => {
    const save = await request('/api/v1/admin/gmail/credentials', {
      method: 'POST',
      body: { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'TOP-SECRET-CLIENT', refreshToken: 'TOP-SECRET-REFRESH' }
    });
    assert.equal(save.status, 200);
    const pay = await request('/api/v1/payments', { method: 'POST', body: { orderId: 'BRANDING-LEAK-1', amount: '10.00' } });
    const state = await request(`/api/v1/checkout/${pay.body.paymentId}/state`);
    assert.equal(state.status, 200);
    assert.ok(state.body.branding.appName);
    const raw = JSON.stringify(state.body);
    assert.ok(!raw.includes('TOP-SECRET'), 'gmail secrets must not appear in public state');
  });

  test('customer login works from the HttpOnly cookie, only with the checkout header (CSRF guard)', async () => {
    const reg = await request('/api/v1/customer/register', {
      method: 'POST',
      headers: { 'x-forwarded-proto': 'https' },
      body: { name: 'Cookie User', email: 'cookie.user@example.com', mobileNumber: '9822233344', password: 'Password123!' }
    });
    assert.equal(reg.status, 201);
    const setCookie = reg.headers['set-cookie'][0];
    assert.match(setCookie, /^youpi_session=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=None; Secure; Partitioned$/);
    const cookie = setCookie.split(';')[0];

    const withHeader = await request('/api/v1/customer/me', { headers: { cookie, 'x-youpi-client': 'checkout' } });
    assert.equal(withHeader.status, 200);
    assert.equal(withHeader.body.customer.email, 'cookie.user@example.com');

    const withoutHeader = await request('/api/v1/customer/me', { headers: { cookie } });
    assert.equal(withoutHeader.status, 401, 'a cross-site request carrying only the cookie is not logged in');

    const pay = await request('/api/v1/payments', { method: 'POST', body: { orderId: 'COOKIE-ORD-1', amount: '15.00' } });
    const bind = await request(`/api/v1/checkout/${pay.body.paymentId}/bind-customer`, {
      method: 'POST', headers: { cookie, 'x-youpi-client': 'checkout' }, body: {}
    });
    assert.equal(bind.status, 200);
    assert.equal(bind.body.customer.email, 'cookie.user@example.com');
    const state = await request(`/api/v1/checkout/${pay.body.paymentId}/state`, { headers: { cookie, 'x-youpi-client': 'checkout' } });
    assert.equal(state.body.customer.email, 'cookie.user@example.com');

    const logout = await request('/api/v1/customer/logout', { method: 'POST', headers: { cookie, 'x-youpi-client': 'checkout', 'x-forwarded-proto': 'https' } });
    assert.match(logout.headers['set-cookie'][0], /Max-Age=0; HttpOnly; SameSite=None; Secure; Partitioned/);
    const afterLogout = await request('/api/v1/customer/me', { headers: { cookie, 'x-youpi-client': 'checkout' } });
    assert.equal(afterLogout.status, 401);
  });

  test('DELETE /api/v1/customer/me erases the customer personal data and ends their sessions', async () => {
    const reg = await request('/api/v1/customer/register', {
      method: 'POST',
      body: { name: 'Delete Me', email: 'delete.me@example.com', mobileNumber: '9811122233', password: 'Password123!' }
    });
    assert.equal(reg.status, 201);
    const auth = { authorization: `Bearer ${reg.body.token}` };

    const anonymous = await request('/api/v1/customer/me', { method: 'DELETE' });
    assert.equal(anonymous.status, 401);

    const del = await request('/api/v1/customer/me', { method: 'DELETE', headers: auth });
    assert.equal(del.status, 200);
    assert.match(del.headers['set-cookie'][0], /Max-Age=0/);

    const row = testDb.queryOne('SELECT * FROM customers WHERE id = ?', [reg.body.customerId]);
    assert.equal(row.name, 'Deleted customer');
    assert.equal(row.status, 'DELETED');
    assert.equal(row.password_hash, null);
    assert.ok(!row.email.includes('delete.me'));
    assert.ok(!row.mobile_number.includes('9811122233'));
    const sessions = testDb.queryOne('SELECT COUNT(*) AS c FROM customer_sessions WHERE customer_id = ?', [reg.body.customerId]);
    assert.equal(sessions.c, 0);
    const audit = testDb.query('SELECT details FROM audit_logs WHERE entity_id = ?', [reg.body.customerId]);
    assert.ok(audit.every(a => !a.details.includes('delete.me') && !a.details.includes('9811122233')));

    const me = await request('/api/v1/customer/me', { headers: auth });
    assert.equal(me.status, 401);
    const login = await request('/api/v1/customer/login', { method: 'POST', body: { identifier: 'delete.me@example.com', password: 'Password123!' } });
    assert.equal(login.status, 401);
    const reRegister = await request('/api/v1/customer/register', {
      method: 'POST',
      body: { name: 'Back Again', email: 'delete.me@example.com', mobileNumber: '9811122233', password: 'Password123!' }
    });
    assert.equal(reRegister.status, 201, 'freed email and mobile can sign up again');
  });

  test('POST /api/v1/pollers/events refuses observations without the observer service token', async () => {
    const res = await request('/api/v1/pollers/events', {
      method: 'POST',
      headers: { authorization: '' },
      body: { source: 'SMS', receivingAccountId: '00000000-0000-0000-0000-000000000002', rawText: 'Rs 10.00 credited UPI Ref 123456789012' }
    });
    assert.equal(res.status, 401);
  });

  describe('Pre-deploy hardening', () => {
    async function withEnv(vars, fn) {
      const saved = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
      Object.assign(process.env, vars);
      try {
        return await fn();
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    }

    test('customer login allows 5 attempts per minute per IP, then 429', () => withEnv({ YOUPI_ENFORCE_RATE_LIMITS: '1' }, async () => {
      const attempt = ip => request('/api/v1/customer/login', {
        method: 'POST', headers: { 'x-forwarded-for': ip }, body: { identifier: 'nobody@example.com', password: 'wrong-password' }
      });
      for (let i = 0; i < 5; i += 1) {
        assert.equal((await attempt('203.0.113.10')).status, 401);
      }
      const blocked = await attempt('203.0.113.10');
      assert.equal(blocked.status, 429);
      assert.equal(blocked.headers['retry-after'], '60');
      assert.equal((await attempt('203.0.113.11')).status, 401, 'another IP is not affected');
    }));

    test('OTP verification is limited per mobile number even across IPs', () => withEnv({ YOUPI_ENFORCE_RATE_LIMITS: '1' }, async () => {
      const statuses = [];
      for (let i = 0; i < 6; i += 1) {
        const res = await request('/api/v1/customer/verify-otp', {
          method: 'POST', headers: { 'x-forwarded-for': `198.51.100.${i}` }, body: { mobileNumber: '9833344455', otp: '000000' }
        });
        statuses.push(res.status);
      }
      assert.deepEqual(statuses, [400, 400, 400, 400, 400, 429]);
    }));

    test('every response carries the security headers', async () => {
      for (const path of ['/health', '/api/v1/admin/session']) {
        const res = await request(path, { headers: { authorization: '' } });
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.equal(res.headers['x-frame-options'], 'DENY');
        assert.equal(res.headers['strict-transport-security'], 'max-age=31536000');
        assert.match(res.headers['content-security-policy'], /script-src 'self'/);
        assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/);
      }
    });

    test('CORS reflects only origins listed in ALLOWED_ORIGINS', () => withEnv({ ALLOWED_ORIGINS: 'https://shop.example.com' }, async () => {
      const allowed = await request('/health', { headers: { origin: 'https://shop.example.com' } });
      assert.equal(allowed.headers['access-control-allow-origin'], 'https://shop.example.com');
      assert.equal(allowed.headers.vary, 'Origin');
      const other = await request('/health', { headers: { origin: 'https://evil.example' } });
      assert.equal(other.headers['access-control-allow-origin'], undefined);
      assert.equal(other.headers['access-control-allow-credentials'], undefined);
    }));
  });

  describe('Deep security audit fixes', () => {
    const noAuth = { authorization: '' };

    test('payment creation rejects markup order ids, javascript: return URLs, unknown methods and foreign customerIds', async () => {
      const bad = [
        { orderId: '<img src=x onerror=alert(1)>', amount: '10.00' },
        { orderId: 'OK-1', amount: '10.00', returnUrl: 'javascript:alert(1)' },
        { orderId: 'OK-2', amount: '10.00', method: '<b>FREE</b>' }
      ];
      for (const body of bad) {
        const res = await request('/api/v1/payments', { method: 'POST', body });
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      const foreign = await request('/api/v1/payments', { method: 'POST', body: { orderId: 'OK-3', amount: '10.00', customerId: '00000000-0000-0000-0000-000000000002' } });
      assert.equal(foreign.status, 401, 'a customerId without that customer\'s login is refused');
    });

    test('device lookups and the live payment list need admin or observer credentials', async () => {
      for (const path of ['/api/v1/devices/any-id', '/api/v1/devices/customer/any-id', '/api/v1/pollers/active-window']) {
        const res = await request(path, { headers: noAuth });
        assert.equal(res.status, 401, path);
      }
      const asObserver = await request('/api/v1/pollers/active-window', { headers: { authorization: `Bearer ${signAdminSession('service:test')}` } });
      assert.equal(asObserver.status, 200);
    });

    test('Android observations without a signature are refused even for a real device id', async () => {
      testDb.execute(`INSERT INTO android_devices (id, merchant_id, device_name, device_model, signing_key_hash, is_active, last_heartbeat_at, created_at)
        VALUES ('dev-unsigned-test', '00000000-0000-0000-0000-000000000001', 'Test', 'Pixel', 'key', 1, datetime('now'), datetime('now'))`);
      const res = await request('/api/v1/pollers/android/events', {
        method: 'POST',
        headers: { 'x-device-id': 'dev-unsigned-test' },
        body: { body: 'Rs 10.00 credited to your account via UPI Ref 123456789012' }
      });
      assert.equal(res.status, 401);
    });

    test('customer names with markup are refused at sign-up', async () => {
      const res = await request('/api/v1/customer/register', {
        method: 'POST',
        body: { name: '<img src=x onerror=alert(1)>', email: 'xss.name@example.com', mobileNumber: '9855566677', password: 'Password123!' }
      });
      assert.equal(res.status, 400);
    });
  });

  describe('Attacker pass fixes', () => {
    async function customer(mobile) {
      const reg = await request('/api/v1/customer/register', {
        method: 'POST', body: { name: `User ${mobile}`, email: `u${mobile}@example.com`, mobileNumber: mobile, password: 'Password123!' }
      });
      return reg.body.token;
    }

    test("another customer cannot cancel, expire or switch someone's bound payment", async () => {
      const owner = await customer('9866600011');
      const attacker = await customer('9866600022');
      const pay = await request('/api/v1/payments', { method: 'POST', body: { orderId: 'OWNED-1', amount: '20.00' } });
      const pid = pay.body.paymentId;
      await request(`/api/v1/checkout/${pid}/bind-customer`, { method: 'POST', body: { token: owner } });
      for (const action of ['cancel', 'expire', 'select-method', 'confirm-cod']) {
        const res = await request(`/api/v1/checkout/${pid}/${action}`, { method: 'POST', headers: { authorization: `Bearer ${attacker}` }, body: { method: 'COD' } });
        assert.equal(res.status, 403, action);
        const anon = await request(`/api/v1/checkout/${pid}/${action}`, { method: 'POST', body: { method: 'COD' } });
        assert.equal(anon.status, 401, `${action} anonymous`);
      }
      const ownCancel = await request(`/api/v1/checkout/${pid}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${owner}` } });
      assert.equal(ownCancel.status, 200);
    });

    test('observer service tokens cannot use the admin API', async () => {
      const res = await request('/api/v1/admin/all-settings', { headers: { authorization: `Bearer ${signAdminSession('service:gmail-observer')}` } });
      assert.equal(res.status, 403);
      const allowed = await request('/api/v1/admin/gmail/credentials', { headers: { authorization: `Bearer ${signAdminSession('service:gmail-observer')}` } });
      assert.equal(allowed.status, 200);
    });

    test('payment creation is capped: size, amount and rate', async () => {
      const big = await request('/api/v1/payments', { method: 'POST', body: { orderId: 'CAP-1', amount: '1.00', metadata: { blob: 'x'.repeat(9000) } } });
      assert.equal(big.status, 400);
      const huge = await request('/api/v1/payments', { method: 'POST', body: { orderId: 'CAP-2', amount: '99999999999999999999.99' } });
      assert.equal(huge.status, 400);
      const email = await request('/api/v1/customer/register', { method: 'POST', body: { name: 'Ok', email: '"<svg/onload=alert(1)>"@example.com', mobileNumber: '9866600033', password: 'Password123!' } });
      assert.equal(email.status, 400);

      const saved = process.env.YOUPI_ENFORCE_RATE_LIMITS;
      process.env.YOUPI_ENFORCE_RATE_LIMITS = '1';
      try {
        const statuses = [];
        for (let i = 0; i < 61; i += 1) {
          const res = await request('/api/v1/payments', { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.77' }, body: { orderId: `RATE-${i}`, amount: '1.00' } });
          statuses.push(res.status);
        }
        assert.equal(statuses.at(-1), 429);
        assert.ok(statuses.slice(0, 60).every(code => code === 201 || code === 200));
      } finally {
        if (saved === undefined) delete process.env.YOUPI_ENFORCE_RATE_LIMITS; else process.env.YOUPI_ENFORCE_RATE_LIMITS = saved;
      }
    });
  });

  describe('Admin authentication', () => {
    const anonymous = { authorization: '' };
    const protectedRoutes = [
      ['GET', '/api/v1/admin/all-settings'],
      ['GET', '/api/v1/admin/merchant-settings'],
      ['GET', '/api/v1/admin/sms-gateway/pair-qr'],
      ['GET', '/api/v1/admin/stream'],
      ['GET', '/api/v1/admin/session'],
      ['POST', '/api/v1/admin/upi-accounts'],
      ['POST', '/api/v1/admin/merchant-settings'],
      ['DELETE', '/api/v1/admin/sms-gateway/devices/any']
    ];

    for (const [method, path] of protectedRoutes) {
      test(`${method} ${path} returns 401 without a session and sends no wildcard CORS`, async () => {
        const res = await request(path, { method, headers: anonymous });
        assert.equal(res.status, 401);
        assert.equal(res.headers['access-control-allow-origin'], undefined);
      });
    }

    test('forged, expired and tampered tokens are rejected', async () => {
      const valid = signAdminSession('admin@test.local');
      const [payload, sig] = valid.split('.');
      const forgedPayload = Buffer.from(JSON.stringify({ sub: 'evil', exp: Date.now() + 60000 })).toString('base64url');
      const badTokens = [
        signAdminSession('admin@test.local', -1000),
        `${forgedPayload}.${sig}`,
        `${payload}.${'0'.repeat(64)}`,
        'not-a-token'
      ];
      for (const token of badTokens) {
        const viaBearer = await request('/api/v1/admin/all-settings', { headers: { authorization: `Bearer ${token}` } });
        assert.equal(viaBearer.status, 401);
        const viaCookie = await request('/api/v1/admin/all-settings', { headers: { ...anonymous, cookie: `${ADMIN_SESSION_COOKIE}=${token}` } });
        assert.equal(viaCookie.status, 401);
      }
    });

    test('login rejects a wrong password or email', async () => {
      const wrongPassword = await request('/api/v1/admin/login', { method: 'POST', headers: anonymous, body: { email: 'admin@test.local', password: 'nope' } });
      assert.equal(wrongPassword.status, 401);
      assert.equal(wrongPassword.headers['set-cookie'], undefined);
      const wrongEmail = await request('/api/v1/admin/login', { method: 'POST', headers: anonymous, body: { email: 'other@test.local', password: 'correct horse battery' } });
      assert.equal(wrongEmail.status, 401);
    });

    test('login sets an HttpOnly session cookie that unlocks admin routes; logout clears it', async () => {
      const login = await request('/api/v1/admin/login', { method: 'POST', headers: anonymous, body: { email: 'Admin@Test.local', password: 'correct horse battery' } });
      assert.equal(login.status, 200);
      const setCookie = login.headers['set-cookie'][0];
      assert.match(setCookie, new RegExp(`^${ADMIN_SESSION_COOKIE}=[^;]+; HttpOnly; SameSite=Lax; Path=/`));
      const cookie = setCookie.split(';')[0];

      const session = await request('/api/v1/admin/session', { headers: { ...anonymous, cookie } });
      assert.equal(session.status, 200);
      assert.equal(session.body.email, 'admin@test.local');
      const settings = await request('/api/v1/admin/all-settings', { headers: { ...anonymous, cookie } });
      assert.equal(settings.status, 200);

      const logout = await request('/api/v1/admin/logout', { method: 'POST', headers: { ...anonymous, cookie } });
      assert.equal(logout.status, 200);
      assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
      const replay = await request('/api/v1/admin/all-settings', { headers: { ...anonymous, cookie } });
      assert.equal(replay.status, 401, 'a copied cookie stops working after logout');
    });

    test('public routes keep wildcard CORS in development when ALLOWED_ORIGINS is unset', async () => {
      const saved = process.env.ALLOWED_ORIGINS;
      delete process.env.ALLOWED_ORIGINS;
      const res = await request('/health', { headers: anonymous });
      if (saved !== undefined) process.env.ALLOWED_ORIGINS = saved;
      assert.equal(res.headers['access-control-allow-origin'], '*');
    });
  });
});
