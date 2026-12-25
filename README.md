# Tomato Live
Order dispatch and live tracking backend: Express, PostgreSQL, Redis.

## Run
    docker compose up --build      # API on :3000, docs on /docs
    npm test                       # race test (needs the server running)
    npm run sim                    # 200 orders, 100 riders

## Design
- Dispatch worker: READY, unassigned orders in Postgres are the queue. It offers to the nearest online rider (Redis GEO, 5 km).
- No double assignment: one pending offer per order (unique index); accept locks the order and updates offer, rider load and order in one transaction.
- Late accept: the offer is expired, so it returns 409.
- Offline: no ping for 60 s removes the rider from the index.
- Scaling location writes: pings go only to Redis; shard by city if needed.
- Tracking: SSE on GET /api/orders/:id/track.

## Order body
    { "restaurant_id": "...", "drop": {"lat":0,"lng":0}, "items": [{"name":"x","qty":1,"price":200}] }

## Limits
Prices come from the client (no menu table). No rate limiting, batching or surge.
Live: https://tomato-live-9jn3.onrender.com (docs at /docs)
The free server may take about a minute to wake up.