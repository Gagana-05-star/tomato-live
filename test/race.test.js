const test = require('node:test');
const assert = require('node:assert');
const { call, actors, ping, readyOrder, sleep } = require('../scripts/lib');

test('parallel accepts assign an order only once', async () => {
  const a = await actors(1, 1);
  const r = a.riders[0];
  await ping(r);
  const order = await readyOrder(a.customers[0], a.restaurants[0]);
  let offer;
  for (let i = 0; i < 20 && !offer; i++) {
    await sleep(500);
    offer = (await call(`/api/riders/${r.id}/offers`, { token: r.token })).data.offers.find((f) => f.order_id === order.id);
  }
  assert.ok(offer, 'no offer (run on a fresh database)');
  const results = await Promise.all(Array.from({ length: 10 }, () =>
    call(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, { token: r.token, body: {} })));
  assert.strictEqual(results.filter((x) => x.status === 200).length, 1);
});
