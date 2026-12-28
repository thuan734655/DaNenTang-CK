/**
 * Exact SQLite device schema mirrored from database/sqlite/001_device.sql (PRAGMA user_version = 1).
 * Maintained by SCAN-01 / ID-02 / KB-05. Keep synchronized with database/sqlite/001_device.sql.
 */
export const DEVICE_SCHEMA_VERSION = 1;

export const DEVICE_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS vault (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    account_id TEXT NOT NULL UNIQUE, device_id TEXT NOT NULL,
    cursor_no INTEGER NOT NULL DEFAULT 0 CHECK(cursor_no>=0),
    current_epoch INTEGER NOT NULL CHECK(current_epoch>=0),
    nonce_prefix INTEGER CHECK(nonce_prefix BETWEEN 1 AND 2147483647),
    last_counter INTEGER NOT NULL DEFAULT 0 CHECK(last_counter>=0),
    last_storage_counter INTEGER NOT NULL DEFAULT 0 CHECK(last_storage_counter>=0),
    highest_release_seen INTEGER NOT NULL DEFAULT 0 CHECK(highest_release_seen>=0)
  ) STRICT;`,

  `CREATE TABLE IF NOT EXISTS lookup_cache (
    market TEXT NOT NULL, gtin14 TEXT NOT NULL CHECK(length(gtin14)=14 AND gtin14 NOT GLOB '*[^0-9]*'),
    etag TEXT NOT NULL, verified_until INTEGER NOT NULL, received_at INTEGER NOT NULL,
    lookup_status TEXT NOT NULL CHECK(lookup_status IN ('found','ambiguous','needs_verification','not_found')),
    payload TEXT NOT NULL CHECK(json_valid(payload)), PRIMARY KEY(market,gtin14)
  ) STRICT;`,

  `CREATE TABLE IF NOT EXISTS knowledge_package (
    release_no INTEGER PRIMARY KEY CHECK(release_no>0), schema_version INTEGER NOT NULL CHECK(schema_version>0),
    digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
    manifest BLOB NOT NULL, signature BLOB NOT NULL CHECK(length(signature)=64), key_id TEXT NOT NULL,
    package_bytes BLOB NOT NULL, effective_at INTEGER NOT NULL, installed_at INTEGER NOT NULL,
    withdrawn INTEGER NOT NULL DEFAULT 0 CHECK(withdrawn IN (0,1))
  ) STRICT;`,

  `CREATE TABLE IF NOT EXISTS active_package (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    release_no INTEGER NOT NULL REFERENCES knowledge_package
  ) STRICT;`,

  `CREATE TABLE IF NOT EXISTS profile (
    profile_id TEXT PRIMARY KEY, server_rev INTEGER NOT NULL DEFAULT 0 CHECK(server_rev>=0),
    local_version INTEGER NOT NULL CHECK(local_version>0),
    deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),
    sealed_snapshot BLOB NOT NULL CHECK(length(sealed_snapshot)>=28)
  ) STRICT;`,

  `CREATE TABLE IF NOT EXISTS outbox (
    queue_no INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT NOT NULL UNIQUE,
    profile_id TEXT NOT NULL REFERENCES profile, base_rev INTEGER NOT NULL CHECK(base_rev>=0),
    local_version INTEGER NOT NULL CHECK(local_version>0),
    kind TEXT NOT NULL CHECK(kind IN ('put','delete')), epoch INTEGER NOT NULL CHECK(epoch>0),
    schema_version INTEGER NOT NULL CHECK(schema_version=1),
    nonce BLOB NOT NULL CHECK(length(nonce)=12), ciphertext BLOB NOT NULL CHECK(length(ciphertext)>=16),
    resolves TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(resolves) AND json_type(resolves)='array'),
    state TEXT NOT NULL CHECK(state IN ('pending','sending','blocked')), attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
    UNIQUE(epoch,nonce)
  ) STRICT;`,

  `CREATE INDEX IF NOT EXISTS send_queue ON outbox(profile_id,queue_no);`,

  `CREATE TABLE IF NOT EXISTS conflict (
    conflict_op TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profile,
    at_head_rev INTEGER NOT NULL CHECK(at_head_rev>0),
    sealed_branch BLOB NOT NULL CHECK(length(sealed_branch)>=28)
  ) STRICT;`,

  `CREATE TABLE IF NOT EXISTS daily_confirmation (
    profile_id TEXT NOT NULL REFERENCES profile ON DELETE CASCADE, entry_id TEXT NOT NULL,
    sealed_body BLOB NOT NULL CHECK(length(sealed_body)>=28), PRIMARY KEY(profile_id,entry_id)
  ) STRICT;`,

  `CREATE TABLE IF NOT EXISTS scan (
    scan_id TEXT PRIMARY KEY, sealed_input BLOB NOT NULL CHECK(length(sealed_input)>=28),
    created_at INTEGER NOT NULL
  ) STRICT;`,

  `CREATE TABLE IF NOT EXISTS scan_result (
    scan_id TEXT NOT NULL REFERENCES scan ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES profile ON DELETE CASCADE,
    input_version INTEGER NOT NULL CHECK(input_version>0),
    sealed_result BLOB NOT NULL CHECK(length(sealed_result)>=28), PRIMARY KEY(scan_id,profile_id)
  ) STRICT;`,

  `CREATE TABLE IF NOT EXISTS ocr_region (
    scan_id TEXT NOT NULL REFERENCES scan ON DELETE CASCADE, region_id TEXT NOT NULL,
    sealed_evidence BLOB NOT NULL CHECK(length(sealed_evidence)>=28), PRIMARY KEY(scan_id,region_id)
  ) STRICT;`,

  `CREATE TRIGGER IF NOT EXISTS activate_live_package BEFORE INSERT ON active_package
  WHEN EXISTS(SELECT 1 FROM knowledge_package WHERE release_no=NEW.release_no AND
              (withdrawn=1 OR effective_at>unixepoch()))
  BEGIN SELECT RAISE(ABORT,'package_not_active'); END;`,

  `CREATE TRIGGER IF NOT EXISTS switch_live_package BEFORE UPDATE OF release_no ON active_package
  WHEN EXISTS(SELECT 1 FROM knowledge_package WHERE release_no=NEW.release_no AND
              (withdrawn=1 OR effective_at>unixepoch()))
  BEGIN SELECT RAISE(ABORT,'package_not_active'); END;`,

  `CREATE TRIGGER IF NOT EXISTS withdraw_active AFTER UPDATE OF withdrawn ON knowledge_package WHEN NEW.withdrawn=1
  BEGIN DELETE FROM active_package WHERE release_no=NEW.release_no; END;`,
];
