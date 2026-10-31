-- Additive migration; leaves funding metrics, auctions and schedules unchanged.
CREATE TABLE IF NOT EXISTS xccy_observations (
  business_date TEXT PRIMARY KEY,
  basis_bp REAL,
  imm_start TEXT,
  imm_end TEXT,
  maturity_source TEXT NOT NULL CHECK (maturity_source IN ('api','methodology','unverified')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('api','public_csv')),
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((imm_start IS NULL AND imm_end IS NULL AND maturity_source='unverified') OR
         (imm_start IS NOT NULL AND imm_end IS NOT NULL AND business_date < imm_start AND imm_start < imm_end))
);
CREATE TABLE IF NOT EXISTS xccy_collection_state (
  product TEXT PRIMARY KEY CHECK (product = 'XEURBI'),
  state TEXT NOT NULL,
  last_attempt_at TEXT NOT NULL,
  last_success_at TEXT,
  observations INTEGER,
  source_kind TEXT,
  api_error TEXT
);
