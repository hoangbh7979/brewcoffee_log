-- Bootstrap a fresh local D1 database with the production shots schema.
CREATE TABLE IF NOT EXISTS shots (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  shot_ms INTEGER NOT NULL,
  brew_counter INTEGER,
  avg_ms INTEGER,
  payload TEXT,
  boiler_temp REAL CHECK (boiler_temp IS NULL OR (boiler_temp >= 0 AND boiler_temp <= 150))
);

CREATE INDEX IF NOT EXISTS idx_shots_created_at
ON shots (created_at DESC);
