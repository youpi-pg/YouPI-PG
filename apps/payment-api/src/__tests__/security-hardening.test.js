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
});
