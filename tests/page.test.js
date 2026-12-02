import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { renderHomePage } from "../src/page.js";
import { PAGE_STYLES } from "../src/page-styles.js";

const clientSource = readFileSync(new URL("../images/assets/app.js", import.meta.url), "utf8");

test("hero preserves the original headline face and uses continuous orbital motion", () => {
  assert.match(PAGE_STYLES, /\.hero h1 \{[\s\S]*?Georgia, "Times New Roman", serif;/);
  assert.match(PAGE_STYLES, /\.planet-satellite-one \{[^}]*animation: satellite-orbit-outer 11s linear infinite;/);
  assert.match(PAGE_STYLES, /\.planet-satellite-two \{[^}]*animation: satellite-orbit-inner 8\.5s linear infinite;/);
  assert.doesNotMatch(PAGE_STYLES, /satellite-float|planet-drift/);
});

test("bucket mix reuses the planet language with interactive signal rows", () => {
  assert.match(PAGE_STYLES, /@keyframes donut-orbit-outer/);
  assert.match(PAGE_STYLES, /@keyframes donut-orbit-inner/);
  assert.match(PAGE_STYLES, /\.bucket-mix:has\(\.donut-legend-row/);
  assert.match(clientSource, /data-donut-key=/);
});

test("renderHomePage includes a paginated daily log, range controls, and an SSR trend chart", async () => {
  const rows = Array.from({ length: 5 }, (_, index) => ({
    id: String(index),
    created_at: Date.parse("2026-08-05T03:00:00Z") + index * 1000,
    shot_ms: 20_000 + index * 1000,
    brew_counter: index + 1,
    avg_ms: 25_000,
  }));
  const response = renderHomePage({
    nonce: "test-nonce",
    view: "daily",
    shots: {
      data: rows,
      total: 75,
      pagination: { page: 2, page_size: 5, page_count: 15 },
      selected_date: "2026-08-05",
      bucket: "all",
      day_summary: { total: 75, consistent: 24, consistency_percent: 32 },
      window: { min_date: "2026-01-10", max_date: "2026-08-05" },
    },
    analysis: {
      total: 2209,
      average_ms: 25_000,
      consistent: 800,
      consistency_percent: 36,
      consistency_30d_percent: 32,
      buckets: { under20: 500, "20to25": 450, "25to28": 600, "28to30": 400, over30: 44 },
      daily: [
        { date: "2026-01-10", count: 12, average_ms: 24_500, consistency_percent: 42 },
        { date: "2026-04-20", count: 15, average_ms: 25_500, consistency_percent: 47 },
        { date: "2026-08-05", count: 75, average_ms: 26_000, consistency_percent: 32 },
      ],
      range: { start_date: "2026-01-10", end_date: "2026-08-05" },
      window: { min_date: "2026-01-10", max_date: "2026-08-05" },
    },
  });
  const html = await response.text();
  const tableBody = html.match(/<tbody id="shotsTable">([\s\S]*?)<\/tbody>/);
  const trendChart = html.match(/<div class="trend-chart" id="trendChart"[^>]*>([\s\S]*?)<\/div>/);
  const primaryNav = html.match(/<nav class="nav-shell"[\s\S]*?<\/nav>/);

  assert.ok(tableBody);
  assert.equal((tableBody[1].match(/class="brew-number"/g) || []).length, 5);
  assert.match(html, /value="2026-08-05"/);
  assert.doesNotMatch(html, /class="brand-intro"/);
  assert.doesNotMatch(html, /class="header-kicker"/);
  assert.match(html, /class="header-brand" href="\/\?date=2026-08-05&amp;page=2#overview" aria-label="UT-TAM Brew Coffee home"/);
  assert.match(html, /src="\/ut_tam_logo_dark\.png" width="152" height="100" alt="UT-TAM Brew Coffee"/);
  assert.ok(primaryNav);
  assert.doesNotMatch(primaryNav[0], /header-brand|livePill/);
  assert.match(html, /class="brand-planet" role="img" aria-label="Espresso extraction target visual"/);
  assert.match(html, /class="planet-core" aria-hidden="true"><b>25<\/b><small>sec<br>target<\/small><\/span>/);
  assert.doesNotMatch(html, /class="planet-readout"/);
  assert.match(html, /id="livePill" data-state="booting"/);
  assert.match(html, /id="liveStatus">Starting<\/span>/);
  assert.match(html, /Realtime bootstrap/);
  assert.match(html, /rel="icon" type="image\/png" sizes="1024x1024" href="\/favicon_logo2_transparent\.png\?v=7"/);
  assert.match(html, /rel="icon" type="image\/x-icon" href="\/favicon\.ico\?v=7" sizes="any"/);
  assert.match(html, /rel="shortcut icon" type="image\/png" href="\/favicon_logo2_transparent\.png\?v=7"/);
  assert.match(html, /rel="apple-touch-icon" sizes="1024x1024" href="\/favicon_logo2_transparent\.png\?v=7"/);
  assert.match(html, /class="header-layout"[\s\S]*class="nav-shell"/);
  assert.match(html, /class="chart-scroll-hint"/);
  assert.match(html, /id="shotDateForm" method="get"/);
  assert.match(html, /name="date"/);
  assert.match(html, /href="\/\?date=2026-08-04&amp;bucket=all#shot-log"/);
  assert.match(html, /class="icon-button disabled" data-shot-date="" data-date-step="1"[^>]* aria-disabled="true"[^>]*>›/);
  assert.match(html, /class="[^"]*\bdate-submit\b[^"]*"/);
  assert.match(html, /getElementById\("shotDateForm"\)/);
  assert.doesNotMatch(html, /id="previousDay"|id="nextDay"/);
  assert.match(html, /id="pagination"/);
  assert.match(html, /id="pageSummary">Showing 6\u201310 of 75 shots/);
  assert.match(html, /class="page-number active" href="\/\?date=2026-08-05&amp;page=2#shot-log" aria-current="page"/);
  assert.match(html, /href="\/\?date=2026-08-05&amp;page=3#shot-log" aria-label="Next page"/);
  assert.match(html, /id="metricSelectedDate">05 Aug</);
  assert.match(html, /id="metricSelectedCount">75 shots</);
  assert.match(html, /id="metricDailyConsistency">32%/);
  assert.match(html, /id="heroConsistency">32%/);
  assert.match(html, /id="analysisStart"[^>]*value="2026-01-10"/);
  assert.match(html, /id="analysisEnd"[^>]*value="2026-08-05"/);
  assert.match(html, /id="analysisDateForm" method="get" action="\/#analysis"/);
  assert.match(html, /name="analysis_start"/);
  assert.match(html, /name="analysis_end"/);
  assert.match(html, /id="analysisAll"[^>]*href="\/\?date=2026-08-05&amp;page=2&amp;analysis=1&amp;analysis_all=1&amp;view=daily#analysis"/);
  assert.match(html, /id="bucketMix"/);
  assert.doesNotMatch(html, /distributionList|distributionTotal|<span>Shot distribution<\/span>/);
  assert.doesNotMatch(clientSource, /distributionList|distributionTotal|distribution-row/);
  assert.match(html, /class="donut-chart"/);
  assert.match(html, /class="donut-orbit donut-orbit-one"/);
  assert.match(html, /class="donut-orbit donut-orbit-two"/);
  assert.match(html, /class="chart-mode-link active"[^>]*view=daily/);
  assert.match(html, /view=daily/);
  assert.match(html, /<path class="pie-slice slice-under20"[^>]*fill="url\(#donut-slice-under20\)"/);
  assert.match(html, /<filter id="donut-depth"/);
  assert.match(html, /class="pie-slice-label"/);
  assert.doesNotMatch(html, /class="pie-callout"/);
  assert.ok(trendChart);
  assert.match(trendChart[1], /<svg /);
  assert.match(trendChart[1], /class="trend-line"/);
  assert.equal((trendChart[1].match(/class="trend-point"/g) || []).length, 3);
  assert.match(html, /<script nonce="test-nonce">/);
  assert.match(html, /<script type="module" src="\/assets\/app\.js\?v=[a-z0-9-]+"><\/script>/);
  assert.doesNotMatch(html, /createRealtimeController|applyRealtimeShot/);
});

test("the shot log renders unloaded analysis with a non-JavaScript link to request it", async () => {
  const html = await renderHomePage({
    analysisToday: "2026-08-06",
    shots: {
      data: [], total: 0, selected_date: "2026-08-05", bucket: "all",
      window: { min_date: "2026-01-10", max_date: "2026-08-05" },
    },
  }).text();
  assert.match(html, /id="heroConsistency">—</);
  assert.match(html, /id="metricTotal">—</);
  assert.match(html, /id="analysisStatus"[^>]*>Open Analysis to load these stats\./);
  assert.match(html, /id="analysisStart"[^>]*value="2026-08-06"[^>]*min="2026-01-10"/);
  assert.match(html, /href="\/\?date=2026-08-05&amp;analysis=1#analysis"[^>]*data-analysis-open/);
  assert.match(html, /href="#shot-log" data-nav="shot-log" data-dashboard-section="shot-log"/);
  assert.match(html, /<template id="initialState">[^<]*&quot;analysis&quot;:null/);
});

test("all-history fallback explains the daily chart and keeps the all-history link state", async () => {
  const html = await renderHomePage({
    view: "shots",
    analysisAllHistory: true,
    analysis: {
      chart_mode: "daily", points_omitted: "all_history", total: 2,
      daily: [{ date: "2026-08-04", count: 2, average_ms: 25_000, consistency_percent: 100 }],
      range: { start_date: "2026-01-10", end_date: "2026-08-05" },
    },
  }).text();
  assert.match(html, /id="analysisStatus"[^>]*>Showing daily averages for all history/);
  assert.match(html, /class="chart-mode-link active" data-chart-mode="daily"[^>]*analysis_all=1[^>]*view=daily/);
  assert.match(html, /class="trend-point"/);
  assert.doesNotMatch(html, /class="scatter-point"/);
});

test("renderHomePage keeps small donut shares in the legend instead of overlapping the chart", async () => {
  const response = renderHomePage({
    nonce: "test-nonce",
    shots: {
      data: [], total: 0, selected_date: "2026-08-05", bucket: "all",
      pagination: { page: 1, page_size: 5, page_count: 1 }, day_summary: {}, window: {},
    },
    analysis: {
      total: 59, average_ms: 25_000, buckets: { under20: 21, "20to25": 37, "25to28": 1, "28to30": 0, over30: 0 },
      daily: [], range: {}, window: {},
    },
  });
  const html = await response.text();

  assert.doesNotMatch(html, /pie-callout/);
  assert.doesNotMatch(html, /pie-slice-label[^>]*>2%<\/text>/);
  assert.match(html, /data-donut-key="25to28"[\s\S]*?class="donut-legend-label"[\s\S]*?25–28s<\/span><span class="donut-legend-value"><strong>2%<\/strong><small>1 shot<\/small>/);
});

test("renderHomePage defaults to a fixed-axis shot timeline", async () => {
  const response = renderHomePage({
    nonce: "test-nonce",
    shots: {
      data: [],
      total: 0,
      selected_date: "2026-08-04",
      bucket: "all",
      day_summary: { total: 2, consistent: 1, consistency_percent: 50 },
      window: { min_date: "2026-01-10", max_date: "2026-08-05" },
    },
    analysis: {
      total: 2,
      average_ms: 25_000,
      consistency_percent: 50,
      consistency_30d_percent: 50,
      buckets: { under20: 0, "20to25": 0, "25to28": 2, "28to30": 0, over30: 0 },
      daily: [{ date: "2026-08-04", count: 2, average_ms: 25_000, consistency_percent: 50 }],
      shot_points: [
        { created_at: Date.parse("2026-08-04T03:00:00Z"), shot_ms: 24_500 },
        { created_at: Date.parse("2026-08-04T04:00:00Z"), shot_ms: 25_500 },
      ],
      range: { start_date: "2026-08-04", end_date: "2026-08-04" },
      window: { min_date: "2026-01-10", max_date: "2026-08-05" },
    },
  });
  const html = await response.text();
  const scatterMarkup = html.match(/<div class="trend-chart" id="trendChart"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(scatterMarkup);
  assert.match(html, /class="chart-mode-link active"[^>]*>.*By shot/);
  assert.match(html, /class="scatter-chart"/);
  assert.match(html, />0s</);
  assert.match(html, />40s</);
  assert.match(html, />00:00</);
  assert.match(html, />23:30</);
  assert.equal((scatterMarkup[1].match(/class="scatter-point"/g) || []).length, 2);
});
