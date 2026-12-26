#!/usr/bin/env bash
set -euo pipefail

# Daily disaster-recovery mirror to Google Drive through rclone. No secrets live in this file.
#
# Environment:
#   VANTAGE_GDRIVE_REMOTE       rclone remote for the operator's own Drive (name only, e.g. "mydrive"). Required for the database dump.
#   VANTAGE_GDRIVE_ROOT         folder inside the remote. Default: AppData/Vantage
#   VANTAGE_DRIVE_REMOTES_FILE  optional JSON map of user -> that user's own rclone remote.
#                               Default: /etc/vantage/drive-remotes.json
#                               Accepts {"alice":"alice-drive"} or {"users":{"alice":"alice-drive"}}.
#   VANTAGE_USER_EXPORT_DIR     where per-user JSON exports are written (see backup-per-user.mjs). Default: /var/backups/vantage-users
#   VANTAGE_DB_RETENTION_DAYS   how long daily dumps stay in Drive. Default: 30
#   VANTAGE_PG_DUMP_CMD         command that prints a full dump to stdout. Default: sudo -u postgres pg_dump -d postgres
#
# Layout in Drive:
#   <remote>:<root>/Backups/Daily-DB/vantage-<stamp>.sql.zst
#   <user_remote>:<root>/Backups/Per-User-Exports/<user-folder>/...
#
# A user's export only ever goes to the remote listed for that user. A user with no entry is skipped, never sent to a shared remote.

ROOT="${VANTAGE_GDRIVE_ROOT:-AppData/Vantage}"
ROOT="${ROOT#/}"; ROOT="${ROOT%/}"
REMOTES_FILE="${VANTAGE_DRIVE_REMOTES_FILE:-/etc/vantage/drive-remotes.json}"
EXPORT_DIR="${VANTAGE_USER_EXPORT_DIR:-/var/backups/vantage-users}"
RETENTION_DAYS="${VANTAGE_DB_RETENTION_DAYS:-30}"
PG_DUMP_CMD="${VANTAGE_PG_DUMP_CMD:-sudo -u postgres pg_dump -d postgres}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

command -v rclone >/dev/null || { echo "rclone is not installed" >&2; exit 1; }

strip_colon() { local r="${1%:}"; printf '%s' "$r"; }
failures=0

# 1. Full database dump -> operator remote, 30-day retention
if [ -n "${VANTAGE_GDRIVE_REMOTE:-}" ]; then
  REMOTE="$(strip_colon "$VANTAGE_GDRIVE_REMOTE")"
  command -v zstd >/dev/null || { echo "zstd is not installed" >&2; exit 1; }
  TMP="$(mktemp "/tmp/vantage-${STAMP}.XXXXXX.sql.zst")"
  trap 'rm -f "$TMP"' EXIT
  # shellcheck disable=SC2086
  $PG_DUMP_CMD | zstd -T0 -9 -o "$TMP" -f
  DB_DIR="${REMOTE}:${ROOT}/Backups/Daily-DB"
  rclone copyto "$TMP" "${DB_DIR}/vantage-${STAMP}.sql.zst"
  rclone delete "$DB_DIR" --min-age "${RETENTION_DAYS}d" || echo "retention sweep failed (non-fatal)" >&2
  echo "Database dump uploaded to ${DB_DIR}/vantage-${STAMP}.sql.zst"
else
  echo "VANTAGE_GDRIVE_REMOTE not set: skipping the database dump" >&2
  failures=$((failures + 1))
fi

# 2. Per-user JSON exports -> each user's own remote
if [ -f "$REMOTES_FILE" ] && [ -d "$EXPORT_DIR" ]; then
  command -v node >/dev/null || { echo "node is required to read ${REMOTES_FILE}" >&2; exit 1; }
  # Prints "<folder>\t<remote>" per user. The folder name matches backup-per-user.mjs.
  while IFS=$'\t' read -r folder user_remote; do
    [ -n "$folder" ] && [ -n "$user_remote" ] || continue
    src="${EXPORT_DIR}/${folder}"
    [ -d "$src" ] || { echo "no export folder for ${folder}, skipping" >&2; continue; }
    dest="$(strip_colon "$user_remote"):${ROOT}/Backups/Per-User-Exports/${folder}"
    if rclone copy "$src" "$dest" --exclude '_product-telemetry/**'; then
      echo "Exported ${folder} -> ${dest}"
    else
      echo "Export for ${folder} failed" >&2
      failures=$((failures + 1))
    fi
  done < <(node -e '
    const fs = require("fs");
    const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const map = raw && typeof raw.users === "object" && raw.users ? raw.users : raw;
    const safe = n => String(n || "unknown").toLowerCase().replace(/[^a-z0-9._@-]/g, "_");
    for (const [user, remote] of Object.entries(map)) {
      if (typeof remote === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}:?$/.test(remote.trim())) {
        console.log(safe(user) + "\t" + remote.trim());
      }
    }
  ' "$REMOTES_FILE")
else
  echo "No per-user remote map (${REMOTES_FILE}) or export dir (${EXPORT_DIR}): skipping per-user exports" >&2
fi

[ "$failures" -eq 0 ] || exit 1
