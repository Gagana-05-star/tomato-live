const { db, redis, Fail, tx, crypto } = require('./core');

const RADIUS_KM = 5;

async function onlineNear(lat, lng) {
  const ids = await redis.geosearch('riders', 'FROMLONLAT', lng, lat, 'BYRADIUS', RADIUS_KM, 'km', 'ASC', 'COUNT', 100);
  if (!ids.length) return [];
  const seen = await redis.zmscore('seen', ...ids);
  return ids.filter((_, i) => Date.now() - Number(seen[i]) < 60000);
}

async function offer(order) {
  // skip riders who were offered this order recently
  const { rows } = await db.query(
    `SELECT rider_id FROM offers WHERE order_id=$1 AND created_at > now() - interval '3 minutes'`, [order.id]);
  const tried = new Set(rows.map((r) => r.rider_id));
  for (const riderId of await onlineNear(order.lat, order.lng)) {
    if (tried.has(riderId)) continue;
    const made = await tx(async (c) => {
      // lock order, then rider (same lock order everywhere)
      const o = await c.query(`SELECT 1 FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL FOR UPDATE`, [order.id]);
      if (!o.rowCount) return true;
      const r = await c.query(
        `SELECT 1 FROM users u WHERE id=$1 AND load + (SELECT count(*) FROM offers
         WHERE rider_id=u.id AND state='pending' AND expires_at > now()) < capacity FOR UPDATE`, [riderId]);
      if (!r.rowCount) return false;
      await c.query(
        `INSERT INTO offers(id,order_id,rider_id,expires_at) VALUES($1,$2,$3,now()+interval '30 seconds')
         ON CONFLICT DO NOTHING`, [crypto.randomUUID(), order.id, riderId]);
      return true;
    });
    if (made) return;
  }
}

// The queue is the set of READY, unassigned orders in Postgres, so it survives restarts
async function tick() {
  await db.query(`UPDATE offers SET state='expired' WHERE state='pending' AND expires_at <= now()`);
  const { rows } = await db.query(
    `SELECT o.id, r.lat, r.lng FROM orders o JOIN users r ON r.id=o.restaurant_id
     WHERE o.status='READY' AND o.rider_id IS NULL
     AND NOT EXISTS(SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.state='pending')
     ORDER BY o.updated_at LIMIT 200`);
  for (const order of rows) await offer(order);
  const stale = await redis.zrangebyscore('seen', 0, Date.now() - 60000);
  if (stale.length) await redis.zrem('riders', ...stale);
}

function startWorker() {
  const loop = () => tick().catch(console.error).finally(() => setTimeout(loop, 500));
  loop();
}

async function accept(offerId, riderId) {
  return tx(async (c) => {
    const { rows: [f] } = await c.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId]);
    if (!f) throw new Fail(404, 'OFFER_NOT_FOUND');
    const o = await c.query(`SELECT 1 FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL FOR UPDATE`, [f.order_id]);
    const a = await c.query(
      `UPDATE offers SET state='accepted' WHERE id=$1 AND state='pending' AND expires_at > clock_timestamp()`, [offerId]);
    if (!o.rowCount || !a.rowCount) throw new Fail(409, 'OFFER_UNAVAILABLE');
    const r = await c.query('UPDATE users SET load=load+1 WHERE id=$1 AND load < capacity', [riderId]);
    if (!r.rowCount) throw new Fail(409, 'CAPACITY_FULL');
    await c.query('UPDATE orders SET rider_id=$1, updated_at=now() WHERE id=$2', [riderId, f.order_id]);
    return { order_id: f.order_id, accepted: true };
  });
}

module.exports = { startWorker, accept };
