import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  bangkokDate,
  consistencyPercent,
  dateRangeForBangkokDay,
  getShotAnalysis,
  getShotBounds,
  getShotsForDate,
  historyWindow,
  isDateWithinHistory,
  listShots,
  resolveAnalysisRange,
} from "../src/shots.js";

const NOW = Date.parse("2026-08-05T03:00:00Z");
const SCHEMA_SQL = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

test("Bangkok date helpers use the configured UTC+7 boundary", () => {
  assert.equal(bangkokDate(NOW), "2026-08-05");
  const range = dateRangeForBangkokDay("2026-08-05");
  assert.equal(range.start, Date.parse("2026-08-04T17:00:00Z"));
  assert.equal(range.end, Date.parse("2026-08-05T17:00:00Z"));
});

test("history window includes exactly the latest 30 Bangkok dates", () => {
  const window = historyWindow(NOW);
  assert.equal(window.minDate, "2026-07-07");
  assert.equal(window.maxDate, "2026-08-05");
  assert.equal(isDateWithinHistory("2026-07-07", NOW), true);
  assert.equal(isDateWithinHistory("2026-07-06", NOW), false);
  assert.equal(isDateWithinHistory("2026-08-06", NOW), false);
});

test("consistency uses the inclusive 24 to 27 second range result", () => {
  assert.equal(consistencyPercent(24, 75), 32);
  assert.equal(consistencyPercent(0, 0), 0);
});

test("analysis range defaults to the current day and can expand to all D1", () => {
  const bounds = { minDate: "2026-01-10", maxDate: "2026-10-10" };
  const today = resolveAnalysisRange({}, bounds);
  assert.equal(today.startDate, "2026-10-10");
  assert.equal(today.endDate, "2026-10-10");

  const all = resolveAnalysisRange({ allHistory: true }, bounds);
  assert.equal(all.startDate, "2026-01-10");
  assert.equal(all.endDate, "2026-10-10");

  const reversed = resolveAnalysisRange({ start: "2026-07-20", end: "2026-03-01" }, bounds);
  assert.equal(reversed.startDate, "2026-03-01");
  assert.equal(reversed.endDate, "2026-07-20");
});

test("analysis opens the current Bangkok day even when its latest D1 record is older", async (t) => {
  const now = Date.parse("2026-10-10T03:00:00Z");
  const { env, insert } = shotsDb(t);
  insert("oldest", Date.parse("2026-01-09T17:00:00Z"), 24_000);
  insert("latest", Date.parse("2026-08-05T16:59:00Z"), 25_100);

  const result = await getShotAnalysis(env, { now, includePoints: true });
  assert.deepEqual(result.range, { start_date: "2026-10-10", end_date: "2026-10-10" });
  assert.deepEqual(result.window, { min_date: "2026-01-10", max_date: "2026-10-10" });
  assert.equal(result.total, 0);
  assert.equal(result.average_ms, 0);
  assert.deepEqual(result.daily, []);
  assert.deepEqual(result.recent_30d, { total: 0, consistent: 0 });
  assert.equal(result.chart_mode, "shots");
  assert.deepEqual(result.shot_points, []);
  assert.equal(Object.hasOwn(result, "points_omitted"), false);
});

test("daily pagination counts the selected bucket but summarizes the whole Bangkok day", async (t) => {
  const { env, insert } = shotsDb(t);
  const date = "2026-07-01";
  const { start } = dateRangeForBangkokDay(date);
  insert("older-b", start + 10, 20_000, 1);
  insert("older-a", start + 20, 22_000, 2);
  insert("mid", start + 999, 23_000, 4);
  insert("counter-low", start + 1_000, 23_999, 9);
  insert("a", start + 1_000, 24_000, 10);
  insert("b", start + 1_000, 24_001, 10);
  insert("latest", start + 2_000, 20_050, 1);
  insert("under", start, 19_999);
  insert("only-27", start, 27_000);
  insert("only-28", start, 28_000);
  insert("over", start, 30_001);
  insert("different-day", NOW, 20_125, 3, 23_500);

  const options = { date, bucket: "20to25", now: NOW };
  const result = await getShotsForDate(env, options);
  const last = await getShotsForDate(env, { ...options, page: 9 });

  assert.deepEqual(result.data.map((row) => row.id), ["latest", "b", "a", "counter-low", "mid"]);
  assert.deepEqual(last.data.map((row) => row.id), ["older-a", "older-b"]);
  assert.equal(result.total, 7);
  assert.equal(result.selected_date, date);
  assert.equal(result.bucket, "20to25");
  assert.deepEqual(result.pagination, { page: 1, page_size: 5, page_count: 2 });
  assert.deepEqual(last.pagination, { page: 2, page_size: 5, page_count: 2 });
  assert.deepEqual(result.day_summary, { total: 11, consistent: 3, consistency_percent: 27 });
  assert.deepEqual(result.window, { min_date: "2026-07-01", max_date: "2026-08-05" });
  assert.deepEqual(await listShots(env, 1), [{
    id: "different-day", created_at: NOW, shot_ms: 20_125, brew_counter: 3, avg_ms: 23_500,
  }]);
});

test("daily log and analysis agree at every shot bucket and Bangkok midnight boundary", async (t) => {
  const { env, insert } = shotsDb(t);
  const date = "2026-08-05";
  const { start, end } = dateRangeForBangkokDay(date);
  insert("before-midnight", start - 1, 25_000);
  insert("under-20", start, 19_999.5);
  insert("at-20", start + 1, 20_000);
  insert("at-24", start + 2, 24_000);
  insert("under-25", start + 3, 24_999.5);
  insert("at-25", start + 4, 25_000);
  insert("at-27", start + 5, 27_000);
  insert("over-27", start + 6, 27_000.5);
  insert("under-28", start + 7, 27_999.5);
  insert("at-28", start + 8, 28_000);
  insert("at-30", start + 9, 30_000);
  // Fractional epoch seconds are accepted by ingest; do not round into the next Bangkok day.
  insert("over-30", end - 0.25, 30_000.5);
  insert("after-midnight", end, 25_000);

  const expectedBuckets = {
    under20: ["under-20"],
    "20to25": ["under-25", "at-24", "at-20"],
    "25to28": ["under-28", "over-27", "at-27", "at-25"],
    "28to30": ["at-30", "at-28"],
    over30: ["over-30"],
  };
  for (const [bucket, ids] of Object.entries(expectedBuckets)) {
    const log = await getShotsForDate(env, { date, bucket, now: NOW });
    assert.deepEqual(log.data.map((row) => row.id), ids);
    assert.equal(log.total, ids.length);
    assert.deepEqual(log.day_summary, { total: 11, consistent: 4, consistency_percent: 36 });
  }

  const analysis = await getShotAnalysis(env, { now: NOW });
  assert.equal(analysis.total, 11);
  assert.equal(analysis.sum_ms, 283_999.5);
  assert.equal(analysis.average_ms, 283_999.5 / 11);
  assert.equal(analysis.consistency_percent, 36);
  assert.deepEqual(analysis.buckets, { under20: 1, "20to25": 3, "25to28": 4, "28to30": 2, over30: 1 });
  assert.deepEqual(analysis.daily, [{
    date, count: 11, sum_ms: 283_999.5, consistent: 4,
    average_ms: 283_999.5 / 11, consistency_percent: 36,
  }]);
  assert.equal(analysis.chart_mode, "daily");
  assert.equal(Object.hasOwn(analysis, "shot_points"), false);
  assert.equal(Object.hasOwn(analysis, "points_omitted"), false);
});

test("all history reuses day counts for recent totals and uses daily mode without reading points", async (t) => {
  const { env, insert, queries } = shotsDb(t);
  const oldest = Date.parse("2026-01-09T17:00:00Z");
  const { start: recentStart, end: recentEnd } = historyWindow(NOW);
  insert("oldest", oldest, 24_000);
  insert("before-recent", recentStart - 1, 30_001);
  insert("recent-b", recentStart, 20_000, 10);
  insert("recent-a", recentStart, 27_000, 3);
  insert("recent-end", recentEnd - 1, 25_000);
  insert("after-recent", recentEnd, 24_000);

  const bounds = { minDate: "2026-01-10", maxDate: "2026-08-06" };
  const all = await getShotAnalysis(env, { now: NOW, bounds, allHistory: true, includePoints: true });

  assert.deepEqual(all.range, { start_date: "2026-01-10", end_date: "2026-08-05" });
  assert.equal(all.total, 5);
  assert.equal(all.consistent, 3);
  assert.equal(all.consistency_percent, 60);
  assert.equal(all.average_ms, 126_001 / 5);
  assert.deepEqual(all.daily.map(({ date, count, sum_ms, consistent }) => [date, count, sum_ms, consistent]), [
    ["2026-01-10", 1, 24_000, 1],
    ["2026-07-06", 1, 30_001, 0],
    ["2026-07-07", 2, 47_000, 1],
    ["2026-08-05", 1, 25_000, 1],
  ]);
  assertDailyFallback(all, "all_history");
  assert.deepEqual(queryBindings(queries), [[oldest, recentEnd]]);

  queries.length = 0;
  const custom = await getShotAnalysis(env, { now: NOW, bounds, start: "2026-01-10", end: "2026-01-10" });
  assert.equal(custom.total, 1);
  assert.deepEqual(custom.daily.map((row) => row.date), ["2026-01-10"]);
  assert.deepEqual(queryBindings(queries), [
    [oldest, dateRangeForBangkokDay("2026-01-10").end],
    [recentStart, recentEnd],
  ]);
  for (const result of [all, custom]) {
    assert.deepEqual(result.recent_30d, { total: 3, consistent: 2 });
    assert.equal(result.consistency_30d_percent, 67);
  }
});

test("adjacent Bangkok windows group only the selected date and retain independent totals", async (t) => {
  const { env, insert, queries } = shotsDb(t);
  const selected = dateRangeForBangkokDay("2026-07-06");
  const recent = historyWindow(NOW);
  assert.equal(selected.end, recent.start);
  insert("before-selected", selected.start - 1, 25_000);
  insert("selected-start", selected.start, 24_000);
  insert("selected-end", selected.end - 0.25, 30_001);
  insert("recent-start", recent.start, 21_000);
  insert("recent-end", recent.end - 1, 26_000);
  insert("after-recent", recent.end, 27_000);

  const result = await getShotAnalysis(env, {
    now: NOW,
    bounds: { minDate: "2026-07-05", maxDate: "2026-08-06" },
    start: "2026-07-06",
    end: "2026-07-06",
  });

  assert.equal(result.total, 2);
  assert.equal(result.sum_ms, 54_001);
  assert.deepEqual(result.daily.map((row) => row.date), ["2026-07-06"]);
  assert.deepEqual(result.recent_30d, { total: 2, consistent: 1 });
  assert.deepEqual(queryBindings(queries), [[selected.start, selected.end], [recent.start, recent.end]]);
  assert.match(queries[0].sql, /\bGROUP BY date\b/i);
  assert.doesNotMatch(queries[1].sql, /\bGROUP BY\b/i);
});

test("an overlapping selection groups its own days and counts only the uncovered recent intervals", async (t) => {
  const { env, insert, queries } = shotsDb(t);
  const date = "2026-07-26";
  const selected = dateRangeForBangkokDay(date);
  const recent = historyWindow(NOW);
  insert("before-recent", recent.start - 1, 25_100);
  insert("recent-start", recent.start, 30_001);
  insert("before-selected", selected.start - 1, 24_000);
  insert("selected-start", selected.start, 27_000);
  insert("selected-end", selected.end - 0.25, 29_500);
  insert("after-selected", selected.end, 25_100);
  insert("recent-end", recent.end - 1, 20_400);
  insert("after-recent", recent.end, 24_000);

  const result = await getShotAnalysis(env, {
    now: NOW,
    bounds: { minDate: "2026-07-06", maxDate: "2026-08-06" },
    start: date,
    end: date,
  });

  assert.equal(result.total, 2);
  assert.equal(result.average_ms, 28_250);
  assert.equal(result.consistency_percent, 50);
  assert.deepEqual(result.daily.map((row) => row.date), [date]);
  assert.deepEqual(result.recent_30d, { total: 6, consistent: 3 });
  assert.equal(result.consistency_30d_percent, 50);
  assert.deepEqual(queryBindings(queries), [
    [selected.start, selected.end],
    [recent.start, selected.start, selected.end, recent.end],
  ]);
  assert.match(queries[0].sql, /\bGROUP BY date\b/i);
  assert.match(queries[1].sql, /\bUNION ALL\b/i);
  assert.doesNotMatch(queries[1].sql, /\bGROUP BY\b/i);
});

test("scatter supports 30 normalized Bangkok dates in stable order but not 31", async (t) => {
  const { env, insert, queries } = shotsDb(t);
  const recent = historyWindow(NOW);
  const earlier = dateRangeForBangkokDay("2026-07-06");
  insert("earlier", recent.start - 1, 30_001);
  insert("recent-b", recent.start, 20_000, 10);
  insert("recent-a", recent.start, 27_000, 3);
  insert("recent-end", recent.end - 1, 25_000);
  insert("after-recent", recent.end, 24_000);
  const options = {
    now: NOW,
    bounds: { minDate: "2026-07-06", maxDate: "2026-08-06" },
    includePoints: true,
    start: recent.maxDate,
  };

  const scatter = await getShotAnalysis(env, { ...options, end: recent.minDate });
  assert.equal(scatter.chart_mode, "shots");
  assert.equal(Object.hasOwn(scatter, "points_omitted"), false);
  assert.deepEqual(scatter.range, { start_date: recent.minDate, end_date: recent.maxDate });
  assert.deepEqual(scatter.shot_points, [
    { id: "recent-a", created_at: recent.start, shot_ms: 27_000 },
    { id: "recent-b", created_at: recent.start, shot_ms: 20_000 },
    { id: "recent-end", created_at: recent.end - 1, shot_ms: 25_000 },
  ]);
  assert.deepEqual(queryBindings(queries), [[recent.start, recent.end], [recent.start, recent.end, 2_001]]);

  queries.length = 0;
  const daily = await getShotAnalysis(env, { ...options, end: "2026-07-06" });
  assertDailyFallback(daily, "range_limit");
  assert.deepEqual(daily.range, { start_date: "2026-07-06", end_date: recent.maxDate });
  assert.equal(daily.total, 4);
  assert.deepEqual(daily.recent_30d, { total: 3, consistent: 2 });
  assert.deepEqual(queryBindings(queries), [[earlier.start, recent.end]]);
});

test("scatter never returns partial points above the cap even if shots arrive after aggregation", async (t) => {
  let insertDuringPointRead = false;
  const { env, insert, queries } = shotsDb(t, ({ bindings }) => {
    if (insertDuringPointRead && bindings.length === 3) {
      insert("late-a", NOW + 2_000, 25_000);
      insert("late-b", NOW + 2_001, 25_000);
    }
  });
  const day = dateRangeForBangkokDay("2026-08-05");
  const recent = historyWindow(NOW);
  const options = { now: NOW, bounds: { minDate: "2026-08-05", maxDate: "2026-08-05" }, includePoints: true };
  const aggregates = [[day.start, day.end], [recent.start, day.start]];
  const points = [day.start, day.end, 2_001];
  for (let i = 0; i < 2_000; i++) insert(`shot-${i}`, NOW + i, 25_000);

  const exact = await getShotAnalysis(env, options);
  assert.equal(exact.chart_mode, "shots");
  assert.equal(exact.shot_points.length, 2_000);
  assert.equal(exact.total, 2_000);
  assert.deepEqual(queryBindings(queries), [...aggregates, points]);

  queries.length = 0;
  insertDuringPointRead = true;
  const raced = await getShotAnalysis(env, options);
  insertDuringPointRead = false;
  assert.equal(raced.total, 2_000, "aggregation completed before the extra shots arrived");
  assertDailyFallback(raced, "point_limit");
  assert.deepEqual(queryBindings(queries), [...aggregates, points]);
  assert.match(queries[2].sql, /\bLIMIT\s+\?/i);

  queries.length = 0;
  const over = await getShotAnalysis(env, options);
  assertDailyFallback(over, "point_limit");
  assert.equal(over.total, 2_002);
  assert.equal(over.average_ms, 25_000);
  assert.deepEqual(queryBindings(queries), aggregates);
});

test("shot bounds use two index-friendly ordered lookups", async (t) => {
  const { env, insert, queries } = shotsDb(t);
  const fallback = await getShotBounds(env, NOW);
  assert.deepEqual(fallback, { minDate: "2026-08-05", maxDate: "2026-08-05" });
  insert("oldest", Date.parse("2026-01-09T17:00:00Z"), 25_000);
  insert("latest", Date.parse("2026-08-05T16:59:00Z"), 25_000);
  queries.length = 0;

  const bounds = await getShotBounds(env, NOW);

  assert.deepEqual(bounds, { minDate: "2026-01-10", maxDate: "2026-08-05" });
  assert.equal(queries.length, 2);
  assert.ok(queries.every(({ sql }) => sql.includes("ORDER BY created_at") && sql.includes("LIMIT 1")));
  assert.ok(queries.every(({ sql }) => !sql.includes("MIN(") && !sql.includes("MAX(")));
});

function assertDailyFallback(result, reason) {
  assert.equal(result.chart_mode, "daily");
  assert.equal(result.points_omitted, reason);
  assert.equal(Object.hasOwn(result, "shot_points"), false);
}

function queryBindings(queries) {
  return queries.map(({ bindings }) => bindings);
}

function shotsDb(t, beforeQuery = () => {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(SCHEMA_SQL);
  const insertShot = db.prepare(`
    INSERT INTO shots (id, created_at, shot_ms, brew_counter, avg_ms) VALUES (?, ?, ?, ?, ?)
  `);
  const queries = [];
  const recordQuery = (sql, bindings) => {
    const query = { sql, bindings };
    queries.push(query);
    beforeQuery(query);
  };
  const prepare = (sql, bindings = []) => ({
    bind: (...values) => prepare(sql, values),
    async first() {
      recordQuery(sql, bindings);
      const row = db.prepare(sql).get(...bindings);
      return row ? { ...row } : null;
    },
    async all() {
      recordQuery(sql, bindings);
      return { results: db.prepare(sql).all(...bindings).map((row) => ({ ...row })) };
    },
  });
  return {
    env: { DB: { prepare } },
    queries,
    insert: (id, createdAt, shotMs, brewCounter = null, avgMs = null) => (
      insertShot.run(id, createdAt, shotMs, brewCounter, avgMs)
    ),
  };
}
