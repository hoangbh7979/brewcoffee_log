import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import worker from "../src/worker.js";

const TEST_KEY = "esp32-test-key";
const SCHEMA_SQL = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

// Match buildPayload() in the ESP32 sender. It never includes a temperature or ID.
const SHOT = { shot_ms: 25_400, epoch: 1_767_225_600, brew_counter: 124, avg_ms: 24_600 };
const CREATED_AT = SHOT.epoch * 1000;
const SHOT_ID = `124:25400:${CREATED_AT}`;

function makeFixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(SCHEMA_SQL);

  const broadcasts = [];
  const env = {
    API_KEY: TEST_KEY,
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql);
        return {
          bind: (...values) => ({
            run: async () => ({ success: true, meta: stmt.run(...values) }),
          }),
        };
      },
    },
    SHOT_HUB: {
      idFromName: (name) => name,
      get: () => ({
        async fetch(_url, { body }) {
          broadcasts.push(JSON.parse(body));
          return new Response(null, { status: 204 });
        },
      }),
    },
  };
  return { db, env, broadcasts };
}

function replaceGlobal(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

// Node does not provide Cloudflare's WebSocketPair or allow a 101 Response.
// Stub these two platform pieces only; drive the actual Worker and ingest handler.
function installWebSocketMocks(t) {
  const pairs = [];
  class MockServerSocket extends EventEmitter {
    accepted = false;

    accept() { this.accepted = true; }
    addEventListener(type, handler) { this.on(type, handler); }
    send(data) { this.emit("outbound", data); }

    async exchange(data) {
      const reply = once(this, "outbound", { signal: t.signal });
      this.emit("message", { data });
      return (await reply)[0];
    }
  }

  replaceGlobal(t, "WebSocketPair", class {
    constructor() {
      this[0] = {};
      this[1] = new MockServerSocket();
      pairs.push(this);
    }
  });
  replaceGlobal(t, "Response", class extends Response {
    constructor(body, options) {
      if (options?.status === 101) {
        super(body);
        Object.defineProperties(this, {
          status: { value: 101 },
          webSocket: { value: options.webSocket },
        });
      } else {
        super(body, options);
      }
    }
  });
  return pairs;
}

function assertSavedShot(db, id, createdAt, shot) {
  const row = db.prepare(`
    SELECT id, created_at, shot_ms, brew_counter, avg_ms, boiler_temp, payload
    FROM shots WHERE id = ?
  `).get(id);
  assert.ok(row, `expected persisted shot ${id}`);
  assert.deepEqual({ ...row, payload: JSON.parse(row.payload) }, {
    id,
    created_at: createdAt,
    shot_ms: shot.shot_ms,
    brew_counter: shot.brew_counter,
    avg_ms: shot.avg_ms,
    boiler_temp: null,
    payload: shot,
  });
}

test("ESP32 WebSocket route persists and deduplicates shots on the single-table schema", { timeout: 5000 }, async (t) => {
  const { db, env, broadcasts } = makeFixture(t);
  const pairs = installWebSocketMocks(t);
  const url = "https://example.test/api/ws-ingest";
  const denied = await worker.fetch(new Request(url, { headers: { Upgrade: "websocket" } }), env);
  assert.equal(denied.status, 401);
  assert.equal(pairs.length, 0);

  const upgraded = await worker.fetch(new Request(url, {
    headers: {
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version": "13",
      "x-api-key": TEST_KEY,
    },
  }), env);
  assert.equal(upgraded.status, 101);
  assert.equal(pairs.length, 1);
  const { 0: client, 1: server } = pairs[0];
  assert.strictEqual(upgraded.webSocket, client);
  assert.equal(server.accepted, true);
  assert.equal(await server.exchange("ping"), "pong");

  const send = async (shot) => JSON.parse(await server.exchange(JSON.stringify(shot)));
  const ack = { ok: true, inserted: true, id: SHOT_ID, created_at: CREATED_AT };
  assert.deepEqual(await send(SHOT), ack);
  assert.deepEqual(await send(SHOT), { ...ack, inserted: false });
  assertSavedShot(db, SHOT_ID, CREATED_AT, SHOT);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM shots").get().count, 1);
  assert.deepEqual(broadcasts.map(({ id }) => id), [SHOT_ID]);
  assert.equal(broadcasts[0].shot_ms, SHOT.shot_ms);

  const appTables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  assert.deepEqual(appTables.map(({ name }) => name), ["shots"]);

  const untimed = { shot_ms: 24_300, brew_counter: 125, avg_ms: 24_400 };
  const before = Date.now();
  const untimedAck = await send(untimed);
  const after = Date.now();
  assert.ok(untimedAck.created_at >= before && untimedAck.created_at <= after);
  assert.deepEqual(untimedAck, {
    ok: true,
    inserted: true,
    id: `125:24300:${untimedAck.created_at}`,
    created_at: untimedAck.created_at,
  });
  assertSavedShot(db, untimedAck.id, untimedAck.created_at, untimed);
  assert.deepEqual(broadcasts.map(({ id }) => id), [SHOT_ID, untimedAck.id]);
});

test("Optional firmware HTTP fallback route returns 204 and stores the same payload", async (t) => {
  const { db, env, broadcasts } = makeFixture(t);
  const request = new Request("https://example.test/api/ingest", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": TEST_KEY },
    body: JSON.stringify(SHOT),
  });

  const response = await worker.fetch(request, env);
  assert.equal(response.status, 204);
  assert.equal(response.body, null);
  assertSavedShot(db, SHOT_ID, CREATED_AT, SHOT);
  assert.deepEqual(broadcasts.map(({ id }) => id), [SHOT_ID]);
});
