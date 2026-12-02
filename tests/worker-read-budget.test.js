import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import worker from "../src/worker.js";

const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const TODAY = "2026-12-02";
const YESTERDAY = "2026-12-01";
const OLD_DATE = "2026-10-12";
const TODAY_START = Date.parse(TODAY + "T00:00:00+07:00");
const NOW = Date.parse(TODAY + "T10:00:00+07:00");

function fixture(t) {
  t.mock.method(Date, "now", () => NOW);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(SCHEMA);
  const insert = db.prepare("INSERT INTO shots (id, created_at, shot_ms) VALUES (?, ?, ?)");
  insert.run("old", Date.parse(OLD_DATE + "T00:00:00+07:00"), 24_000);
  insert.run("yesterday", TODAY_START - 1, 19_000);
  for (let i = 0; i < 6; i++) insert.run("today-" + i, TODAY_START + i * 1_000, 25_500);
  insert.run("slow", TODAY_START + 6_000, 32_000);

  const queries = [];
  function prepare(sql, args = []) {
    function query() {
      queries.push({ sql, args });
      return db.prepare(sql);
    }
    return {
      bind: (...values) => prepare(sql, values),
      first: async () => query().get(...args) ?? null,
      all: async () => ({ results: query().all(...args) }),
    };
  }
  const env = { DB: { prepare } };
  async function fetch(path, method = "GET") {
    queries.length = 0;
    const response = await worker.fetch(new Request("https://example.test" + path, { method }), env);
    assert.equal(response.status, 200);
    return response;
  }
  return { fetch, queries };
}

function initialState(html) {
  const template = html.match(/<template id="initialState">([\s\S]*?)<\/template>/);
  assert.ok(template, "dashboard includes its bootstrap model");
  const decoded = { "&quot;": '"', "&#39;": "'", "&lt;": "<", "&gt;": ">", "&amp;": "&" };
  return JSON.parse(template[1].replace(/&(?:quot|#39|lt|gt|amp);/g, (entity) => decoded[entity]));
}

const isGrouped = ({ sql }) => /\bgroup\s+by\b/i.test(sql);
const isScatter = ({ sql }) => /\bselect\s+id,\s*created_at,\s*shot_ms\s+from\s+shots\b/i.test(sql);

function assertOnlyLogQueries(queries) {
  assert.ok(queries.length > 0 && queries.length <= 4, "up to two bounds lookups and two log queries");
  assert.equal(queries.some(isGrouped), false);
  assert.equal(queries.some(isScatter), false);
  for (const { sql, args } of queries) {
    assert.match(sql, /^\s*SELECT\b/i);
    if (args.length >= 2) {
      assert.equal(args[1] - args[0], 24 * 60 * 60 * 1_000, "log scans only the selected Bangkok day");
    }
  }
}

test("the ordinary dashboard and paginated shots API do not execute Analysis SQL", async (t) => {
  const { fetch, queries } = fixture(t);
  const page = await fetch("/");
  const state = initialState(await page.text());
  assert.equal(state.analysis, null);
  assert.equal(state.shots.selected_date, TODAY);
  assert.equal(state.shots.total, 7);
  assertOnlyLogQueries(queries);

  const response = await fetch("/api/shots?date=" + TODAY + "&bucket=25to28&page=2");
  const { data, total, day_summary, pagination } = await response.json();
  assert.deepEqual(data.map(({ id }) => id), ["today-0"]);
  assert.equal(total, 6);
  assert.deepEqual(pagination, { page: 2, page_size: 5, page_count: 2 });
  assert.equal(day_summary.consistency_percent, 86);
  assertOnlyLogQueries(queries);
});

test("invalid Analysis parameters do not turn a log request into an Analysis scan", async (t) => {
  const { fetch, queries } = fixture(t);
  const page = await fetch("/?analysis=0&analysis_all=0&view=unknown&analysis_start=2026-11-31");
  assert.equal(initialState(await page.text()).analysis, null);
  assertOnlyLogQueries(queries);
});

test("explicit Analysis SSR and legacy deep links still render the requested results", async (t) => {
  const { fetch, queries } = fixture(t);
  const explicit = await fetch("/?analysis=1");
  const { analysis } = initialState(await explicit.text());
  assert.deepEqual(analysis.range, { start_date: TODAY, end_date: TODAY });
  assert.equal(analysis.chart_mode, "shots");
  assert.equal(analysis.shot_points.length, 7);
  assert.equal(analysis.total, 7);
  assert.equal(analysis.consistency_percent, 86);
  assert.equal(analysis.consistency_30d_percent, 75);
  assert.ok(queries.some(isGrouped));

  const legacyView = await fetch("/?view=daily");
  const legacyDaily = initialState(await legacyView.text()).analysis;
  assert.equal(legacyDaily.chart_mode, "daily");
  assert.equal(legacyDaily.daily[0].date, TODAY);
  assert.equal(queries.some(isScatter), false);

  const legacyDate = await fetch("/?analysis_start=" + YESTERDAY + "&analysis_end=" + YESTERDAY);
  const legacyRange = initialState(await legacyDate.text()).analysis;
  assert.deepEqual(legacyRange.range, { start_date: YESTERDAY, end_date: YESTERDAY });
  assert.equal(legacyRange.total, 1);
  assert.equal(legacyRange.consistency_percent, 0);
});

test("explicit all-history does not read any scatter points even when requested", async (t) => {
  const { fetch, queries } = fixture(t);
  const response = await fetch("/api/analysis?all=1&include_points=1");
  const { data } = await response.json();
  assert.deepEqual(data.range, { start_date: OLD_DATE, end_date: TODAY });
  assert.equal(data.chart_mode, "daily");
  assert.equal(data.points_omitted, "all_history");
  assert.equal(Object.hasOwn(data, "shot_points"), false);
  assert.deepEqual(data.daily.map(({ date, count }) => [date, count]), [
    [OLD_DATE, 1],
    [YESTERDAY, 1],
    [TODAY, 7],
  ]);
  assert.equal(data.total, 9);
  assert.equal(data.consistency_percent, 78);
  assert.equal(data.consistency_30d_percent, 75);
  assert.equal(queries.filter(isGrouped).length, 1, "full history and rolling totals share one grouped scan");
  assert.equal(queries.some(isScatter), false);
});

test("HEAD does not read D1 or build an HTML body, even for an Analysis URL", async (t) => {
  const { fetch, queries } = fixture(t);
  for (const path of ["/", "/?analysis=1&analysis_all=1"]) {
    const response = await fetch(path, "HEAD");
    assert.equal(await response.text(), "");
    assert.equal(queries.length, 0);
  }
});
