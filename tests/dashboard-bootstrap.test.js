import assert from "node:assert/strict";
import test from "node:test";

import { renderHomePage } from "../src/page.js";

const DAY = "2026-11-29";
const PAGE_URL = new URL(`https://example.test/?date=${DAY}`);

test("the browser module referenced by the dashboard starts realtime and renders an incoming shot", async (t) => {
  const dateWindow = { min_date: DAY, max_date: DAY };
  const response = renderHomePage({
    nonce: "test-nonce",
    shots: { data: [], total: 0, selected_date: DAY, bucket: "all", window: dateWindow },
    analysis: {
      total: 0,
      buckets: {},
      daily: [],
      shot_points: [],
      range: { start_date: DAY, end_date: DAY },
      window: dateWindow,
    },
  });
  const html = await response.text();
  const moduleTag = [...html.matchAll(/<script\b([^>]*)>/gi)]
    .find(([, attrs]) => /(?:^|\s)type\s*=\s*["']module["']/i.test(attrs));
  const src = moduleTag && /(?:^|\s)src\s*=\s*["']([^"']+)["']/i.exec(moduleTag[1])?.[1];
  assert.ok(src, "the rendered dashboard should reference an external browser module");
  const scriptUrl = new URL(src, PAGE_URL);
  assert.equal(scriptUrl.origin, PAGE_URL.origin);
  assert.equal(scriptUrl.pathname, "/assets/app.js");

  const browser = stubBrowser(t, html);
  const assetUrl = new URL(`../images${scriptUrl.pathname}`, import.meta.url);
  assetUrl.search = scriptUrl.search;
  // Avoid reusing a module already imported without a document by other tests.
  assetUrl.searchParams.set("test", "dashboard-bootstrap");
  await import(assetUrl.href);

  assert.equal(browser.get("metricTotal").textContent, "0", "the module should hydrate the page");
  assert.equal(browser.sockets.length, 1);
  const [socket] = browser.sockets;
  assert.equal(socket.url, "wss://example.test/api/ws");
  socket.readyState = 1;
  socket.onopen();
  assert.equal(browser.get("livePill").dataset.state, "live");
  assert.equal(browser.get("liveStatus").textContent, "Live");

  socket.onmessage({ data: JSON.stringify({
    id: "test-shot",
    created_at: Date.parse(`${DAY}T04:00:00Z`),
    shot_ms: 25_400,
    brew_counter: 124,
    avg_ms: 24_600,
  }) });
  assert.match(browser.get("shotsTable").innerHTML, /25\.40s/);
  assert.equal(browser.get("metricTotal").textContent, "1");
  assert.deepEqual(browser.apiRequests, [], "the update should arrive over the socket, not a network request");
});

function stubBrowser(t, html) {
  const noop = () => {};
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, {
    dataset: {},
    classList: { add: noop, remove: noop, toggle: noop },
    addEventListener: noop,
    setAttribute: noop,
  }]));
  const stateTemplate = /<template id="initialState">([\s\S]*?)<\/template>/.exec(html);
  assert.ok(stateTemplate, "expected the server-rendered hydration state");
  const entities = { amp: "&", quot: '"', lt: "<", gt: ">", "#039": "'" };
  elements.get("initialState").content = {
    textContent: stateTemplate[1].replace(/&(amp|quot|lt|gt|#039);/g, (_, entity) => entities[entity]),
  };

  const sockets = [];
  const apiRequests = [];
  const get = (id) => elements.get(id) || null;
  const globals = {
    document: { getElementById: get, querySelectorAll: () => [], addEventListener: noop, visibilityState: "visible" },
    window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop, addEventListener: noop },
    location: PAGE_URL,
    WebSocket: class {
      readyState = 0;
      constructor(url) {
        this.url = url;
        sockets.push(this);
      }
    },
    fetch(url) {
      apiRequests.push(url);
      throw new Error("unexpected API request");
    },
  };

  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return { get, sockets, apiRequests };
}
