# BrewLedger

A dashboard for tracking espresso extraction times from a Casadio Undici machine. It runs on Cloudflare Workers with D1 and Durable Objects.

## Features

- Receives extraction data through HTTP or WebSocket, authenticated with `API_KEY`.
- Provides a real-time dashboard through Durable Object WebSocket Hibernation.
- Lets users browse the full D1 history by date, without a 30-day history limit.
- Includes date-picker and previous/next-day controls. Shot-time filters apply to the selected date, and the shot log uses pagination.
- Loads analysis on demand for a custom date range with five extraction-time groups: `<20s`, `20–25s`, `25–28s`, `28–30s`, and `>30s`.
- Shows daily consistency and 30-day consistency using the 24–27 second target range.
- Switches between a daily-average chart and a per-shot scatter chart with a fixed 0–40 second Y-axis and a 00:00–23:30 X-axis. All history, ranges over 30 Bangkok dates, and ranges over 2,000 shots use the daily chart without shortening the selected range.

## D1 storage

`shotlog-clean` is the Cloudflare D1 database configured for the Worker's `DB` binding. Its only application table is `shots`. The dashboard computes Bangkok-day statistics from indexed `created_at` ranges. Loading or filtering the shot log doesn't run analysis SQL; analysis only runs when requested. Full-history analysis reads the underlying shots for daily aggregates rather than using a separate summary table.

`schema.sql` bootstraps the `shots` table and index directly, without a D1 migration ledger or an SQLite sequence table. The retired `shotlog` database is not used. The Durable Object migration config is retained separately.

The existing ESP32 continues to send JSON to `/api/ws-ingest` with the `x-api-key` header. The payload is unchanged: `shot_ms`, `brew_counter`, `avg_ms`, and optional `epoch` in seconds. These dashboard optimizations do not require a firmware update.

## Changing the dashboard domain

After deploying this version once, manage hostnames in Cloudflare. The dashboard uses relative API paths and opens `/api/ws` on the current host. The Worker and ShotHub check the browser's exact origin (scheme, hostname and port) per request. No domain list or yearly code change is needed.

1. Activate the new domain in Cloudflare. Under **Workers & Pages → logbrew → Settings → Domains & Routes → Add → Custom Domain**, add the new hostname. A Custom Domain covers the dashboard and `/api/*`; no separate API route is needed for this Worker.
2. Keep the old hostname working while checking HTTPS, **Live**, and the latest saved shot on the new site. Verify a real shot survives a reload.
3. Before the old domain expires, move any clients still using it, then remove its Custom Domain and any old routes to this Worker.

Changing the dashboard does not redirect the ESP32. To keep the device independent of annual changes, configure it once with a stable, enabled hostname for this Worker (e.g. `wss://logbrew.<your-subdomain>.workers.dev/api/ws-ingest` and `https://logbrew.<your-subdomain>.workers.dev/api/ingest` for HTTP fallback). Keep using the `x-api-key` header.

## Run locally

```bash
npm ci
npm run db:init:local
npm run dev -- --var API_KEY:local-test-key
```

Use a test-only API key with the local Worker. To leave an older local database intact, pass the same new `--persist-to` path to both commands after `--` (for example, `.wrangler/shotlog-single-table`). The bootstrap does not upgrade or delete existing local data.

## Test

```bash
npm run ci
```

To compare read costs on the same synthetic dataset, run `node scripts/measure-d1-reads.mjs` with commit `a7ec64b` available locally. It uses Miniflare and does not query production.

## Deploy

Cloudflare Workers Builds deploys from `main`. Its build command is `npm run ci`; do not run any D1 migration command during the build. Production already uses the new schema, so redeploying does not require running SQL or changing the existing `API_KEY` secret. The dashboard JavaScript is a separate Worker static asset at `/assets/app.js` and is not transformed by the Worker minifier.

For a manual deployment, run the local checks first:

```bash
npx wrangler deploy --keep-vars
```

After deploying, open the production URL in a browser and confirm the status changes to **Live**. Check the shot log (`/`), its date/bucket/page controls, the analysis page (`/?view=daily`), and the corresponding `/api/health`, `/api/shots`, and `/api/analysis` responses. An authenticated WebSocket `ping` → `pong` verifies ESP32 connectivity without writing test data; a real shot appearing on the dashboard and remaining visible after refresh verifies persistence.

If the release regresses, roll back to a known-good Worker version that uses `shotlog-clean` and `shots`. Do not restore D1 as part of a Worker rollback; that could undo newer shot inserts.

Compare D1 rows read and rows written across complete UTC billing days in Cloudflare Insights. A billing day starts at 07:00 Bangkok, while the app groups shots from Bangkok midnight.

The HTTP fallback `POST /api/ingest` also accepts `x-api-key`. The legacy `key` query parameter remains supported, but use the header for new clients.
