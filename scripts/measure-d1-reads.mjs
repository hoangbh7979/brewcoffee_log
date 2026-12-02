// Run with Node >=22 after npm ci and with a7ec64b in local Git history.
// Uses only synthetic data and a local D1 binding.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

import candidate from "../src/worker.js";

const require = createRequire(import.meta.url);
const { Miniflare } = createRequire(require.resolve("wrangler"))("miniflare");
const BASELINE = "a7ec64b";
const root = new URL("../", import.meta.url);
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-02T10:00:00+07:00");
const TODAY_START = Date.parse("2026-12-02T00:00:00+07:00");
const DAYS = 180;
const SHOTS_PER_DAY = 96;

// Load the committed Worker and its relative imports without switching the worktree.
function baselineModule(path, urls = new Map()) {
  if (urls.has(path)) return urls.get(path);
  const source = execFileSync("git", ["show", BASELINE + ":" + path], { cwd: root, encoding: "utf8" });
  const withImports = source.replace(/(\bfrom\s+)(["'])\.\/([^"']+\.js)\2/g, (_, prefix, quote, file) => (
    prefix + quote + baselineModule("src/" + file, urls) + quote
  ));
  const url = "data:text/javascript;base64," + Buffer.from(withImports).toString("base64");
  urls.set(path, url);
  return url;
}

function measuredBinding(db, totals) {
  function wrap(statement) {
    async function all() {
      const result = await statement.all();
      assert.equal(typeof result.meta.rows_read, "number");
      assert.equal(typeof result.meta.rows_written, "number");
      totals.statements += 1;
      totals.reads += result.meta.rows_read;
      totals.writes += result.meta.rows_written;
      return result;
    }
    return {
      bind: (...args) => wrap(statement.bind(...args)),
      all,
      // D1's first() discards meta. The app supplies its own LIMIT or aggregate;
      // all() executes the same SQL and lets us record the engine's read count.
      async first() {
        return (await all()).results[0] ?? null;
      },
    };
  }
  return { prepare: (sql) => wrap(db.prepare(sql)) };
}

async function measure(worker, db, path, method = "GET") {
  const totals = { statements: 0, reads: 0, writes: 0 };
  const response = await worker.fetch(new Request("https://example.test" + path, { method }), {
    DB: measuredBinding(db, totals),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  const comparable = path.startsWith("/api/") ? JSON.parse(body) : undefined;
  if (path.startsWith("/api/analysis?")) {
    delete comparable.data.chart_mode;
    delete comparable.data.points_omitted;
    // The full-history scatter fallback intentionally changes only the chart.
    if (new URLSearchParams(path.split("?")[1]).get("all") === "1") delete comparable.data.shot_points;
  }
  return { ...totals, comparable };
}

const flows = [
  ["Open shot log", "/"],
  ["Log date", "/?date=2026-12-01"],
  ["Log bucket + page", "/?date=2026-12-01&bucket=25to28&page=2"],
  ["Shots API", "/api/shots?date=2026-12-01&bucket=25to28&page=2"],
  ["Seven-day scatter", "/api/analysis?start=2026-11-26&end=2026-12-02&include_points=1"],
  ["All history (points requested)", "/api/analysis?all=1&include_points=1"],
  ["Dashboard HEAD", "/", "HEAD"],
];
const baseline = (await import(baselineModule("src/worker.js"))).default;
const mf = new Miniflare({
  modules: true,
  script: "export default { fetch: () => new Response(null, { status: 204 }) };",
  compatibilityDate: "2025-01-01",
  cf: false,
  d1Databases: { DB: "shots-read-budget-fixture" },
  d1Persist: false,
});
const originalNow = Date.now;
try {
  const db = await mf.getD1Database("DB");
  const schema = await readFile(new URL("schema.sql", root), "utf8");
  await db.batch(schema.split(";").map((sql) => sql.trim()).filter(Boolean).map((sql) => db.prepare(sql)));
  const seed = await db.prepare(
    "WITH RECURSIVE d(day) AS (SELECT 0 UNION ALL SELECT day + 1 FROM d WHERE day + 1 < ?)," +
      " s(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM s WHERE n + 1 < ?)" +
      " INSERT INTO shots (id, created_at, shot_ms, brew_counter)" +
      " SELECT printf('fixture-%d-%d', day, n), ? + day * ? + 3600000 + n * 60000," +
      " 19000 + 700 * (n % 19), day * ? + n FROM d CROSS JOIN s",
  ).bind(DAYS, SHOTS_PER_DAY, TODAY_START - (DAYS - 1) * DAY, DAY, SHOTS_PER_DAY).run();
  assert.equal(seed.meta.changes, DAYS * SHOTS_PER_DAY);

  Date.now = () => NOW;
  const table = [];
  for (const [flow, path, method] of flows) {
    const before = await measure(baseline, db, path, method);
    const after = await measure(candidate, db, path, method);
    assert.equal(before.writes + after.writes, 0, flow + " does not write");
    assert.deepEqual(after.comparable, before.comparable, flow + " preserves data");
    table.push({ flow, SQL_before: before.statements, SQL_after: after.statements,
      reads_before: before.reads, reads_after: after.reads });
  }
  const sum = (field) => table.reduce((total, row) => total + row[field], 0);
  console.log("Local D1 workerd metadata, " + DAYS * SHOTS_PER_DAY + " synthetic shots; baseline " + BASELINE);
  console.table(table);
  console.log("Total rows read: " + sum("reads_before") + " → " + sum("reads_after") + " (" +
    ((1 - sum("reads_after") / sum("reads_before")) * 100).toFixed(1) + "% reduction); 0 route writes.");
  assert.deepEqual(table.filter((row) => row.reads_after > row.reads_before).map((row) => row.flow), [],
    "no benchmark flow should read more D1 rows than the baseline");
} finally {
  Date.now = originalNow;
  await mf.dispose();
}
