import assert from "node:assert/strict";
import test from "node:test";

import { renderHomePage } from "../src/page.js";

const DAY = "2026-11-29";
const TODAY = "2026-11-30";
const HISTORY_DAY = "2026-11-28";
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

const logWindow = { min_date: HISTORY_DAY, max_date: DAY };
const analysisWindow = { min_date: HISTORY_DAY, max_date: TODAY };
const liveShot = {
  id: "live-row",
  created_at: Date.parse(DAY + "T06:00:00Z"),
  shot_ms: 26_500,
  brew_counter: 125,
  avg_ms: 25_100,
};

function logData(overrides = {}) {
  return {
    ok: true, data: [], total: 0, selected_date: DAY, bucket: "all",
    day_summary: { total: 0, consistent: 0, consistency_percent: 0 },
    window: logWindow, ...overrides,
  };
}

function analysisData(overrides = {}) {
  return {
    total: 0, buckets: {}, daily: [], chart_mode: "shots", shot_points: [],
    range: { start_date: TODAY, end_date: TODAY }, window: analysisWindow, ...overrides,
  };
}

async function bootDashboard(t, { url = PAGE_URL, shots = logData(), analysis = null } = {}) {
  t.mock.method(Date, "now", () => Date.parse(TODAY + "T12:00:00Z"));
  const page = await renderHomePage({ nonce: "test-nonce", shots, analysis, analysisToday: TODAY }).text();
  const browser = stubBrowser(t, page, url);
  const assetUrl = new URL("../images/assets/app.js", import.meta.url);
  assetUrl.searchParams.set("test", t.name);
  await import(assetUrl.href);
  return browser;
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("normal dashboard stays lazy during live shots, resume and reconnect", async (t) => {
  const browser = await bootDashboard(t);
  assert.equal(browser.get("metricTotal").textContent, "—");
  assert.equal(browser.get("analysisStatus").dataset.state, "idle");
  assert.equal(browser.get("analysisEnd").max, TODAY, "analysis bounds include Bangkok today even when last brew was earlier");
  browser.sockets[0].open();
  browser.sockets[0].onmessage({ data: JSON.stringify(liveShot) });
  assert.match(browser.get("shotsTable").innerHTML, /26\.50s/);
  assert.equal(browser.get("metricTotal").textContent, "—");
  assert.deepEqual(browser.apiRequests, []);

  browser.sockets[0].remoteClose();
  browser.windowEvent("online");
  browser.documentEvent("visibilitychange");
  browser.sockets[1].open();
  assert.deepEqual(browser.apiRequests, ["/api/shots?date=" + DAY]);
  browser.respond(0, logData({ data: [liveShot], total: 1 }));
  await flush();
  assert.match(browser.get("shotsTable").innerHTML, /26\.50s/);
  assert.equal(browser.get("metricTotal").textContent, "—");
});

test("log date, filter, pagination and Back use only the shot API", async (t) => {
  const browser = await bootDashboard(t);
  const filter = browser.links.find((link) => link.dataset.filter === "25to28");
  assert.equal(browser.click(filter, { ctrlKey: true }).defaultPrevented, false);
  assert.equal(browser.click(filter).defaultPrevented, true);
  browser.respond(0, logData({ bucket: "25to28", total: 6, pagination: { page: 1, page_count: 2, page_size: 5 } }));
  await flush();
  assert.match(browser.get("pagination").innerHTML, /page=2/);

  browser.click(browser.anchor("/?date=" + DAY + "&bucket=25to28&page=2#shot-log"));
  browser.respond(1, logData({ bucket: "25to28", total: 6, pagination: { page: 2, page_count: 2, page_size: 5 } }));
  await flush();
  assert.equal(browser.location.searchParams.get("page"), "2");

  browser.get("dateInput").value = HISTORY_DAY;
  assert.equal(browser.submit("shotDateForm").defaultPrevented, true);
  browser.respond(2, logData({ selected_date: HISTORY_DAY, bucket: "25to28" }));
  await flush();
  assert.equal(browser.location.searchParams.get("date"), HISTORY_DAY);
  const next = browser.links.find((link) => link.dataset.dateStep === "1");
  assert.equal(next.dataset.shotDate, DAY, "the native next-day link stays usable after a client-side date change");

  browser.back();
  browser.respond(3, logData({ bucket: "25to28", total: 6, pagination: { page: 2, page_count: 2, page_size: 5 } }));
  await flush();
  assert.equal(browser.location.searchParams.get("page"), "2");
  assert.deepEqual(browser.apiRequests, [
    "/api/shots?date=" + DAY + "&bucket=25to28",
    "/api/shots?date=" + DAY + "&bucket=25to28&page=2",
    "/api/shots?date=" + HISTORY_DAY + "&bucket=25to28",
    "/api/shots?date=" + DAY + "&bucket=25to28&page=2",
  ]);
});

test("analysis opens once for today, uses forced daily mode and leaves the log URL cheap", async (t) => {
  const browser = await bootDashboard(t);
  const open = browser.links.find((link) => link.dataset.analysisOpen !== undefined);
  browser.sockets[0].open();
  browser.click(open);
  browser.click(open);
  assert.deepEqual(browser.apiRequests, ["/api/analysis?start=" + TODAY + "&end=" + TODAY + "&include_points=1"]);
  assert.equal(browser.location.searchParams.get("analysis"), "1");
  assert.equal(browser.get("analysisStatus").dataset.state, "loading");
  browser.respond(0, { ok: true, data: analysisData() });
  await flush();

  browser.click(browser.get("analysisAll"));
  const { shot_points: _points, ...allHistory } = analysisData({
    chart_mode: "daily", points_omitted: "all_history",
    range: { start_date: HISTORY_DAY, end_date: TODAY },
  });
  assert.equal(browser.apiRequests[1], "/api/analysis?all=1&include_points=1");
  browser.respond(1, { ok: true, data: allHistory });
  await flush();
  const byDay = browser.links.find((link) => link.dataset.chartMode === "daily");
  const byShot = browser.links.find((link) => link.dataset.chartMode === "shots");
  assert.equal(byDay.getAttribute("aria-current"), "page");
  assert.equal(byShot.getAttribute("aria-current"), null);
  assert.equal(browser.location.searchParams.get("view"), "shots", "URL records the request, not the fallback");
  assert.match(browser.get("analysisStatus").textContent, /daily averages for all history/);
  browser.click(byDay);
  assert.equal(browser.get("analysisStatus").textContent, "", "explicit daily mode needs no fallback notice");
  browser.click(byShot);
  assert.equal(browser.apiRequests.length, 2, "forced-daily view toggles reuse verified totals");

  const shotLog = browser.links.find((link) => link.dataset.nav === "shot-log");
  browser.click(shotLog);
  assert.equal(browser.location.hash, "#shot-log");
  assert.equal(browser.location.searchParams.has("analysis"), false);
  assert.equal(browser.location.searchParams.has("view"), false);
  assert.equal(browser.get("metricTotal").textContent, "—");
  browser.sockets[0].remoteClose();
  browser.windowEvent("online");
  browser.sockets[1].open();
  assert.equal(browser.apiRequests[2], "/api/shots?date=" + DAY);
  browser.respond(2, logData());
  await flush();
  browser.back();
  assert.equal(browser.location.searchParams.get("analysis_all"), "1");
  assert.equal(browser.apiRequests[3], "/api/analysis?all=1&include_points=1");
});

test("SSR analysis reload hydrates without a fetch and hash-only deep links load on demand", async (t) => {
  const url = new URL("/?date=" + DAY + "&view=shots&analysis=1#analysis", PAGE_URL);
  const browser = await bootDashboard(t, { url, analysis: analysisData() });
  browser.sockets[0].open();
  assert.deepEqual(browser.apiRequests, []);
  assert.equal(browser.get("metricTotal").textContent, "0");

  browser.location.href = new URL("/?date=" + DAY, PAGE_URL);
  browser.windowEvent("popstate");
  assert.equal(browser.get("metricTotal").textContent, "—");
  browser.location.hash = "analysis";
  browser.windowEvent("hashchange");
  assert.deepEqual(browser.apiRequests, ["/api/analysis?start=" + TODAY + "&end=" + TODAY + "&include_points=1"]);
});

test("late refresh responses cannot remove a realtime shot or count it twice", async (t) => {
  const range = { start_date: DAY, end_date: DAY };
  const url = new URL("/?date=" + DAY + "&analysis=1&analysis_start=" + DAY + "&analysis_end=" + DAY, PAGE_URL);
  const browser = await bootDashboard(t, { url, analysis: analysisData({ range }) });
  const socket = browser.sockets[0];
  socket.open();
  browser.windowEvent("online");
  browser.documentEvent("visibilitychange");
  assert.equal(browser.apiRequests.length, 2, "burst resume shares both requests");
  socket.onmessage({ data: JSON.stringify(liveShot) });
  assert.match(browser.get("shotsTable").innerHTML, /26\.50s/);
  assert.equal(browser.get("metricTotal").textContent, "1");
  browser.respond(0, logData());
  browser.respond(1, { ok: true, data: analysisData({ range }) });
  await flush();
  assert.deepEqual(browser.apiRequests.slice(2), browser.apiRequests.slice(0, 2), "fetch one new snapshot for each stale response");
  assert.match(browser.get("shotsTable").innerHTML, /26\.50s/);
  assert.equal(browser.get("metricTotal").textContent, "1");
  browser.respond(2, logData({ data: [liveShot], total: 1 }));
  browser.respond(3, { ok: true, data: analysisData({ range, total: 1, shot_points: [liveShot] }) });
  await flush();
  assert.equal(browser.get("metricTotal").textContent, "1");
  assert.equal(browser.apiRequests.length, 4);
});

test("a live ID already returned by the log still guards a pending analysis snapshot", async (t) => {
  const range = { start_date: DAY, end_date: DAY };
  const url = new URL("/?date=" + DAY + "&analysis=1&analysis_start=" + DAY + "&analysis_end=" + DAY, PAGE_URL);
  const browser = await bootDashboard(t, { url, analysis: analysisData({ range }) });
  const socket = browser.sockets[0];
  socket.open();
  browser.windowEvent("online");
  browser.respond(0, logData({ data: [liveShot], total: 1 }));
  await flush();
  socket.onmessage({ data: JSON.stringify(liveShot) });
  browser.respond(1, { ok: true, data: analysisData({ range }) });
  await flush();
  assert.equal(browser.apiRequests[2], browser.apiRequests[1], "the stale analysis is retried once");
  socket.onmessage({ data: JSON.stringify(liveShot) });
  browser.respond(2, { ok: true, data: analysisData({ range, total: 1, shot_points: [liveShot] }) });
  await flush();
  assert.equal(browser.get("metricTotal").textContent, "1");
  assert.equal(browser.apiRequests.length, 3, "the repeated realtime ID does not cause another retry");
});

test("an analysis error waits for a new action and a response after Back has no effect", async (t) => {
  const browser = await bootDashboard(t);
  const open = browser.links.find((link) => link.dataset.analysisOpen !== undefined);
  browser.click(open);
  browser.respond(0, { ok: false }, 503);
  await flush();
  assert.equal(browser.get("analysisStatus").dataset.state, "error");
  assert.equal(browser.apiRequests.length, 1);
  browser.click(open);
  assert.equal(browser.get("analysisStatus").dataset.state, "loading");
  assert.equal(browser.apiRequests.length, 2);
  browser.back();
  browser.respond(1, { ok: true, data: analysisData() });
  await flush();
  assert.equal(browser.get("analysisStatus").dataset.state, "idle");
  assert.equal(browser.get("metricTotal").textContent, "—");
  assert.equal(browser.apiRequests.length, 2);
});

function stubBrowser(t, html, pageUrl = PAGE_URL) {
  const noop = () => {};
  const entities = { amp: "&", quot: '"', lt: "<", gt: ">", "#039": "'" };
  const decode = (value) => value.replace(/&(amp|quot|lt|gt|#039);/g, (_, entity) => entities[entity]);
  function eventTarget() {
    const listeners = new Map();
    return {
      addEventListener(type, listener) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(listener);
      },
      dispatch(type, data) {
        const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...data };
        for (const listener of listeners.get(type) || []) listener(event);
        return event;
      },
    };
  }
  function element(attrs = new Map()) {
    const classes = new Set((attrs.get("class") || "").split(" "));
    return {
      ...eventTarget(),
      id: attrs.get("id"),
      value: attrs.get("value") || "",
      min: attrs.get("min") || "",
      max: attrs.get("max") || "",
      dataset: Object.fromEntries([...attrs].filter(([key]) => key.startsWith("data-")).map(([key, value]) => [
        key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value,
      ])),
      classList: {
        add: (value) => classes.add(value),
        remove: (value) => classes.delete(value),
        contains: (value) => classes.has(value),
        toggle(value, enabled) { if (enabled) classes.add(value); else classes.delete(value); },
      },
      get href() { return attrs.get("href"); },
      set href(value) { attrs.set("href", value); },
      getAttribute: (name) => attrs.get(name) ?? null,
      hasAttribute: (name) => attrs.has(name),
      setAttribute: (name, value) => attrs.set(name, value),
      removeAttribute: (name) => attrs.delete(name),
    };
  }
  const elements = new Map();
  const links = [];
  for (const [, tag, text] of html.matchAll(/<([a-z][\w:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
    const attrs = new Map([...text.matchAll(/\s+([\w:-]+)(?:="([^"]*)")?/g)].map(([, name, value]) => [
      name, decode(value || ""),
    ]));
    if (tag !== "a" && !attrs.has("id")) continue;
    const node = element(attrs);
    if (node.id) elements.set(node.id, node);
    if (tag === "a") links.push(node);
  }
  const stateTemplate = /<template id="initialState">([\s\S]*?)<\/template>/.exec(html);
  assert.ok(stateTemplate, "expected the server-rendered hydration state");
  elements.get("initialState").content = { textContent: decode(stateTemplate[1]) };

  const sockets = [];
  const apiRequests = [];
  const replies = [];
  const location = new URL(pageUrl);
  const entries = [location.href];
  const doc = eventTarget();
  const win = eventTarget();
  let historyIndex = 0;
  let timerId = 0;
  const get = (id) => elements.get(id) || null;
  const globals = {
    document: {
      ...doc,
      getElementById: get,
      querySelectorAll: (selector) => {
        if (!selector.startsWith("a[")) return [];
        const attrs = [...selector.matchAll(/\[(.*?)\]/g)].map(([, name]) => name);
        return links.filter((link) => attrs.every((name) => link.hasAttribute(name)));
      },
      visibilityState: "visible",
    },
    window: { ...win, setTimeout: () => ++timerId, clearTimeout: noop, setInterval: () => ++timerId, clearInterval: noop },
    history: {
      pushState(_value, _unused, href) {
        location.href = new URL(href, location);
        entries.splice(++historyIndex, Infinity, location.href);
      },
    },
    location,
    WebSocket: class {
      readyState = 0;
      constructor(url) {
        this.url = url;
        sockets.push(this);
      }
      close() { this.readyState = 3; }
      open() { this.readyState = 1; this.onopen(); }
      remoteClose() { this.readyState = 3; this.onclose(); }
    },
    fetch(url) {
      apiRequests.push(url);
      return new Promise((resolve) => replies.push(resolve));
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
  return {
    get, sockets, apiRequests, links, location,
    windowEvent: win.dispatch,
    documentEvent: doc.dispatch,
    click(link, options = {}) {
      return doc.dispatch("click", { button: 0, target: { closest: () => link }, ...options });
    },
    submit(id) { return get(id).dispatch("submit"); },
    respond(index, body, status = 200) { replies[index](Response.json(body, { status })); },
    back() {
      assert.ok(historyIndex > 0, "expected a previous history entry");
      location.href = entries[--historyIndex];
      win.dispatch("popstate");
    },
    anchor(href) { return element(new Map([["href", href]])); },
  };
}
