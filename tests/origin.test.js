import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { isAllowedOrigin } from "../src/origin.js";
import worker, { ShotHub } from "../src/worker.js";

const site = "https://coffee.example";
const replacement = "https://new.example";

test("clients without Origin and same-origin local development still work", () => {
  assert.equal(isAllowedOrigin(null, site), true);
  for (const local of ["http://localhost:8787", "http://127.0.0.1:8787"]) {
    assert.equal(isAllowedOrigin(local, local), true);
    assert.equal(isAllowedOrigin(local, site), false);
  }
});

test("the Worker and ShotHub upgrade Live on either domain without reconfiguration", async (t) => {
  const require = createRequire(import.meta.url);
  const { Miniflare } = createRequire(require.resolve("wrangler"))("miniflare");
  const mf = new Miniflare({
    modules: true,
    modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
    scriptPath: "src/worker.js",
    compatibilityDate: "2025-01-01",
    cf: false,
    durableObjects: { SHOT_HUB: "ShotHub" },
  });
  t.after(() => mf.dispose());

  for (const origin of [site, replacement]) {
    const response = await mf.dispatchFetch(origin + "/api/ws", {
      headers: { Upgrade: "websocket", Origin: origin },
    });
    assert.equal(response.status, 101, origin);
    response.webSocket.accept();
    response.webSocket.close(1000);
  }
});

test("both Live checks reject a different hostname, scheme, port or opaque origin", async () => {
  const hub = new ShotHub({}, {});
  for (const origin of [site, "http://new.example", replacement + ":8443", "null"]) {
    const request = new Request(replacement + "/api/ws", {
      headers: { Upgrade: "websocket", Origin: origin },
    });
    assert.equal((await worker.fetch(request, { SHOT_HUB: {} })).status, 403);
    assert.equal((await hub.fetch(request)).status, 403);
  }
});

test("preflight and API responses only allow the current request origin", async () => {
  const env = { DB: { prepare: () => ({ first: async () => null }) }, SHOT_HUB: {} };
  for (const [method, path, status] of [
    ["OPTIONS", "/api/shots", 204],
    ["GET", "/api/health", 200],
    ["POST", "/api/ingest", 401],
  ]) {
    for (const origin of [replacement, site, "null", null]) {
      const response = await worker.fetch(new Request(replacement + path, {
        method,
        headers: origin ? { Origin: origin } : {},
      }), env);
      assert.equal(response.status, status);
      assert.equal(response.headers.get("Vary"), "Origin");
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin === replacement ? replacement : null);
    }
  }
});
