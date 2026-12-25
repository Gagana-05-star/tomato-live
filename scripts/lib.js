const crypto = require('crypto');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const here = { lat: 12.97, lng: 77.59 };
async function call(path, { token, body, headers = {} } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(BASE + path, { method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
        body: typeof body === 'string' || body === undefined ? body : JSON.stringify(body) });
      if ([502, 503, 504].includes(res.status)) throw new Error(`server busy ${res.status}`);
      const text = await res.text();
      return { status: res.status, data: text ? JSON.parse(text) : null };
    } catch (e) {
      if (attempt === 5) throw e;
      console.log('retrying', path, e.cause?.code || e.message);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}
const actors = async (riders, customers) => (await call('/api/eval/actors',
  { body: { riders, restaurants: 1, customers, near: here, rider_capacity: 2 } })).data;
const ping = (r) => call(`/api/riders/${r.id}/location`, { token: r.token,
  body: { lat: here.lat + Math.random() / 200, lng: here.lng + Math.random() / 200 } });
async function readyOrder(customer, shop) {
  const { data: o } = await call('/api/orders', { token: customer.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: { restaurant_id: shop.id, drop: here, items: [{ name: 'biryani', qty: 1, price: 200 }] } });
  const raw = JSON.stringify({ id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
  await call('/api/payments/webhook', { body: raw, headers: { 'X-Signature': `t=${t},v1=${v1}` } });
  for (const status of ['ACCEPTED', 'READY']) await call(`/api/orders/${o.id}/status`, { token: shop.token, body: { status } });
  return o;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
module.exports = { call, actors, ping, readyOrder, sleep };
