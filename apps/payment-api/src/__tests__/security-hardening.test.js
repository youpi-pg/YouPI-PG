import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '@youpi/db';
import { startServer as startPaymentApi } from '../index.js';
import { TEST_ADMIN_TOKEN } from '../../../../scripts/test-support.js';

const MERCHANT_ID = '00000000-0000-0000-0000-000000000001';

describe('Security hardening (audit log, rate limit, checkout ownership, input limits)', () => {
  let api;
  let baseUrl;
  let db;
  let ctx;

  const call = (path, { method = 'GET', headers = {}, body } = {}) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  const admin = { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` };
  const auditText = () => db.query('SELECT details FROM audit_logs').map(r => r.details || '').join('\n');

  before(async () => {
    process.env.NODE_ENV = 'test';
    db = new Database({ inMemory: true });
    api = await startPaymentApi(6231, db);
    baseUrl = `http://localhost:${api.port}`;
    ctx = api.app.context;
  });

  after(async () => {
    await api.close();
    db.close();
  });

  describe('audit log', () => {
    const SECRETS = ['AUDIT-CLIENT-SECRET', 'AUDIT-REFRESH-TOKEN', 'AUDITTUNNELTOKEN0123456789'];

    before(() => {
      const merchant = ctx.merchantRepo.findById(MERCHANT_ID);
      ctx.merchantRepo.update(MERCHANT_ID, {
        branding: {
          ...merchant.branding,
          gmailConfig: { clientId: 'cid', clientSecret: SECRETS[0], refreshToken: SECRETS[1] },
          cloudflareTunnelCommand: `cloudflared tunnel run --token ${SECRETS[2]}`
        }
      });
    });

    test('settings saves record changed field names, never secret values', async () => {
      const merchantKey = ctx.merchantRepo.rotateApiKey(MERCHANT_ID).merchantKey;
      for (const path of ['/api/v1/admin/merchant-settings', '/api/v1/admin/all-settings']) {
        const res = await call(path, { method: 'POST', headers: admin, body: { merchantId: MERCHANT_ID, businessName: 'Audit Shop', branding: { appName: 'Audit Shop' } } });
        assert.equal(res.status, 200, path);
      }
      const text = auditText();
      for (const secret of [...SECRETS, merchantKey]) assert.ok(!text.includes(secret), `audit_logs must not contain ${secret.slice(0, 12)}…`);
      assert.match(text, /appName/);
    });

    test('customer sign-up and login do not copy email or mobile into the audit log', async () => {
      const reg = await call('/api/v1/customer/register', {
        method: 'POST',
        body: { name: 'Audit Person', email: 'audit.person@example.com', mobileNumber: '9000000555', password: 'Str0ng!Passw0rd' }
      });
      assert.equal(reg.status, 201);
      const login = await call('/api/v1/customer/login', { method: 'POST', body: { identifier: '9000000555', password: 'Str0ng!Passw0rd' } });
      assert.equal(login.status, 200);
      const text = auditText();
      assert.ok(!text.includes('audit.person@example.com'));
      assert.ok(!text.includes('9000000555'));
    });
  });

  describe('checkout actions on a customer-bound session without a device binding', () => {
    const register = async (mobile, name) => {
      const res = await call('/api/v1/customer/register', {
        method: 'POST',
        body: { name, email: `${mobile}@example.com`, mobileNumber: mobile, password: 'Str0ng!Passw0rd' }
      });
      assert.equal(res.status, 201);
      return (await res.json()).token;
    };

    test('only the bound customer (or the merchant) can cancel it', async () => {
      const tokenA = await register('9000000611', 'Customer A');
      const tokenB = await register('9000000622', 'Customer B');
      const created = await call('/api/v1/payments', {
        method: 'POST',
        headers: { ...admin, 'X-Merchant-Id': MERCHANT_ID },
        body: { orderId: 'OWN-CANCEL-1', amount: '49.00' }
      });
      assert.equal(created.status, 201);
      const { paymentId } = await created.json();
      const bind = await call(`/api/v1/checkout/${paymentId}/bind-customer`, { method: 'POST', headers: { Authorization: `Bearer ${tokenB}` }, body: {} });
      assert.equal(bind.status, 200);
      assert.ok(!auditText().includes('9000000622'), 'bind-customer audit must not copy contact details');
      const status = () => ctx.sessionRepo.findById(paymentId).status;

      const byA = await call(`/api/v1/checkout/${paymentId}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${tokenA}` }, body: {} });
      assert.equal(byA.status, 401);
      const anonymous = await call(`/api/v1/checkout/${paymentId}/cancel`, { method: 'POST', body: {} });
      assert.equal(anonymous.status, 401);
      assert.notEqual(status(), 'CANCELLED');

      const byB = await call(`/api/v1/checkout/${paymentId}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${tokenB}` }, body: {} });
      assert.equal(byB.status, 200);
      assert.equal(status(), 'CANCELLED');
    });
  });

  describe('password login', () => {
    test('locks one account after repeated wrong passwords, without touching others', async () => {
      for (const mobile of ['9000000711', '9000000722']) {
        const res = await call('/api/v1/customer/register', {
          method: 'POST',
          body: { name: 'Login Person', email: `${mobile}@example.com`, mobileNumber: mobile, password: 'Str0ng!Passw0rd' }
        });
        assert.equal(res.status, 201);
      }
      const login = (identifier, password) => call('/api/v1/customer/login', { method: 'POST', body: { identifier, password } });

      for (let i = 0; i < 10; i++) assert.equal((await login('9000000711', `Wrong${i}!pass`)).status, 401);
      // Same account under another spelling of the number, with the right password: still locked.
      assert.equal((await login('+91 90000 00711', 'Str0ng!Passw0rd')).status, 429);
      assert.equal((await login('9000000722', 'Str0ng!Passw0rd')).status, 200);
    });

    test('a customer who signed up with OTP only gets 401, not a server error', async () => {
      ctx.customerRepo.create({ phoneNumber: '9000000733', fullName: 'Otp Only' });
      const res = await call('/api/v1/customer/login', { method: 'POST', body: { identifier: '9000000733', password: 'Anything123!' } });
      assert.equal(res.status, 401);
    });
  });

  describe('payment creation input limits', () => {
    let merchantKey;
    const create = body => call('/api/v1/payments', {
      method: 'POST',
      headers: { 'X-Merchant-Id': MERCHANT_ID, 'X-Merchant-Key': merchantKey },
      body
    });
    before(() => { merchantKey = ctx.merchantRepo.rotateApiKey(MERCHANT_ID).merchantKey; });

    test('rejects order ids outside the allowed pattern', async () => {
      assert.equal((await create({ orderId: '<img src=x onerror=alert(1)>', amount: '1.00' })).status, 400);
      assert.equal((await create({ orderId: 'A'.repeat(65), amount: '1.00' })).status, 400);
      assert.equal((await create({ orderId: { $gt: '' }, amount: '1.00' })).status, 400);
    });

    test('rejects oversized metadata', async () => {
      assert.equal((await create({ orderId: 'META-BIG-1', amount: '1.00', metadata: { blob: 'x'.repeat(9 * 1024) } })).status, 400);
    });

    test('rejects amounts above the maximum', async () => {
      assert.equal((await create({ orderId: 'AMT-BIG-1', amount: '99999999999999999999.99' })).status, 400);
      assert.equal((await create({ orderId: 'AMT-BIG-2', amount: '500000.01' })).status, 400);
    });

    test('a normal payment is still accepted', async () => {
      const res = await create({ orderId: 'shop_order-2026/11#42', amount: '500000.00', metadata: { cart: 'ok' } });
      assert.equal(res.status, 201);
    });
  });

  describe('lookups that map ids to people or payments', () => {
    test('device lookups need the device owner\'s customer token or the admin token', async () => {
      const reg = await call('/api/v1/customer/register', {
        method: 'POST',
        body: { name: 'Device Owner', email: 'device.owner@example.com', mobileNumber: '9000000811', password: 'Str0ng!Passw0rd' }
      });
      const { token, customer } = await reg.json();
      const other = await (await call('/api/v1/customer/register', {
        method: 'POST',
        body: { name: 'Other', email: 'other.person@example.com', mobileNumber: '9000000822', password: 'Str0ng!Passw0rd' }
      })).json();
      const device = await (await call('/api/v1/devices/register', { method: 'POST', body: { publicKey: 'pk-lookup-test-0001', signals: { userAgent: 'test' } } })).json();
      ctx.deviceRepo.associateCustomer(device.deviceId, customer.id);

      for (const path of [`/api/v1/devices/${device.deviceId}`, `/api/v1/devices/customer/${customer.id}`]) {
        assert.equal((await call(path)).status, 401, path);
        assert.equal((await call(path, { headers: { Authorization: `Bearer ${other.token}` } })).status, 401, path);
        assert.equal((await call(path, { headers: { Authorization: `Bearer ${token}` } })).status, 200, path);
        assert.equal((await call(path, { headers: admin })).status, 200, path);
      }
    });

    test('order-id COD lookup is for the owning merchant only', async () => {
      const created = await call('/api/v1/payments', {
        method: 'POST',
        headers: { ...admin, 'X-Merchant-Id': MERCHANT_ID },
        body: { orderId: 'LOOKUP-ORDER-1', amount: '12.00' }
      });
      assert.equal(created.status, 201);
      assert.equal((await call('/api/v1/orders/LOOKUP-ORDER-1/cod')).status, 404);
      assert.equal((await call('/api/v1/orders/LOOKUP-ORDER-1/cod', { headers: admin })).status, 200);
    });
  });

  test('responses carry HSTS (browsers apply it only over https)', async () => {
    assert.match((await call('/health')).headers.get('strict-transport-security') || '', /max-age=\d+/);
  });

  describe('rate limit', () => {
    const junk = extra => call('/api/v1/payments', {
      method: 'POST',
      headers: { 'X-Merchant-Id': MERCHANT_ID, 'X-Merchant-Key': 'mk_live_wrong', ...extra },
      body: {}
    });

    test('anonymous junk cannot use up an authenticated merchant\'s budget', async () => {
      let limited = false;
      for (let i = 0; i < 25 && !limited; i++) limited = (await junk()).status === 429;
      assert.ok(limited, 'anonymous callers are still limited');

      const merchantKey = ctx.merchantRepo.rotateApiKey(MERCHANT_ID).merchantKey;
      const legit = await call('/api/v1/payments', {
        method: 'POST',
        headers: { 'X-Merchant-Id': MERCHANT_ID, 'X-Merchant-Key': merchantKey },
        body: { orderId: 'RL-LEGIT-1', amount: '10.00' }
      });
      assert.equal(legit.status, 201);
    });

    test('behind a local proxy or tunnel, each real client gets its own bucket', async () => {
      let limited = false;
      for (let i = 0; i < 25 && !limited; i++) limited = (await junk({ 'CF-Connecting-IP': '203.0.113.5' })).status === 429;
      assert.ok(limited);
      assert.notEqual((await junk({ 'CF-Connecting-IP': '203.0.113.6' })).status, 429);
      assert.notEqual((await junk({ 'X-Forwarded-For': '198.51.100.1, 203.0.113.7' })).status, 429);
    });
  });
});
