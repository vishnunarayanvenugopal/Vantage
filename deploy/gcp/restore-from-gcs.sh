#!/usr/bin/env bash
# Restore the Vantage Postgres database from a nightly .sql.zst dump in GCS.
#
# Usage (run on the VM, as a user with sudo):
#   restore-from-gcs.sh gs://BUCKET/backups/vantage-STAMP.sql.zst --confirm-restore
#
# Safety rules:
#   - Refuses to run without the --confirm-restore flag.
#   - Tests the archive with zstd before touching the database.
#   - Refuses if schema public already has tables, so live data is never overwritten.
#   - Runs in one transaction (ON_ERROR_STOP), so a failure leaves the database empty.
#   - Refuses if the runtime role that the dump's GRANTs need does not exist yet.
set -euo pipefail

SRC="${1:-}"
FLAG="${2:-}"
RUNTIME_ROLE="${VANTAGE_RUNTIME_ROLE:-health_personal_runtime}"

usage() {
  echo "Usage: $0 gs://BUCKET/PATH/vantage-STAMP.sql.zst --confirm-restore" >&2
  exit 2
}

[ -n "$SRC" ] && [ "$FLAG" = "--confirm-restore" ] || usage
case "$SRC" in
  gs://*.sql.zst) ;;
  *) echo "Error: source must be a gs://...sql.zst object." >&2; exit 2 ;;
esac

command -v gsutil >/dev/null || { echo "Error: gsutil not found (Google Cloud SDK)." >&2; exit 1; }
command -v zstd >/dev/null || { echo "Error: zstd not found." >&2; exit 1; }

WORK="$(mktemp -d /tmp/vantage-restore.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
LOCAL="$WORK/dump.sql.zst"

echo "Downloading ${SRC} ..."
gsutil cp "$SRC" "$LOCAL"

echo "Checking archive integrity ..."
zstd -t -q "$LOCAL"

# Target must be empty: the schema must have no tables, and the runtime role must exist.
TABLES="$(sudo -u postgres psql -d postgres -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'")"
if [ "$TABLES" != "0" ]; then
  echo "Error: database already has ${TABLES} tables in schema public. Refusing to restore over live data." >&2
  echo "Move it aside first (see the disaster-recovery runbook), then run this again." >&2
  exit 1
fi
ROLE_OK="$(sudo -u postgres psql -d postgres -tAc "SELECT count(*) FROM pg_roles WHERE rolname = '${RUNTIME_ROLE}'")"
if [ "$ROLE_OK" != "1" ]; then
  echo "Error: role ${RUNTIME_ROLE} does not exist. Create it first (bootstrap-prod.sh step 3)." >&2
  exit 1
fi

echo "Restoring into database postgres ..."
zstd -dc "$LOCAL" | sudo -u postgres psql -d postgres -v ON_ERROR_STOP=1 -q --single-transaction

echo "Restore finished. Next: restart vantage and vantage-telegram, then check https://<your-domain>/ and /mcp."
