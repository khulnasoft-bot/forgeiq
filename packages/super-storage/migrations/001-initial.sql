PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES(1,datetime('now'));
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, commit_sha TEXT, branch TEXT,
  fingerprint TEXT NOT NULL, created_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('building','complete','failed')),
  file_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_snapshots_repo_created ON snapshots(repository_id, created_at DESC);
CREATE TABLE IF NOT EXISTS files (
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  path TEXT NOT NULL, content_hash TEXT NOT NULL, language TEXT NOT NULL,
  size_bytes INTEGER NOT NULL, analysis_json TEXT NOT NULL,
  PRIMARY KEY(snapshot_id, path)
);
CREATE INDEX IF NOT EXISTS idx_files_hash ON files(content_hash);
CREATE TABLE IF NOT EXISTS symbols (
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  path TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
  start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
  exported INTEGER NOT NULL, signature TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(snapshot_id, path, name, start_line)
);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
CREATE TABLE IF NOT EXISTS edges (
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  source_path TEXT NOT NULL, target_specifier TEXT NOT NULL, target_path TEXT, edge_kind TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(snapshot_id, source_path);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(snapshot_id, target_path);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, snapshot_id TEXT NOT NULL,
  type TEXT NOT NULL, schema_version TEXT NOT NULL, content_hash TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','committed','quarantined')),
  parent_ids_json TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY(snapshot_id) REFERENCES snapshots(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_artifacts_snapshot ON artifacts(snapshot_id, type, status);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL,
  value TEXT NOT NULL, evidence_json TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT
);
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  id UNINDEXED, snapshot_id UNINDEXED, kind, path, title, body, tokenize='unicode61'
);
