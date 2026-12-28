#!/bin/sh
set -eu
if [ -f /team-seed/ng_catalog.dump ]; then
  echo "[team-init] Restoring ng_catalog snapshot..."
  pg_restore -U postgres -d ng_catalog --no-comments /team-seed/ng_catalog.dump
  psql -U postgres -d ng_catalog -v ON_ERROR_STOP=1 -f /team-seed/03-review-rules.sql
  echo "[team-init] ng_catalog restored successfully."
fi
