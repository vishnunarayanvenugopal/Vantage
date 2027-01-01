# Vantage disaster recovery (cold rebuild)

One page. Use it when the VM is lost. Placeholders in `<angle brackets>` are yours to fill in. Never paste real values into this file or into git.

## What you need before a disaster

| Item | Where it lives | Notes |
|---|---|---|
| Code | `origin/main` | The repo is the only source of code. |
| Nightly DB dump | GCS `gs://<bucket>/backups/vantage-<stamp>.sql.zst` | Written at 02:30 UTC by `backup-to-gcs.sh`. |
| Per-user exports | GCS `gs://<bucket>/users/<folder>/` | Written at 02:35 UTC by `vantage-per-user-backup.cron`. |
| Drive mirror | Your Drive, `AppData/Vantage/Backups/` | Written by `sync-backups-to-gdrive.sh` (rclone). **No cron runs it on the current VM yet;** install one if you want a daily copy. |
| `VANTAGE_TOKEN_ENCRYPTION_KEY` | Your password manager, offline copy | **Not in git, not in GCS, not in Drive.** Without it, connected Google accounts cannot be decrypted. |
| Secrets in `/etc/vantage/*.env` | Your password manager | `vantage.env`, `telegram.env`, `backup.env`, and `personal.json`. |

## 1. Provision a new VM

1. Run `deploy/gcp/provision-vm.sh` with `GCP_PROJECT` set. It reserves a static IP, opens ports 80 and 443, and creates the backup bucket and the VM.
2. Create a DNS A record for `<your-domain>` pointing at the static IP.
3. Copy the repo to `/opt/vantage` from `origin/main`. Keep the owner and mode the same as the rest of the tree (mode 644 for files).

## 2. Install the server (packages, proxy, cron)

1. Run `sudo VANTAGE_DOMAIN=<your-domain> GCS_BUCKET=gs://<bucket> bash /opt/vantage/deploy/gcp/setup-server.sh`. It installs Node 22, Postgres 16 and Caddy, renders `deploy/gcp/Caddyfile` with your domain, and installs the nightly dump cron.
2. Create the runtime database role, which the dump's grants need. Use the same statement as `bootstrap-prod.sh` step 3 (`CREATE ROLE health_personal_runtime LOGIN PASSWORD '<generated>'`), and keep the password in `/etc/vantage/vantage.env`.
3. Write `/etc/vantage/vantage.env`, `/etc/vantage/telegram.env`, `/etc/vantage/backup.env` (`GCS_BUCKET=gs://<bucket>`), and `/etc/vantage/personal.json` (mode 600) from the password manager. Use the names in `.env.example`.
   - **`bootstrap-prod.sh` overwrites `vantage.env` and `personal.json`.** Do not run it on a rebuild that has a dump to restore. Its migration step would leave tables behind, and step 4 would refuse the restore.

## 3. Install the services

1. `sudo install -m 644 /opt/vantage/deploy/gcp/vantage-telegram.service /opt/vantage/deploy/gcp/voyage-assistant.service /etc/systemd/system/` (the `vantage.service` unit comes from `bootstrap-prod.sh` and keeps its own file).
2. `sudo install -m 644 /opt/vantage/deploy/gcp/vantage-per-user-backup.cron /etc/cron.d/vantage-per-user-backup`.
3. `sudo systemctl daemon-reload`. Do not start the services yet.

## 4. Restore the data, then catch up the migrations

1. Pick the newest dump: `gsutil ls gs://<bucket>/backups/ | tail -1`.
2. Run `sudo bash /opt/vantage/deploy/gcp/restore-from-gcs.sh gs://<bucket>/backups/vantage-<stamp>.sql.zst --confirm-restore`.
   - The script refuses to run if the database already has tables, so it only restores into an empty database. It checks the archive with `zstd -t` and restores in one transaction, so a failure leaves nothing behind.
3. Catch up the migrations. The dump already contains every migration that had run when it was taken. Only migrations added to `origin/main` after that date are missing. Apply just those with `sudo -u postgres psql -v ON_ERROR_STOP=1 -f <file>`, in numeric order. **Do not re-run the whole set:** several files use plain `CREATE` or `ALTER` without `IF NOT EXISTS`, so a re-run can fail partway. Then re-run the `GRANT` lines from `bootstrap-prod.sh` step 3 so the runtime role can reach every table.
4. Start: `sudo systemctl enable --now vantage vantage-telegram voyage-assistant`, then `sudo systemctl restart caddy`. Check `curl -sI https://<your-domain>/` returns 200.

**No dump at all?** Run every migration on the empty database, in this order, exactly as `bootstrap-prod.sh` does: `governance/phase-1/001-health.sql`, then `governance/personal-stable/001` and `002`, then `governance/phase-3a/delegated-policy.sql`, then `governance/personal-stable/003` through `048` in numeric order. Then run the grants. Migration `048` itself is guarded for re-runs (`IF NOT EXISTS`). The rest of the set was not checked one by one, so run it once on an empty database only. Data is lost on this path, but the code and schema come back.

## 4. Drive Vault backup and restore

- The connected-account tokens are stored in the database (`personal_profile`), encrypted with `VANTAGE_TOKEN_ENCRYPTION_KEY`. The nightly database dump carries them, so a restore in step 3 brings them back.
- They decrypt only with the **same key**. Restore the key first, then the data. If the key is lost, each person must reconnect their Google accounts.
- Drive mirror: `sync-backups-to-gdrive.sh` keeps 30 days of dumps in Drive (its default). Use it as a second copy if the GCS bucket is unavailable. Restore it the same way as a GCS dump after downloading the `.sql.zst` file.

## 5. Encryption key: back up and recover

- The key in use is the value of `VANTAGE_TOKEN_ENCRYPTION_KEY`. If that is unset, the code falls back to `SESSION_SECRET`, then `AUTH0_CLIENT_SECRET`. **Back up whichever value is actually in use.** Check on the running server, and record it in the password manager.
- Store one offline copy in the password manager. Never store it beside the dumps.
- To recover: write it into `/etc/vantage/vantage.env` before the first start. Changing the key after data is encrypted makes those tokens unreadable.

## 6. Checks before you call it done

- `https://<your-domain>/` returns 200.
- `https://<your-domain>/mcp` returns 405 to a GET, and 401 to a POST without a token.
- `systemctl is-active postgresql@16-main vantage vantage-telegram voyage-assistant caddy` prints `active` five times.
- A test person can sign in and see their tables.
