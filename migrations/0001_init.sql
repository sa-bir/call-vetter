-- Verdicts: one row per vetted call. record_json is the exact record whose SHA-256 is in the memo.
CREATE TABLE IF NOT EXISTS verdicts (
  id TEXT PRIMARY KEY,
  mint TEXT NOT NULL,
  symbol TEXT,
  decision TEXT NOT NULL,
  confidence REAL NOT NULL,
  price_usd REAL,
  created_at TEXT NOT NULL,
  record_json TEXT NOT NULL,
  hash TEXT NOT NULL,
  memo TEXT NOT NULL,
  signature TEXT,
  explorer_url TEXT,
  memo_error TEXT,
  steps_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS verdicts_created ON verdicts (created_at DESC);
CREATE INDEX IF NOT EXISTS verdicts_mint ON verdicts (mint, created_at DESC);

-- Per-IP rate limit for POST /api/vet (each vet costs a model run).
CREATE TABLE IF NOT EXISTS rate (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
