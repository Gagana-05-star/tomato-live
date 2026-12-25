const { call, actors, ping, readyOrder, sleep } = require('./lib');
(async () => {
  const a = await actors(100, 200);
  const done = new Set();
  const step = async (r) => {
    await ping(r);
    const { data } = await call(`/api/riders/${r.id}/offers`, { token: r.token });
    for (const f of data.offers) {
      const res = await call(`/api/riders/${r.id}/offers/${f.offer_id}/accept`, { token: r.token, body: {} });
      if (res.status !== 200) continue;
      if (done.has(f.order_id)) throw new Error('DOUBLE ASSIGNMENT');
      done.add(f.order_id);
      setTimeout(async () => { for (const status of ['PICKED_UP', 'DELIVERED'])
        await call(`/api/orders/${f.order_id}/status`, { token: r.token, body: { status } }); }, 5000);
    }
  };
  const loop = async (r) => { while (done.size < 200 && process.uptime() < 600) { await step(r); await sleep(5000); } };
  const riders = Promise.all(a.riders.map(loop));
  for (const c of a.customers) await readyOrder(c, a.restaurants[0]);
  await riders;
  console.log('assigned', done.size);
  process.exit(0);
})();
