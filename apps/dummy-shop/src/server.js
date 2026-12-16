import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { YoupiPaymentClient } from '@youpi/merchant-sdk';
import { getCoinStoreWebhookSecret } from '@youpi/common';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

if (!process.env.PAYMENT_API_URL && typeof process.loadEnvFile === 'function') {
  try {
    const rootEnv = path.resolve(__dirname, '../../../.env');
    if (fs.existsSync(rootEnv)) process.loadEnvFile(rootEnv);
  } catch {}
}

const PORT = Number(process.env.DUMMY_SHOP_PORT || 5100);
const HOST = process.env.YOUPI_BIND_HOST || '127.0.0.1';
const PUBLIC_URL = (process.env.DUMMY_SHOP_PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const CHECKOUT_BASE = (process.env.DUMMY_SHOP_CHECKOUT_URL || `http://localhost:${process.env.CHECKOUT_PORT || 7000}`).replace(/\/+$/, '');
const GATEWAY = process.env.PAYMENT_API_URL || `http://127.0.0.1:${process.env.PAYMENT_API_PORT || 6100}`;
const PAID_STATUSES = new Set(['SUCCESS', 'OBSERVED_SUCCESS']);
const DEAD_STATUSES = new Set(['FAILED', 'EXPIRED', 'CANCELLED']);

const PRODUCTS = [
  { id: 'sticker', name: 'Lucky Sticker', emoji: '⭐', price: 1, blurb: 'A shiny sticker for your laptop.' },
  { id: 'keychain', name: 'Mini Keychain', emoji: '🔑', price: 5, blurb: 'Tiny, cute, hard to lose.' },
  { id: 'notebook', name: 'Pocket Notebook', emoji: '📓', price: 10, blurb: '40 pages of blank ideas.' }
];

const client = new YoupiPaymentClient({
  apiUrl: GATEWAY,
  merchantId: '00000000-0000-0000-0000-000000000001',
  webhookSecret: getCoinStoreWebhookSecret()
});

/** orderId -> order. In-memory is fine for a demo. */
const orders = new Map();

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const CSS = `
*{box-sizing:border-box}body{margin:0;font-family:system-ui,Segoe UI,Arial,sans-serif;background:#f5f6fa;color:#1c2230}
header{background:#1d4ed8;color:#fff;padding:18px 24px;font-size:20px;font-weight:700}
header small{font-weight:400;opacity:.85;margin-left:10px}
main{max-width:920px;margin:28px auto;padding:0 16px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:18px}
.card{background:#fff;border-radius:14px;padding:22px;box-shadow:0 2px 10px rgba(0,0,0,.07)}
.emoji{font-size:54px}.price{font-size:26px;font-weight:700;margin:8px 0}
.btn{display:inline-block;background:#1d4ed8;color:#fff;border:0;border-radius:10px;padding:12px 20px;font-size:16px;font-weight:600;cursor:pointer;text-decoration:none}
.btn:disabled{opacity:.6}label{display:block;margin:14px 0 4px;font-weight:600}
input,textarea{width:100%;padding:11px;border:1px solid #cbd2e1;border-radius:8px;font-size:15px;font-family:inherit}
.note{background:#fff8e1;border-radius:8px;padding:10px 14px;font-size:14px;margin-top:16px}
.ok{color:#15803d}.bad{color:#b91c1c}.wait{color:#b45309}
table{width:100%;border-collapse:collapse}td{padding:8px 0;border-bottom:1px solid #eef0f5}td:first-child{color:#667}
`;

const page = (title, body, extraHead = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>${extraHead}<style>${CSS}</style></head>
<body><header>🛍️ Dummy Shop<small>demo store · test payments only</small></header><main>${body}</main></body></html>`;

function homePage() {
  const cards = PRODUCTS.map(p => `<div class="card"><div class="emoji">${p.emoji}</div><h3>${esc(p.name)}</h3>
<p>${esc(p.blurb)}</p><div class="price">₹${p.price}</div><a class="btn" href="/buy/${esc(p.id)}">Buy Now</a></div>`).join('');
  return page('Dummy Shop', `<h2>Pick something</h2><div class="grid">${cards}</div>
<div class="note">This is a pretend shop to test YOUPI PG. Nothing is shipped.</div>`);
}

function formPage(p, error = '', v = {}) {
  return page(`Buy ${p.name}`, `<div class="card"><h2>${p.emoji} ${esc(p.name)} — ₹${p.price}</h2>
${error ? `<p class="bad">${esc(error)}</p>` : ''}
<form method="POST" action="/order">
<input type="hidden" name="product" value="${esc(p.id)}">
<label>Full name</label><input name="name" required maxlength="80" value="${esc(v.name)}">
<label>Mobile number (10 digits)</label><input name="phone" required pattern="[6-9][0-9]{9}" maxlength="10" inputmode="numeric" value="${esc(v.phone)}">
<label>Email</label><input name="email" type="email" required maxlength="120" value="${esc(v.email)}">
<label>Delivery address</label><textarea name="address" rows="3" required maxlength="300">${esc(v.address)}</textarea>
<p><button class="btn" type="submit">Continue to payment (₹${p.price})</button></p></form></div>`);
}

function orderPage(o) {
  const p = PRODUCTS.find(x => x.id === o.product);
  return page(`Order ${o.orderId}`, `<div class="card"><h2 id="headline" class="wait">⏳ Checking your payment…</h2>
<p id="msg">Please wait a moment.</p>
<table>
<tr><td>Order</td><td>${esc(o.orderId)}</td></tr>
<tr><td>Item</td><td>${p.emoji} ${esc(p.name)}</td></tr>
<tr><td>Amount</td><td>₹${p.price}.00</td></tr>
<tr><td>Name</td><td>${esc(o.name)}</td></tr>
<tr><td>Phone</td><td>${esc(o.phone)}</td></tr>
<tr><td>Address</td><td>${esc(o.address)}</td></tr>
<tr><td>Paid at</td><td id="utr">—</td></tr></table>
<p id="actions"></p><p><a href="/">← Back to shop</a></p></div>
<script>
const id=${JSON.stringify(o.orderId)};let tries=0;
async function poll(){try{const r=await fetch('/api/order/'+encodeURIComponent(id));const d=await r.json();
const h=document.getElementById('headline'),m=document.getElementById('msg');
if(d.paid){h.className='ok';h.textContent='✅ Payment confirmed — thank you!';m.textContent='Your order is placed. Gateway status: '+d.status+'.';
if(d.completedAt)document.getElementById('utr').textContent=new Date(d.completedAt).toLocaleString();return;}
if(d.dead){h.className='bad';h.textContent='❌ Payment '+d.status.toLowerCase();m.textContent='No money was received for this order.';
document.getElementById('actions').innerHTML='<a class="btn" href="/buy/${esc(o.product)}">Try again</a>';return;}
h.className='wait';h.textContent='⏳ Waiting for your payment…';m.textContent='Pay from your UPI app on the QR page. This page updates by itself.';
}catch(e){}if(++tries<400)setTimeout(poll,3000);}
poll();
</script>`);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 32 * 1024) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });
}

function send(res, code, body, type = 'text/html; charset=utf-8') {
  res.writeHead(code, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function base64url(s) {
  return Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, PUBLIC_URL);
    const { pathname } = url;

    if (req.method === 'GET' && pathname === '/health') return send(res, 200, '{"ok":true}', 'application/json');
    if (req.method === 'GET' && pathname === '/') return send(res, 200, homePage());

    let m = pathname.match(/^\/buy\/([a-z]+)$/);
    if (req.method === 'GET' && m) {
      const p = PRODUCTS.find(x => x.id === m[1]);
      return p ? send(res, 200, formPage(p)) : send(res, 404, page('Not found', '<p>No such product.</p>'));
    }

    if (req.method === 'POST' && pathname === '/order') {
      const f = Object.fromEntries(new URLSearchParams(await readBody(req)));
      const p = PRODUCTS.find(x => x.id === f.product);
      if (!p) return send(res, 400, page('Error', '<p>Unknown product.</p>'));
      const v = { name: String(f.name || '').trim(), phone: String(f.phone || '').replace(/\D/g, ''), email: String(f.email || '').trim(), address: String(f.address || '').trim() };
      if (!v.name || !/^[6-9]\d{9}$/.test(v.phone) || !/^\S+@\S+\.\S+$/.test(v.email) || !v.address) {
        return send(res, 400, formPage(p, 'Please fill every field correctly (10-digit Indian mobile number).', v));
      }
      const orderId = `SHOP-${Date.now()}`;
      let payment;
      try {
        payment = await client.createPayment({
          orderId,
          amount: p.price.toFixed(2),
          currency: 'INR',
          returnUrl: `${PUBLIC_URL}/order/${orderId}`,
          customer: { name: v.name.slice(0, 80), phoneNumber: v.phone, email: v.email },
          metadata: { product: p.id, productName: p.name }
        });
      } catch (e) {
        console.warn('[Dummy Shop] createPayment failed:', e.message);
        const busy = /DUPLICATE_SESSION_DETECTED|HTTP 409/.test(e.message);
        return send(res, busy ? 409 : 502, formPage(p, busy
          ? 'A payment for this mobile number is still open. Finish it, or wait about 5 minutes for it to expire, then try again.'
          : 'Could not start the payment. Please try again.', v));
      }
      orders.set(orderId, { orderId, paymentId: payment.paymentId, product: p.id, ...v });
      let target = `${CHECKOUT_BASE}/checkout/${payment.paymentId}`;
      if (payment.customerAuth?.token) {
        target += '#ypg_auth=' + base64url(JSON.stringify({ i: payment.customerAuth.customerId, n: payment.customerAuth.name, t: payment.customerAuth.token }));
      }
      res.writeHead(303, { Location: target, 'Cache-Control': 'no-store' });
      return res.end();
    }

    m = pathname.match(/^\/order\/([\w-]+)$/);
    if (req.method === 'GET' && m) {
      const o = orders.get(m[1]);
      return o ? send(res, 200, orderPage(o)) : send(res, 404, page('Not found', '<div class="card"><p>Order not found (the demo shop forgets orders when it restarts).</p><a href="/">Back to shop</a></div>'));
    }

    m = pathname.match(/^\/api\/order\/([\w-]+)$/);
    if (req.method === 'GET' && m) {
      const o = orders.get(m[1]);
      if (!o) return send(res, 404, '{"error":"unknown order"}', 'application/json');
      // Never trust the browser: ask the gateway, and check the amount against our own price list.
      const s = await client.getPayment(o.paymentId);
      const expectedPaise = PRODUCTS.find(x => x.id === o.product).price * 100;
      const paid = PAID_STATUSES.has(s.status) && s.method === 'UPI' && Number(s.amountPaise) === expectedPaise && s.orderId === o.orderId;
      return send(res, 200, JSON.stringify({ status: s.status, paid, dead: DEAD_STATUSES.has(s.status), completedAt: paid ? (s.completedAt || null) : null }), 'application/json');
    }

    send(res, 404, page('Not found', '<p>Page not found.</p>'));
  } catch (err) {
    console.warn('[Dummy Shop] error:', err.message);
    send(res, 500, page('Error', '<p>Something went wrong.</p>'));
  }
});

server.listen(PORT, HOST, () => console.log(`[Dummy Shop] online at http://localhost:${PORT}`));
