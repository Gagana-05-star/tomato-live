const { Pool } = require('pg');
const Redis = require('ioredis');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
const redis = new Redis(process.env.REDIS_URL);
const SECRET = process.env.JWT_SECRET;
if (!SECRET) throw new Error('JWT_SECRET is required');

const schema = `
CREATE TABLE IF NOT EXISTS users(id uuid PRIMARY KEY, role text NOT NULL, email text UNIQUE,
  password text, capacity int DEFAULT 2, load int NOT NULL DEFAULT 0, lat float8, lng float8);
CREATE TABLE IF NOT EXISTS orders(id uuid PRIMARY KEY, customer_id uuid NOT NULL,
  restaurant_id uuid NOT NULL, rider_id uuid, status text NOT NULL DEFAULT 'PLACED',
  total int NOT NULL, paid boolean NOT NULL DEFAULT false, lat float8, lng float8,
  idem_key text, body_hash text, created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(), UNIQUE(customer_id, idem_key));
CREATE TABLE IF NOT EXISTS offers(id uuid PRIMARY KEY, order_id uuid, rider_id uuid,
  state text DEFAULT 'pending', expires_at timestamptz, created_at timestamptz DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS one_offer ON offers(order_id) WHERE state='pending';
CREATE INDEX IF NOT EXISTS offers_rider ON offers(rider_id, state);
CREATE TABLE IF NOT EXISTS events(id text PRIMARY KEY);`;

class Fail extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

async function tx(fn) {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally { c.release(); }
}

const sign = (u) => jwt.sign({ id: u.id, role: u.role }, SECRET, { expiresIn: '1d' });

const auth = (...roles) => (req, res, next) => {
  try {
    req.user = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET);
  } catch { throw new Fail(401, 'UNAUTHORIZED'); }
  if (roles.length && !roles.includes(req.user.role)) throw new Fail(403, 'FORBIDDEN');
  next();
};

async function saveLocation(id, lat, lng) {
  await redis.multi().geoadd('riders', lng, lat, id).zadd('seen', Date.now(), id).exec();
}

function km(a, b) {
  const r = (x) => (x * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 +
    Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

// Order plus live rider position and ETA
async function view(id, user) {
  const { rows: [o] } = await db.query(
    `SELECT o.*, r.lat rlat, r.lng rlng FROM orders o JOIN users r ON r.id=o.restaurant_id WHERE o.id=$1`, [id]);
  if (!o) throw new Fail(404, 'NOT_FOUND');
  if (user.role !== 'admin' && ![o.customer_id, o.restaurant_id, o.rider_id].includes(user.id))
    throw new Fail(403, 'FORBIDDEN');
  let rider = null, eta = null;
  if (o.rider_id) {
    const [pos] = await redis.geopos('riders', o.rider_id);
    if (pos) rider = { id: o.rider_id, lng: +pos[0], lat: +pos[1] };
  }
  if (!['DELIVERED', 'CANCELLED'].includes(o.status)) {
    const shop = { lat: o.rlat, lng: o.rlng };
    const dist = o.status === 'PICKED_UP'
      ? km(rider || shop, o)
      : km(shop, o) + (rider ? km(rider, shop) : 1);
    const prep = { PLACED: 15, ACCEPTED: 10 }[o.status] || 0;
    eta = Math.ceil(prep + dist * 3); // 20 km/h
  }
  return { id: o.id, status: o.status, total: o.total, paid: o.paid, rider, eta_minutes: eta,
    created_at: o.created_at, status_since: o.updated_at };
}

module.exports = { db, redis, schema, Fail, tx, sign, auth, saveLocation, view, crypto };
