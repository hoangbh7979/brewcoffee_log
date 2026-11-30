import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const SCHEMA_SQL = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

function initialize(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(SCHEMA_SQL);
  return db;
}

test("schema creates only the shots table and its production index", (t) => {
  const db = initialize(t);
  const objects = db.prepare(`
    SELECT type, name, tbl_name FROM sqlite_schema
    WHERE name <> 'sqlite_autoindex_shots_1'
    ORDER BY type, name
  `).all();
  assert.deepEqual(objects.map(({ type, name, tbl_name }) => [type, name, tbl_name]), [
    ["index", "idx_shots_created_at", "shots"],
    ["table", "shots", "shots"],
  ]);

  const columns = db.prepare("PRAGMA table_info(shots)").all();
  assert.deepEqual(columns.map(({ name, type, notnull, dflt_value, pk }) => [name, type, notnull, dflt_value, pk]), [
    ["id", "TEXT", 0, null, 1],
    ["created_at", "INTEGER", 1, null, 0],
    ["shot_ms", "INTEGER", 1, null, 0],
    ["brew_counter", "INTEGER", 0, null, 0],
    ["avg_ms", "INTEGER", 0, null, 0],
    ["payload", "TEXT", 0, null, 0],
    ["boiler_temp", "REAL", 0, null, 0],
  ]);
  const indexKeys = db.prepare("PRAGMA index_xinfo(idx_shots_created_at)").all().filter((column) => column.key === 1);
  assert.deepEqual(indexKeys.map(({ name, desc }) => [name, desc]), [["created_at", 1]]);
});

test("reapplying the schema preserves raw shots and allows nullable, bounded boiler temperatures", (t) => {
  const db = initialize(t);
  const createdAt = Date.parse("2026-08-04T17:00:00Z");
  const payload = '{"shot_ms":25400,"brew_counter":124,"avg_ms":24600}';
  const legacyInsert = db.prepare(`
    INSERT OR IGNORE INTO shots (id, created_at, shot_ms, brew_counter, avg_ms, payload)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const args = ["legacy-shot", createdAt, 25_400, 124, 24_600, payload];
  assert.equal(legacyInsert.run(...args).changes, 1);
  assert.equal(legacyInsert.run(...args).changes, 0);

  const insertTemperature = db.prepare(`
    INSERT INTO shots (id, created_at, shot_ms, boiler_temp) VALUES (?, ?, ?, ?)
  `);
  insertTemperature.run("low", createdAt + 1, 25_000, 0);
  insertTemperature.run("measured", createdAt + 2, 25_000, 93.25);
  insertTemperature.run("high", createdAt + 3, 25_000, 150);
  for (const temperature of [-0.01, 150.01]) {
    assert.throws(() => insertTemperature.run("invalid", createdAt + 4, 25_000, temperature), /CHECK constraint failed/);
  }

  const shots = () => db.prepare("SELECT * FROM shots ORDER BY created_at, id").all();
  const original = shots();
  assert.deepEqual({ ...original[0] }, {
    id: "legacy-shot", created_at: createdAt, shot_ms: 25_400, brew_counter: 124, avg_ms: 24_600,
    payload, boiler_temp: null,
  });
  assert.deepEqual(original.slice(1).map((shot) => [shot.boiler_temp, shot.payload]), [[0, null], [93.25, null], [150, null]]);

  db.exec(SCHEMA_SQL);
  assert.deepEqual(shots(), original);
});
