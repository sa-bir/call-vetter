-- Track record: who asked for each verdict, and fixed-horizon price snapshots.
-- source: 'user' (POST /api/vet, MCP) or 'auto' (the scheduled job picking tokens itself).
-- The source is also inside the hashed record for verdicts made after this migration.
ALTER TABLE verdicts ADD COLUMN source TEXT NOT NULL DEFAULT 'user';
ALTER TABLE verdicts ADD COLUMN channel TEXT;
UPDATE verdicts SET channel = json_extract(record_json, '$.channel') WHERE channel IS NULL;

-- Snapshots taken by the cron at +1h and +24h after the verdict (CoinGecko /tokens/multi).
-- status: 'ok' (price read), 'not_found' (CoinGecko no longer lists the token),
--         'missed' (the job did not run inside the window; never back-filled with a later price).
ALTER TABLE verdicts ADD COLUMN snap_1h_status TEXT;
ALTER TABLE verdicts ADD COLUMN snap_1h_at TEXT;
ALTER TABLE verdicts ADD COLUMN snap_1h_price REAL;
ALTER TABLE verdicts ADD COLUMN snap_1h_liquidity REAL;
ALTER TABLE verdicts ADD COLUMN snap_24h_status TEXT;
ALTER TABLE verdicts ADD COLUMN snap_24h_at TEXT;
ALTER TABLE verdicts ADD COLUMN snap_24h_price REAL;
ALTER TABLE verdicts ADD COLUMN snap_24h_liquidity REAL;

CREATE INDEX IF NOT EXISTS verdicts_source ON verdicts (source, created_at DESC);
