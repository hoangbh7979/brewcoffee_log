import {
  BANGKOK_UTC_OFFSET,
  HISTORY_DAYS,
} from "./config.js";
import { clampInt } from "./format.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_POINT_DAYS = 30;
const MAX_POINT_ROWS = 2_000;
const SHOT_COLUMNS = "id, created_at, shot_ms, brew_counter, avg_ms";
const SHOT_BUCKETS = {
  under20: { column: "under20", predicate: "shot_ms < 20000" },
  "20to25": { column: "bucket_20_25", predicate: "shot_ms >= 20000 AND shot_ms < 25000" },
  "25to28": { column: "bucket_25_28", predicate: "shot_ms >= 25000 AND shot_ms < 28000" },
  "28to30": { column: "bucket_28_30", predicate: "shot_ms >= 28000 AND shot_ms <= 30000" },
  over30: { column: "over30", predicate: "shot_ms > 30000" },
};
const CONSISTENT_COUNT_SQL = "COUNT(CASE WHEN shot_ms BETWEEN 24000 AND 27000 THEN 1 END) AS consistent";
const SHOT_STATS_SQL = [
  "COALESCE(SUM(shot_ms), 0) AS sum_ms",
  ...Object.values(SHOT_BUCKETS).map(({ column, predicate }) => `COUNT(CASE WHEN ${predicate} THEN 1 END) AS ${column}`),
  CONSISTENT_COUNT_SQL,
].join(",\n              ");
export const SHOT_LOG_PAGE_SIZE = 5;

export function bangkokDate(ms = Date.now()) {
  const shifted = new Date(ms + 7 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

export function dateRangeForBangkokDay(dateText) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateText || ""))) return null;
  const start = Date.parse(`${dateText}T00:00:00${BANGKOK_UTC_OFFSET}`);
  if (!Number.isFinite(start)) return null;
  if (bangkokDate(start) !== dateText) return null;
  return { start, end: start + DAY_MS };
}

export function historyWindow(now = Date.now()) {
  const today = bangkokDate(now);
  const todayRange = dateRangeForBangkokDay(today);
  return {
    minDate: bangkokDate(todayRange.start - (HISTORY_DAYS - 1) * DAY_MS),
    maxDate: today,
    start: todayRange.start - (HISTORY_DAYS - 1) * DAY_MS,
    end: todayRange.end,
  };
}

export function isDateWithinHistory(dateText, now = Date.now()) {
  const range = dateRangeForBangkokDay(dateText);
  if (!range) return false;
  const window = historyWindow(now);
  return range.start >= window.start && range.start < window.end;
}

export function isDateWithinBounds(dateText, bounds) {
  return Boolean(
    dateRangeForBangkokDay(dateText)
    && bounds
    && dateText >= bounds.minDate
    && dateText <= bounds.maxDate
  );
}

export function consistencyPercent(consistent, total) {
  const safeTotal = Number(total) || 0;
  const safeConsistent = Number(consistent) || 0;
  return safeTotal > 0 ? Math.round(safeConsistent * 100 / safeTotal) : 0;
}

export function resolveAnalysisRange(options, bounds) {
  const allHistory = Boolean(options && options.allHistory);
  const defaultStart = allHistory ? bounds.minDate : bounds.maxDate;
  let startDate = isDateWithinBounds(options && options.start, bounds)
    ? options.start
    : defaultStart;
  let endDate = isDateWithinBounds(options && options.end, bounds)
    ? options.end
    : bounds.maxDate;

  if (startDate > endDate) {
    [startDate, endDate] = [endDate, startDate];
  }

  const startRange = dateRangeForBangkokDay(startDate);
  const endRange = dateRangeForBangkokDay(endDate);
  return {
    startDate,
    endDate,
    start: startRange.start,
    end: endRange.end,
  };
}

export async function listShots(env, limit) {
  const safeLimit = clampInt(limit, 1, 500, 500);
  const { results } = await env.DB.prepare(
    `SELECT ${SHOT_COLUMNS}
     FROM shots
     ORDER BY created_at DESC, brew_counter DESC, id DESC
     LIMIT ?`
  ).bind(safeLimit).all();
  return results || [];
}

export async function getShotsForDate(env, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const bounds = options.bounds || await getShotBounds(env, now);
  const bucket = normalizeBucket(options.bucket);
  const filter = SHOT_BUCKETS[bucket];
  const bucketCondition = filter ? ` AND ${filter.predicate}` : "";
  const requestedPage = clampInt(options.page, 1, 10_000, 1);
  const selectedDate = isDateWithinBounds(options.date, bounds)
    ? options.date
    : bounds.maxDate;
  const selectedRange = dateRangeForBangkokDay(selectedDate);

  const daySummary = await getDailyStatsForRange(env, selectedRange);
  const total = numericCount(daySummary[filter?.column || "total"]);
  const pageCount = Math.max(1, Math.ceil(total / SHOT_LOG_PAGE_SIZE));
  const page = Math.min(requestedPage, pageCount);
  const offset = (page - 1) * SHOT_LOG_PAGE_SIZE;
  const rowsResult = await env.DB.prepare(
    `SELECT ${SHOT_COLUMNS}
     FROM shots
     WHERE created_at >= ? AND created_at < ?${bucketCondition}
     ORDER BY created_at DESC, brew_counter DESC, id DESC
     LIMIT ? OFFSET ?`
  ).bind(selectedRange.start, selectedRange.end, SHOT_LOG_PAGE_SIZE, offset).all();

  const rows = rowsResult.results || [];
  const dayTotal = numericCount(daySummary.total);
  const consistent = numericCount(daySummary.consistent);
  return {
    data: rows,
    total,
    selected_date: selectedDate,
    bucket,
    pagination: {
      page,
      page_size: SHOT_LOG_PAGE_SIZE,
      page_count: pageCount,
    },
    day_summary: {
      total: dayTotal,
      consistent,
      consistency_percent: consistencyPercent(consistent, dayTotal),
    },
    window: { min_date: bounds.minDate, max_date: bounds.maxDate },
  };
}

function normalizeBucket(value) {
  return typeof value === "string" && Object.hasOwn(SHOT_BUCKETS, value)
    ? value
    : "all";
}

async function getDailyStatsForRange(env, range) {
  const result = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
              ${SHOT_STATS_SQL}
       FROM shots
       WHERE created_at >= ? AND created_at < ?`
  ).bind(range.start, range.end).first();
  return result || emptyDailyStats();
}

function emptyDailyStats() {
  return {
    total: 0,
    sum_ms: 0,
    under20: 0,
    bucket_20_25: 0,
    bucket_25_28: 0,
    bucket_28_30: 0,
    over30: 0,
    consistent: 0,
  };
}

export async function getShotAnalysis(env, options = {}) {
  if (typeof options === "number") options = { now: options };
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const dataBounds = options.bounds || await getShotBounds(env, now);
  const bounds = { ...dataBounds, maxDate: bangkokDate(now) };
  const range = resolveAnalysisRange(options, bounds);
  const recent = historyWindow(now);
  const aggregates = await getDailyAnalysisAggregates(env, range, recent);
  const summary = aggregates.summary;
  const total = numericCount(summary.total);
  const sumMs = numericSum(summary.sum_ms);
  const consistent = numericCount(summary.consistent);
  const recentTotal = numericCount(aggregates.recent.total);
  const recentConsistent = numericCount(aggregates.recent.consistent);
  const chart = options.includePoints
    ? await getAnalysisChart(env, range, total, options.allHistory)
    : { chart_mode: "daily" };

  return {
    ...chart,
    total,
    sum_ms: sumMs,
    average_ms: total > 0 ? sumMs / total : 0,
    consistent,
    consistency_percent: consistencyPercent(consistent, total),
    consistency_30d_percent: consistencyPercent(recentConsistent, recentTotal),
    recent_30d: {
      total: recentTotal,
      consistent: recentConsistent,
    },
    buckets: {
      under20: numericCount(summary.under20),
      "20to25": numericCount(summary.bucket_20_25),
      "25to28": numericCount(summary.bucket_25_28),
      "28to30": numericCount(summary.bucket_28_30),
      over30: numericCount(summary.over30),
    },
    daily: aggregates.daily.map((row) => {
      const dayTotal = numericCount(row.count);
      const daySumMs = numericSum(row.sum_ms);
      const dayConsistent = numericCount(row.consistent);
      return {
        date: row.date,
        count: dayTotal,
        sum_ms: daySumMs,
        consistent: dayConsistent,
        average_ms: dayTotal > 0 ? daySumMs / dayTotal : 0,
        consistency_percent: consistencyPercent(dayConsistent, dayTotal),
      };
    }),
    range: { start_date: range.startDate, end_date: range.endDate },
    window: { min_date: bounds.minDate, max_date: bounds.maxDate },
  };
}

async function getAnalysisChart(env, range, total, allHistory) {
  if (allHistory) return { chart_mode: "daily", points_omitted: "all_history" };
  if (range.end - range.start > MAX_POINT_DAYS * DAY_MS) {
    return { chart_mode: "daily", points_omitted: "range_limit" };
  }
  if (total > MAX_POINT_ROWS) return { chart_mode: "daily", points_omitted: "point_limit" };
  if (total === 0) return { chart_mode: "shots", shot_points: [] };

  // An insert after aggregation must not turn a bounded request into an unbounded point read.
  const { results } = await env.DB.prepare(
    `SELECT id, created_at, shot_ms
     FROM shots
     WHERE created_at >= ? AND created_at < ?
     ORDER BY created_at ASC, id ASC
     LIMIT ?`
  ).bind(range.start, range.end, MAX_POINT_ROWS + 1).all();
  const rows = results || [];
  if (rows.length > MAX_POINT_ROWS) return { chart_mode: "daily", points_omitted: "point_limit" };
  return {
    chart_mode: "shots",
    shot_points: rows.map((row) => ({
      id: String(row.id || ""),
      created_at: Number(row.created_at) || 0,
      shot_ms: Number(row.shot_ms) || 0,
    })),
  };
}

async function getDailyAnalysisAggregates(env, range, recent) {
  // Group only the displayed range; the rolling summary needs simple counts
  // for any days not already covered by that grouping.
  const [daily, recentSummary] = await Promise.all([
    getGroupedDailyStats(env, range.start, range.end),
    getUngroupedRecentStats(env, range, recent),
  ]);
  for (const row of daily) {
    if (row.date >= recent.minDate && row.date <= recent.maxDate) {
      recentSummary.total += numericCount(row.count);
      recentSummary.consistent += numericCount(row.consistent);
    }
  }
  return { summary: sumDailyRows(daily), daily, recent: recentSummary };
}

async function getUngroupedRecentStats(env, range, recent) {
  const gaps = [];
  if (recent.start < range.start) gaps.push([recent.start, Math.min(recent.end, range.start)]);
  if (recent.end > range.end) gaps.push([Math.max(recent.start, range.end), recent.end]);
  const summary = { total: 0, consistent: 0 };
  if (gaps.length === 0) return summary;

  // Keep each interval indexable and avoid reading any gap between the windows.
  const countSql = `SELECT COUNT(*) AS total,
                           ${CONSISTENT_COUNT_SQL}
                    FROM shots
                    WHERE created_at >= ? AND created_at < ?`;
  const { results } = await env.DB.prepare(gaps.map(() => countSql).join("\nUNION ALL\n"))
    .bind(...gaps.flat()).all();
  for (const row of results || []) {
    summary.total += numericCount(row.total);
    summary.consistent += numericCount(row.consistent);
  }
  return summary;
}

async function getGroupedDailyStats(env, start, end) {
  // Truncate fractional milliseconds before SQLite's date conversion can round across midnight.
  const { results } = await env.DB.prepare(
    `SELECT date(CAST(created_at AS INTEGER) / 1000, 'unixepoch', '+7 hours') AS date,
            COUNT(*) AS count,
            ${SHOT_STATS_SQL}
     FROM shots
     WHERE created_at >= ? AND created_at < ?
     GROUP BY date
     ORDER BY date ASC`
  ).bind(start, end).all();
  return results || [];
}

function sumDailyRows(rows) {
  return rows.reduce((summary, row) => {
    summary.total += numericCount(row.count);
    summary.sum_ms += numericSum(row.sum_ms);
    summary.under20 += numericCount(row.under20);
    summary.bucket_20_25 += numericCount(row.bucket_20_25);
    summary.bucket_25_28 += numericCount(row.bucket_25_28);
    summary.bucket_28_30 += numericCount(row.bucket_28_30);
    summary.over30 += numericCount(row.over30);
    summary.consistent += numericCount(row.consistent);
    return summary;
  }, emptyDailyStats());
}

export async function getShotBounds(env, now = Date.now()) {
  const [firstResult, lastResult] = await Promise.all([
    env.DB.prepare(
      `SELECT created_at
       FROM shots
       ORDER BY created_at ASC
       LIMIT 1`
    ).first(),
    env.DB.prepare(
      `SELECT created_at
       FROM shots
       ORDER BY created_at DESC
       LIMIT 1`
    ).first(),
  ]);
  const minCreatedAt = numericTimestamp(firstResult && firstResult.created_at);
  const maxCreatedAt = numericTimestamp(lastResult && lastResult.created_at);
  const fallback = bangkokDate(now);
  return {
    minDate: minCreatedAt === null ? fallback : bangkokDate(minCreatedAt),
    maxDate: maxCreatedAt === null ? fallback : bangkokDate(maxCreatedAt),
  };
}

function numericCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

function numericSum(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function numericTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
