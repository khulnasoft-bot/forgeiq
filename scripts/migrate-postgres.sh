#!/usr/bin/env sh
set -eu

database_url="${FORGEIQ_POSTGRES_URL:-${DATABASE_URL:-}}"
if [ -z "$database_url" ]; then
  echo "FORGEIQ_POSTGRES_URL or DATABASE_URL is required." >&2
  exit 2
fi

server_version="$(psql "$database_url" -X -v ON_ERROR_STOP=1 -tAc "SHOW server_version_num")"
if [ "$server_version" -lt 160000 ]; then
  echo "ForgeIQ PostgreSQL migrations require PostgreSQL 16 or newer (found $server_version)." >&2
  exit 2
fi

for migration in \
  packages/github/migrations/001_github_review_queue.sql \
  packages/github/migrations/002_github_review_queue_fencing.sql \
  packages/github/migrations/003_github_review_worker_heartbeats.sql \
  packages/github/migrations/004_forgeiq_platform_audit.sql \
  packages/github/migrations/005_remediation_audit.sql \
  packages/github/migrations/006_forgeiq_publication_intents.sql \
  packages/github/migrations/007_phase3_multi_tenant.sql
do
  psql "$database_url" -X -v ON_ERROR_STOP=1 -f "$migration"
done
