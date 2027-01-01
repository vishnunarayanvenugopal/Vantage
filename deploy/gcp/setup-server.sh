#!/usr/bin/env bash
set -euo pipefail

# Runs on the Ubuntu 24.04 GCP VM to install Node 22, pnpm, Postgres 16, Caddy,
# configure Vantage as a systemd service on 127.0.0.1:4180, and schedule nightly GCS backups.
: "${VANTAGE_DOMAIN:?Set VANTAGE_DOMAIN to the DNS name that points at this VM (e.g. vantage.example.com)}"
: "${GCS_BUCKET:?Set GCS_BUCKET (e.g. gs://vantage-backups-myproject)}"

export DEBIAN_FRONTEND=noninteractive
sudo apt-get update
sudo apt-get install -y curl gnupg ca-certificates zstd postgresql-16 postgresql-client-16 debian-keyring debian-archive-keyring apt-transport-https

# Install Node 22
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
sudo corepack enable

# Install Caddy (auto Let's Encrypt HTTPS)
if ! command -v caddy >/dev/null 2>&1; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
  sudo apt-get update && sudo apt-get install -y caddy
fi

# Configure Caddy from the committed template: only the domain placeholder is filled in
sed "s|{\$VANTAGE_DOMAIN}|${VANTAGE_DOMAIN}|g" /opt/vantage/deploy/gcp/Caddyfile | sudo tee /etc/caddy/Caddyfile >/dev/null
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl enable --now caddy
sudo systemctl reload caddy

# Nightly 02:30 UTC Postgres -> GCS backup cron
sudo install -m 755 /opt/vantage/deploy/gcp/backup-to-gcs.sh /usr/local/bin/vantage-backup-gcs.sh
echo "30 2 * * * root GCS_BUCKET=${GCS_BUCKET} /usr/local/bin/vantage-backup-gcs.sh >> /var/log/vantage-backup.log 2>&1" | sudo tee /etc/cron.d/vantage-backup >/dev/null
sudo chmod 644 /etc/cron.d/vantage-backup

echo "Server prerequisites, Caddy HTTPS (${VANTAGE_DOMAIN}), Postgres 16, and nightly GCS backup cron are ready."
