#!/usr/bin/env bash
# Securely configures TELEGRAM_BOT_TOKEN on a target VM without echoing secrets to terminal or chat.
set -euo pipefail

: "${VANTAGE_VM:?Set VANTAGE_VM (target Compute Engine instance name)}"
: "${VANTAGE_GCP_ZONE:?Set VANTAGE_GCP_ZONE (target GCP zone)}"
: "${VANTAGE_GCP_PROJECT:?Set VANTAGE_GCP_PROJECT (target GCP project ID)}"
PUBLIC_URL="${VANTAGE_PUBLIC_URL:-https://vantage.example.com}"

printf "Paste your @BotFather TELEGRAM_BOT_TOKEN (input is hidden): "
read -rs TG_TOK
echo ""

if [[ ! "$TG_TOK" =~ ^[0-9]{6,14}:[A-Za-z0-9_-]{25,}$ ]]; then
  echo "Error: Token format does not match @BotFather token (<digits>:<secret>). Nothing changed." >&2
  exit 1
fi

# Verify token with Telegram getMe before saving
BOT_USER=$(python3 -c '
import json, sys, urllib.request
tok = sys.stdin.read().strip()
with urllib.request.urlopen(f"https://api.telegram.org/bot{tok}/getMe", timeout=10) as r:
    d = json.loads(r.read().decode())
    if not d.get("ok"):
        sys.exit(1)
    print(d["result"]["username"])
' <<<"$TG_TOK") || {
  echo "Error: Telegram rejected that token (getMe failed)." >&2
  exit 1
}

# Upload securely via stdin to /etc/vantage/telegram.env (0600) on target VM and start service
gcloud compute ssh "$VANTAGE_VM" --zone="$VANTAGE_GCP_ZONE" --project="$VANTAGE_GCP_PROJECT" \
  --command="sudo mkdir -p /etc/vantage /var/lib/vantage && sudo tee /etc/vantage/telegram.env >/dev/null && sudo chmod 600 /etc/vantage/telegram.env && sudo systemctl daemon-reload && sudo systemctl enable --now vantage-telegram.service && sudo systemctl restart vantage-telegram.service && sleep 1 && sudo systemctl is-active vantage-telegram.service" \
  <<<"$(printf 'TELEGRAM_BOT_TOKEN=%s\nVANTAGE_PUBLIC_URL=%s\n' "$TG_TOK" "$PUBLIC_URL")"

echo ""
echo "Connected! Bot is LIVE at: https://t.me/${BOT_USER}"
echo "Next: Open ${PUBLIC_URL}/personal-dashboard -> Settings -> Devices & Connectors -> click 'Get 6-Digit Adapter Code' and send /pair <code> to @${BOT_USER}!"
