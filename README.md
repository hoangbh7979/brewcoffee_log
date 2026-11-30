# BrewLedger

A dashboard for tracking espresso extraction times from a Casadio Undici machine. It runs on Cloudflare Workers with D1 and Durable Objects.

## Features

- Receives extraction data through HTTP or WebSocket, authenticated with `API_KEY`.
- Provides a real-time dashboard through Durable Object WebSocket Hibernation.
- Lets users browse the full D1 history by date, without a 30-day history limit.
- Includes date-picker and previous/next-day controls. Shot-time filters apply to the selected date, and the shot log uses pagination.
- Supports analysis for a custom date range with five extraction-time groups: `<20s`, `20–25s`, `25–28s`, `28–30s`, and `>30s`.
- Shows daily consistency and 30-day consistency using the 24–27 second target range.
- Switches between a daily-average chart and a per-shot scatter chart with a fixed 0–40 second Y-axis and a 00:00–23:30 X-axis.

## D1 storage

`shotlog-clean` is the Cloudflare D1 database configured for the Worker's `DB` binding. It has exactly one table, `shots`. The dashboard computes Bangkok-day statistics from its indexed `created_at` ranges. Full-history analysis reads the underlying shots rather than a precomputed daily table.

`schema.sql` bootstraps the `shots` table and index directly, without a D1 migration ledger or an SQLite sequence table. The original `shotlog` database is retained for rollback and is not the active binding once the release is deployed. The Durable Object migration config is retained separately.

The existing ESP32 continues to send JSON to `/api/ws-ingest` with the `x-api-key` header. The payload is unchanged: `shot_ms`, `brew_counter`, `avg_ms`, and optional `epoch` in seconds. No firmware update is needed for this schema migration.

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

## Deploy

Cloudflare Workers Builds deploys from `main`. Its build command is `npm run ci`; do not run any D1 migration command during the build. Production already uses the new schema, so redeploying does not require running SQL or changing the existing `API_KEY` secret. The dashboard JavaScript is a separate Worker static asset at `/assets/app.js` and is not transformed by the Worker minifier.

For a manual deployment, run the local checks first:

```bash
npx wrangler deploy --keep-vars
```

After deploying, open the production URL in a browser and confirm the status changes to **Live**. Check the shot log (`/`), its date/bucket/page controls, the analysis page (`/?view=daily`), and the corresponding `/api/health`, `/api/shots`, and `/api/analysis` responses. An authenticated WebSocket `ping` → `pong` verifies ESP32 connectivity without writing test data; a real shot appearing on the dashboard and remaining visible after refresh verifies persistence.

A rollback to a Worker that still reads the retired stats object requires recreating its compatibility view first. Do not restore the whole database just to recover the view, since that could undo newer shot inserts.

The HTTP fallback `POST /api/ingest` also accepts `x-api-key`. The legacy `key` query parameter remains supported, but use the header for new clients.
