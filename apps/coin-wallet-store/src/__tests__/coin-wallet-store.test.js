import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Database } from '@youpi/db';
import { startServer as startPaymentApi } from '../../../payment-api/src/index.js';
import { startCoinWalletStore } from '../index.js';
import { generateHmac } from '@youpi/common';

describe('Coin Top-Up Wallet Demo Store Integration Tests', () => {
  let apiInstance;
  let storeInstance;
  let storeBaseUrl;
  let testDb;
  const storeSecret = 'wallet_store_secret_9988';

  before(async () => {
    testDb = new Database({ inMemory: true });
    apiInstance = await startPaymentApi(6193, testDb);

    // Update demo merchant with our store webhook secret
    testDb.execute('UPDATE merchants SET webhook_secret = ?, webhook_url = ? WHERE id = ?', [
      storeSecret,
      'http://localhost:5099/api/webhook',
      '00000000-0000-0000-0000-000000000001'
    ]);

    storeInstance = await startCoinWalletStore(5099, {
      gatewayApiUrl: `http://localhost:${apiInstance.port}`,
      merchantId: '00000000-0000-0000-0000-000000000001',
      webhookSecret: storeSecret
    });

    storeBaseUrl = `http://localhost:${storeInstance.port}`;
  });

  after(async () => {
    await storeInstance.close();
    await apiInstance.close();
    testDb.close();
  });

  function request(path, options = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, storeBaseUrl);
      const req = http.request(url, {
        method: options.method || 'GET',
        headers: options.headers || {}
      }, res => {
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

  test('GET /health returns UP and initial balance', async () => {
    const res = await request('/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'UP');
    assert.equal(res.body.coins, 50);
  });

  test('GET / renders YOUPI Store product page with gateway showcase and demo checkout', async () => {
    const res = await request('/');
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Self-Hosted UPI Payment Gateway'));
    assert.ok(res.body.includes('₹1.00'));
    assert.ok(res.body.includes('/assets/gateway_pc_checkout.png'));
  });

  test('POST /api/checkout initiates payment gateway session and returns checkoutUrl', async () => {
    const checkoutRes = await request('/api/checkout', {
      method: 'POST',
      body: {
        packName: 'Gamer Pack',
        coins: 550,
        price: 449.00,
        phoneNumber: '9876543210',
        gamerTag: 'ViperX'
      }
    });

    assert.equal(checkoutRes.status, 200);
    assert.ok(checkoutRes.body.orderId.startsWith('COIN-ORD-'));
    assert.ok(checkoutRes.body.paymentId);
    assert.ok(checkoutRes.body.checkoutUrl.includes('/checkout/'));
  });

  async function createOrder(price, extra = {}) {
    const res = await request('/api/checkout', { method: 'POST', body: { packName: 'Gamer Pack', price, ...extra } });
    assert.equal(res.status, 200);
    return res.body;
  }

  function signedWebhook(payloadObj) {
    const payloadString = JSON.stringify(payloadObj);
    return request('/api/webhook', {
      method: 'POST',
      headers: { 'X-Gateway-Signature': `sha256=${generateHmac(payloadString, storeSecret)}` },
      body: payloadString
    });
  }

  test('POST /api/webhook credits a paid order with the coins the store priced', async () => {
    const initialCoins = storeInstance.server.walletCoins;
    const order = await createOrder(449.00);

    const hookRes = await signedWebhook({
      event: 'SUCCESS', paymentId: order.paymentId, orderId: order.orderId,
      amount: '449.00', amountPaise: 44900, currency: 'INR', method: 'UPI', metadata: { coins: 999999 }
    });

    assert.equal(hookRes.status, 200);
    assert.equal(hookRes.body.credited, true);
    assert.equal(storeInstance.server.walletCoins, initialCoins + 449, 'coins come from the store price, not metadata');
    const balanceRes = await request('/api/wallet-balance');
    assert.equal(balanceRes.body.history[0].orderId, order.orderId);
  });

  test('client-sent coins are ignored: paying ₹1 never buys more than 1 coin', async () => {
    const initialCoins = storeInstance.server.walletCoins;
    const order = await createOrder(1.00, { coins: 1000000 });
    await signedWebhook({ event: 'SUCCESS', paymentId: order.paymentId, orderId: order.orderId, amountPaise: 100, method: 'UPI' });
    assert.equal(storeInstance.server.walletCoins, initialCoins + 1);
  });

  test('webhooks for unknown orders, short payments or COD never credit coins', async () => {
    const initialCoins = storeInstance.server.walletCoins;
    const unknown = await signedWebhook({ event: 'SUCCESS', orderId: 'COIN-ORD-FORGED', amountPaise: 100000, method: 'UPI' });
    assert.equal(unknown.body.credited, false);
    assert.equal(unknown.body.reason, 'UNKNOWN_ORDER');

    const order = await createOrder(500.00);
    const short = await signedWebhook({ event: 'SUCCESS', orderId: order.orderId, amountPaise: 100, method: 'UPI' });
    assert.equal(short.body.reason, 'NOT_PAID');
    const cod = await signedWebhook({ event: 'SUCCESS', orderId: order.orderId, amountPaise: 50000, method: 'COD' });
    assert.equal(cod.body.reason, 'NOT_PAID', 'cash on delivery is not payment for digital coins');
    assert.equal(storeInstance.server.walletCoins, initialCoins);
  });

  test('POST /api/verify-payment credits nothing until the gateway reports the order paid', async () => {
    const initialCoins = storeInstance.server.walletCoins;
    const forged = await request('/api/verify-payment', { method: 'POST', body: { orderId: 'x', coins: 99999 } });
    assert.equal(forged.status, 404);

    const order = await createOrder(300.00);
    const unpaid = await request('/api/verify-payment', { method: 'POST', body: { orderId: order.orderId, coins: 99999 } });
    assert.equal(unpaid.status, 402);
    assert.equal(unpaid.body.success, false);
    assert.equal(storeInstance.server.walletCoins, initialCoins);
  });

  test('POST /api/webhook rejects fraudulent signature', async () => {
    const payloadString = JSON.stringify({ event: 'SUCCESS', orderId: 'FAKE' });
    const hookRes = await request('/api/webhook', {
      method: 'POST',
      headers: {
        'X-Gateway-Signature': 'sha256=invalid_fake_signature_hash'
      },
      body: payloadString
    });

    assert.equal(hookRes.status, 400);
    assert.ok(hookRes.body.error.includes('signature mismatch'));
  });

  test('GET /wallet renders wallet page with updated balance', async () => {
    const res = await request('/wallet?orderId=COIN-ORD-555');
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Customer Account') || res.body.includes('YOUPI Store'));
    assert.ok(res.body.includes('Top-Up Successful!'));
    assert.ok(res.body.includes('Current Vault Balance'));
  });

  test('custom top-up: initiates custom amount payment and credits calculated coins on webhook', async () => {
    const initialCoins = storeInstance.server.walletCoins;
    const customAmount = 250.00;
    const customCoins = 250; // 1 rs = 1 coin

    const checkoutRes = await request('/api/checkout', {
      method: 'POST',
      body: {
        packName: 'Custom Top-Up',
        coins: customCoins,
        price: customAmount,
        phoneNumber: '9876543210',
        gamerTag: 'CustomGamer'
      }
    });

    assert.equal(checkoutRes.status, 200);
    assert.ok(checkoutRes.body.checkoutUrl);
    const orderId = checkoutRes.body.orderId;

    // Simulate signed webhook receipt
    const payloadObj = {
      event: 'SUCCESS',
      paymentId: checkoutRes.body.paymentId,
      orderId,
      amount: '250.00',
      amountPaise: 25000,
      currency: 'INR',
      method: 'UPI',
      metadata: {
        coins: customCoins,
        packName: 'Custom Top-Up'
      }
    };

    const payloadString = JSON.stringify(payloadObj);
    const signature = generateHmac(payloadString, storeSecret);

    const hookRes = await request('/api/webhook', {
      method: 'POST',
      headers: { 'X-Gateway-Signature': `sha256=${signature}` },
      body: payloadString
    });

    assert.equal(hookRes.status, 200);
    assert.equal(storeInstance.server.walletCoins, initialCoins + customCoins);
  });

  test('minimum amount: allows exactly ₹1.00 top-up and credits 1 coin', async () => {
    const initialCoins = storeInstance.server.walletCoins;

    const checkoutRes = await request('/api/checkout', {
      method: 'POST',
      body: {
        packName: 'Micro Top-Up',
        coins: 1,
        price: 1.00,
        phoneNumber: '9876543210'
      }
    });

    assert.equal(checkoutRes.status, 200);
    const orderId = checkoutRes.body.orderId;

    const payloadObj = {
      event: 'SUCCESS',
      paymentId: checkoutRes.body.paymentId,
      orderId,
      amount: '1.00',
      amountPaise: 100,
      currency: 'INR',
      method: 'UPI',
      metadata: { coins: 1, packName: 'Micro Top-Up' }
    };
    const payloadString = JSON.stringify(payloadObj);
    const signature = generateHmac(payloadString, storeSecret);

    const hookRes = await request('/api/webhook', {
      method: 'POST',
      headers: { 'X-Gateway-Signature': `sha256=${signature}` },
      body: payloadString
    });

    assert.equal(hookRes.status, 200);
    assert.equal(storeInstance.server.walletCoins, initialCoins + 1);
  });

  test('minimum amount: rejects top-up of less than ₹1.00', async () => {
    const checkoutRes = await request('/api/checkout', {
      method: 'POST',
      body: {
        packName: 'Zero Top-Up',
        coins: 0,
        price: 0.50
      }
    });

    assert.equal(checkoutRes.status, 400);
    assert.ok(checkoutRes.body.error.includes('Minimum top-up amount is ₹1.00'));
  });

  test('GET /order-failed renders failed order page with deep link to support', async () => {
    const res = await request('/order-failed?orderId=COIN-ORD-999&reason=FAILED&paymentId=pay_fail_123');
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Payment Unsuccessful'));
    assert.ok(res.body.includes('COIN-ORD-999'));
    assert.ok(res.body.includes('Contact Payment Support'));
    assert.ok(res.body.includes('Try Again'));
  });

  test('POST /api/verify-payment credits a gateway-confirmed order once', async () => {
    const initialCoins = storeInstance.server.walletCoins;
    const order = await createOrder(100.00);
    // The gateway verified the UPI payment (normally done by the bank-SMS observers).
    testDb.execute("UPDATE payment_sessions SET status = 'SUCCESS', method = 'UPI' WHERE id = ?", [order.paymentId]);

    const verifyRes = await request('/api/verify-payment', { method: 'POST', body: { orderId: order.orderId, coins: 99999 } });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.body.success, true);
    assert.equal(verifyRes.body.credited, 100);
    assert.equal(storeInstance.server.walletCoins, initialCoins + 100);

    const dupRes = await request('/api/verify-payment', { method: 'POST', body: { orderId: order.orderId } });
    assert.equal(dupRes.status, 200);
    assert.equal(dupRes.body.credited, 0);
    assert.equal(storeInstance.server.walletCoins, initialCoins + 100, 'a second call never credits again');
  });

  test('GET /order-success renders verified payment page with parameters', async () => {
    const res = await request('/order-success?order_id=ORD-SUCC-123&amount=499.00&utr=998877665544&mode=UPI');
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Payment Successful!'));
    assert.ok(res.body.includes('ORD-SUCC-123'));
    assert.ok(res.body.includes('499.00'));
    assert.ok(res.body.includes('998877665544'));
    assert.ok(res.body.includes('VERIFIED BY YOUPI PG'));
  });

  test('GET /order-suspicious renders held for review security notice', async () => {
    const res = await request('/order-suspicious?order_id=ORD-SUSP-456');
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Payment Under Review'));
    assert.ok(res.body.includes('ORD-SUSP-456'));
    assert.ok(res.body.includes('SECURITY NOTICE'));
  });

  test('GET /order-expired renders expired session notice', async () => {
    const res = await request('/order-expired?order_id=ORD-EXP-789');
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Payment Session Expired'));
    assert.ok(res.body.includes('ORD-EXP-789'));
  });

  test('GET /order-cancelled renders cancelled session notice', async () => {
    const res = await request('/order-cancelled?order_id=ORD-CAN-000');
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Payment Cancelled'));
    assert.ok(res.body.includes('ORD-CAN-000'));
  });

  test('GET /youpi.js is served with CORS for universal frontend integration', async () => {
    const res = await request('/youpi.js');
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('YoupiCheckout'));
    assert.ok(res.body.includes('data-youpi-pay'));
  });

  test('Reverse proxy: proxies /api/v1/* requests to payment API directly', async () => {
    const res = await request('/api/v1/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'UP');
  });

  test('Reverse proxy: /checkout/* does not return 404 Route Not Found', async () => {
    const res = await request('/checkout/some-session-id');
    // It should either return 200/502 (if portal not up on that test port), but NEVER 404 "Route Not Found"
    assert.notEqual(res.body, 'Route Not Found');
  });
});
