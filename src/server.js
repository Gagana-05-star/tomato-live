const express = require('express');
const { z } = require('zod');
const swagger = require('swagger-ui-express');
const { db, schema, Fail, tx, sign, auth, saveLocation, view, crypto } = require('./core');
const { startWorker, accept } = require('./dispatch');
const support = require('./support');

const app = express();
const uuid = () => crypto.randomUUID();
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const point = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });

// Webhook needs the raw body, so it is registered before express.json()
app.post('/api/payments/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  const sig = Object.fromEntries((req.get('X-Signature') || '').split(',').map((p) => p.split('=')));
  const raw = Buffer.isBuffer(req.body) ? req.body.toString() : '';
  const expected = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET).update(`${sig.t}.${raw}`).digest('hex');
  const given = Buffer.from(sig.v1 || '');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, Buffer.from(expected)))
    throw new Fail(401, 'BAD_SIGNATURE');
  if (!(Math.abs(Date.now() / 1000 - Number(sig.t)) <= 300)) throw new Fail(400, 'STALE_SIGNATURE');
  const e = z.object({ id: z.string(), type: z.string(),
    data: z.object({ order_id: z.string().uuid(), amount: z.number() }) }).parse(JSON.parse(raw));
  const out = await tx(async (c) => {
    const first = await c.query('INSERT INTO events(id) VALUES($1) ON CONFLICT DO NOTHING', [e.id]);
    if (!first.rowCount) return { duplicate: true };
    if (e.type !== 'payment.succeeded') return { ignored: true };
    const r = await c.query('UPDATE orders SET paid=true WHERE id=$1 AND total=$2', [e.data.order_id, e.data.amount]);
    if (!r.rowCount) throw new Fail(422, 'ORDER_OR_AMOUNT_MISMATCH');
    return { ok: true };
  });
  res.json(out);
});

app.use(express.json());

const creds = z.object({ email: z.string().email(), password: z.string().min(8) });
const scrypt = (p, salt) => crypto.scryptSync(p, salt, 32).toString('hex');

// admin is not self-registrable: set role='admin' in the database
app.post('/api/auth/register', async (req, res) => {
  const b = creds.extend({ role: z.enum(['customer', 'restaurant', 'rider']), location: point.optional() }).parse(req.body);
  const salt = crypto.randomBytes(16).toString('hex');
  const u = { id: uuid(), role: b.role };
  await db.query('INSERT INTO users(id,role,email,password,lat,lng) VALUES($1,$2,$3,$4,$5,$6)',
    [u.id, u.role, b.email, `${salt}:${scrypt(b.password, salt)}`, b.location?.lat, b.location?.lng]);
  res.status(201).json({ id: u.id, token: sign(u) });
});

app.post('/api/auth/login', async (req, res) => {
  const b = creds.parse(req.body);
  const { rows: [u] } = await db.query('SELECT * FROM users WHERE email=$1', [b.email]);
  const [salt, h] = u?.password?.split(':') || [];
  if (!u || scrypt(b.password, salt) !== h) throw new Fail(401, 'BAD_CREDENTIALS');
  res.json({ id: u.id, token: sign(u) });
});

app.post('/api/eval/actors', async (req, res) => {
  if (process.env.ENABLE_EVAL !== 'true') throw new Fail(404, 'NOT_FOUND');
  const n = z.number().int().min(0).max(500);
  const b = z.object({ riders: n, restaurants: n, customers: n, near: point,
    rider_capacity: z.number().int().min(1).default(2) }).parse(req.body);
  const make = async (role, count) => {
    const list = [];
    for (let i = 0; i < count; i++) {
      const u = { id: uuid(), role };
      await db.query('INSERT INTO users(id,role,capacity,lat,lng) VALUES($1,$2,$3,$4,$5)',
        [u.id, role, b.rider_capacity, b.near.lat, b.near.lng]);
      list.push({ id: u.id, token: sign(u), ...(role === 'rider' && { capacity: b.rider_capacity }) });
    }
    return list;
  };
  res.json({ riders: await make('rider', b.riders), restaurants: await make('restaurant', b.restaurants),
    customers: await make('customer', b.customers) });
});

app.post('/api/orders', auth('customer'), async (req, res) => {
  const key = req.get('Idempotency-Key');
  if (!key) throw new Fail(400, 'IDEMPOTENCY_KEY_REQUIRED');
  const b = z.object({ restaurant_id: z.string().uuid(), drop: point,
    items: z.array(z.object({ name: z.string(), qty: z.number().int().positive(),
      price: z.number().int().positive() })).min(1) }).parse(req.body);
  const shop = await db.query(`SELECT 1 FROM users WHERE id=$1 AND role='restaurant'`, [b.restaurant_id]);
  if (!shop.rowCount) throw new Fail(400, 'UNKNOWN_RESTAURANT');
  // prices come from the client: a real app would read them from a menu table
  const total = b.items.reduce((s, i) => s + i.qty * i.price, 0);
  const bodyHash = hash(JSON.stringify(b));
  const made = await db.query(
    `INSERT INTO orders(id,customer_id,restaurant_id,total,lat,lng,idem_key,body_hash)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(customer_id,idem_key) DO NOTHING RETURNING id,status,total`,
    [uuid(), req.user.id, b.restaurant_id, total, b.drop.lat, b.drop.lng, key, bodyHash]);
  if (made.rowCount) return res.status(201).json(made.rows[0]);
  const { rows: [old] } = await db.query(
    'SELECT id,status,total,body_hash FROM orders WHERE customer_id=$1 AND idem_key=$2', [req.user.id, key]);
  if (old.body_hash !== bodyHash) throw new Fail(409, 'IDEMPOTENCY_KEY_REUSED');
  res.json({ id: old.id, status: old.status, total: old.total });
});

// next status -> [allowed current statuses, allowed roles]
const RULES = {
  ACCEPTED: [['PLACED'], ['restaurant']],
  READY: [['ACCEPTED'], ['restaurant']],
  PICKED_UP: [['READY'], ['rider']],
  DELIVERED: [['PICKED_UP'], ['rider']],
  CANCELLED: [['PLACED', 'ACCEPTED', 'READY'], ['customer', 'restaurant']],
};

app.post('/api/orders/:id/status', auth(), async (req, res) => {
  const { status } = z.object({ status: z.enum(Object.keys(RULES)) }).parse(req.body);
  const [from, roles] = RULES[status];
  const { id: me, role } = req.user;
  const out = await tx(async (c) => {
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!o) throw new Fail(404, 'NOT_FOUND');
    if (role !== 'admin' && (!roles.includes(role) || o[`${role}_id`] !== me)) throw new Fail(403, 'FORBIDDEN');
    if (!from.includes(o.status) || (role === 'customer' && o.status !== 'PLACED'))
      throw new Fail(409, 'ILLEGAL_TRANSITION', `${o.status} -> ${status}`);
    if (status === 'ACCEPTED' && !o.paid) throw new Fail(409, 'PAYMENT_PENDING');
    if (status === 'PICKED_UP' && !o.rider_id) throw new Fail(409, 'NO_RIDER');
    await c.query('UPDATE orders SET status=$1, updated_at=now() WHERE id=$2', [status, o.id]);
    if (['DELIVERED', 'CANCELLED'].includes(status)) {
      await c.query(`UPDATE offers SET state='void' WHERE order_id=$1 AND state='pending'`, [o.id]);
      if (o.rider_id) await c.query('UPDATE users SET load=load-1 WHERE id=$1', [o.rider_id]);
    }
    return { id: o.id, status, total: o.total };
  });
  res.json(out);
});

const self = (req) => { if (req.params.id !== req.user.id) throw new Fail(403, 'FORBIDDEN'); };

app.post('/api/riders/:id/location', auth('rider'), async (req, res) => {
  self(req);
  const p = point.parse(req.body);
  await saveLocation(req.user.id, p.lat, p.lng);
  res.status(204).end();
});

app.get('/api/riders/:id/offers', auth('rider'), async (req, res) => {
  self(req);
  const { rows } = await db.query(
    `SELECT id offer_id, order_id FROM offers WHERE rider_id=$1 AND state='pending' AND expires_at > now()`, [req.user.id]);
  res.json({ offers: rows });
});

app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), async (req, res) => {
  self(req);
  res.json(await accept(req.params.offerId, req.user.id));
});

app.get('/api/orders/:id', auth(), async (req, res) => res.json(await view(req.params.id, req.user)));

app.get('/api/orders/:id/track', auth(), async (req, res) => {
  let data = await view(req.params.id, req.user);
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }).flushHeaders();
  let last = '', timer, closed = false;
  const push = async () => {
    const s = JSON.stringify(data);
    res.write(s === last ? ': ping\n\n' : `data: ${s}\n\n`);
    last = s;
    timer = setTimeout(async () => {
      try { data = await view(req.params.id, req.user); if (!closed) push(); } catch { res.end(); }
    }, 1500);
  };
  res.on('close', () => { closed = true; clearTimeout(timer); });
  push();
});

app.post('/api/support/ask', auth('customer', 'admin'), async (req, res) => {
  const b = z.object({ order_id: z.string().uuid(), question: z.string().max(500) }).parse(req.body);
  res.json(await support(b, req.user));
});

const paths = {};
for (const route of ['post /api/auth/register', 'post /api/auth/login', 'post /api/orders',
  'post /api/orders/{id}/status', 'get /api/orders/{id}', 'get /api/orders/{id}/track',
  'post /api/riders/{id}/location', 'get /api/riders/{id}/offers',
  'post /api/riders/{id}/offers/{offerId}/accept', 'post /api/payments/webhook',
  'post /api/support/ask', 'post /api/eval/actors']) {
  const [method, path] = route.split(' ');
  const parameters = [...path.matchAll(/{(\w+)}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
  (paths[path] ||= {})[method] = { summary: route, parameters, responses: { 200: { description: 'OK' } } };
}
app.use('/docs', swagger.serve, swagger.setup({ openapi: '3.0.0', info: { title: 'Tomato Live', version: '1' }, paths }));

app.use((req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such route' } }));
app.use((e, req, res, next) => {
  let status = e.status || 500, code = e.code || 'INTERNAL';
  if (e instanceof z.ZodError || e instanceof SyntaxError) { status = 400; code = 'VALIDATION'; }
  if (e.code === '23505') { status = 409; code = 'ALREADY_EXISTS'; }
  if (e.code === '22P02') { status = 400; code = 'VALIDATION'; }
  if (status === 500) console.error(e);
  res.status(status).json({ error: { code, message: status === 500 ? 'Server error' : e.message } });
});

db.query(schema).then(() => {
  startWorker();
  app.listen(process.env.PORT || 3000, () => console.log('listening'));
});
