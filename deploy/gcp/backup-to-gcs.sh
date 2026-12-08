#!/usr/bin/env bash
set -euo pipefail

# Nightly compressed Postgres backup to Google Cloud Storage (S3-compatible object storage).
# Requires: pg_dump, zstd, gcloud (with VM service account having roles/storage.objectCreator on GCS_BUCKET).
: "${GCS_BUCKET:?Set GCS_BUCKET (e.g. gs://vantage-backups-12345)}"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP="/tmp/vantage-${STAMP}.sql.zst"
trap 'rm -f "$TMP"' EXIT

sudo -u postgres pg_dump -d postgres | zstd -T0 -9 -o "$TMP"
gcloud storage cp "$TMP" "${GCS_BUCKET}/backups/vantage-${STAMP}.sql.zst"
echo "Uploaded backup to ${GCS_BUCKET}/backups/vantage-${STAMP}.sql.zst"
