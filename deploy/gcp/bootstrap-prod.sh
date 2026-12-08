#!/usr/bin/env bash
set -euo pipefail

: "${VANTAGE_DOMAIN:?Set VANTAGE_DOMAIN}"
: "${GCS_BUCKET:?Set GCS_BUCKET}"
: "${VANTAGE_USER:?Set VANTAGE_USER}"
: "${VANTAGE_PASS:?Set VANTAGE_PASS}"
WORKSPACE="${VANTAGE_WORKSPACE:?Set VANTAGE_WORKSPACE before running bootstrap-prod.sh}"

# 1. Install OS packages, Node 22, Postgres 16, Caddy, backup cron
bash /opt/vantage/deploy/gcp/setup-server.sh

# 2. Install workspace dependencies
cd /opt/vantage
pnpm install --frozen-lockfile

# 3. Provision Postgres 16 schema, runtime role, and restore personal snapshot
DB_RUNTIME_PASS="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
sudo -u postgres psql -v ON_ERROR_STOP=1 -f /opt/vantage/governance/phase-1/001-health.sql
sudo -u postgres psql -v ON_ERROR_STOP=1 -c "DO \$\$ BEGIN CREATE ROLE health_personal_runtime LOGIN PASSWORD '${DB_RUNTIME_PASS}'; EXCEPTION WHEN duplicate_object THEN ALTER ROLE health_personal_runtime PASSWORD '${DB_RUNTIME_PASS}'; END \$\$;"

# Apply personal-stable migrations in numeric order + delegated-policy.sql
node -e '
const fs = require("fs");
const { execFileSync } = require("child_process");
const rank = (n) => { const m = /^(\d+)/.exec(n)?.[1]; return m === undefined ? Infinity : Number(m); };
const files = fs.readdirSync("governance/personal-stable").filter(n => n.endsWith(".sql")).sort((a,b) => (rank(a)-rank(b)) || (a<b?-1:1));
let delegated = false;
for (const name of files) {
  const order = rank(name);
  if (!delegated && !(order <= 2)) {
    execFileSync("sudo", ["-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-f", "governance/phase-3a/delegated-policy.sql"], { stdio: "inherit" });
    delegated = true;
  }
  execFileSync("sudo", ["-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-f", `governance/personal-stable/${name}`], { stdio: "inherit" });
}
if (!delegated) execFileSync("sudo", ["-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-f", "governance/phase-3a/delegated-policy.sql"], { stdio: "inherit" });
'

sudo -u postgres psql -v ON_ERROR_STOP=1 -c "INSERT INTO personal_runtime_owner(workspace,owner) VALUES('${WORKSPACE}','${VANTAGE_USER}') ON CONFLICT(workspace) DO UPDATE SET owner=EXCLUDED.owner;"
sudo -u postgres psql -v ON_ERROR_STOP=1 -c "INSERT INTO runtime_identity(role_name,workspace) VALUES ('health_personal_runtime','${WORKSPACE}') ON CONFLICT(role_name) DO UPDATE SET workspace=EXCLUDED.workspace;"
sudo -u postgres psql -v ON_ERROR_STOP=1 -c "INSERT INTO personal_release(id,workspace,build_version,bundle_digest,default_layout_revision,appearance_revision,schema_version,approved_by,status) VALUES ('personal-stable-1','${WORKSPACE}','personal-stable-1','sha256:gcp-prod',0,0,1,'owner-review','active') ON CONFLICT(id) DO UPDATE SET workspace=EXCLUDED.workspace,status='active';"
sudo -u postgres psql -v ON_ERROR_STOP=1 -c "GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO health_personal_runtime;"
sudo -u postgres psql -v ON_ERROR_STOP=1 -c "GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO health_personal_runtime;"

# Restore snapshot if present
if [ -f /opt/vantage/snapshots/personal-data-snapshot.sql ]; then
  node -e '
  const fs = require("fs");
  const { execFileSync } = require("child_process");
  const sql = fs.readFileSync("/opt/vantage/snapshots/personal-data-snapshot.sql", "utf8");
  const tables = [...new Set([...sql.matchAll(/^COPY public\.([a-z0-9_]+) /gm)].map(m => `public.${m[1]}`))];
  execFileSync("sudo", ["-u", "postgres", "psql", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
    input: `BEGIN;\nTRUNCATE TABLE ${tables.join(", ")} RESTART IDENTITY CASCADE;\nCOMMIT;\n`,
    stdio: ["pipe", "inherit", "inherit"]
  });
  execFileSync("sudo", ["-u", "postgres", "psql", "-d", "postgres", "--single-transaction", "-v", "ON_ERROR_STOP=1"], {
    input: sql,
    stdio: ["pipe", "inherit", "inherit"]
  });
  console.log(`Restored ${tables.length} tables into Postgres 16.`);
  '
fi

# 4. Write owner-only personal config outside /opt/vantage
sudo mkdir -p /etc/vantage
sudo chmod 700 /etc/vantage
node -e '
const fs = require("fs"), crypto = require("crypto");
const salt = crypto.randomBytes(16).toString("hex");
const digest = crypto.scryptSync(process.env.VANTAGE_PASS, salt, 64).toString("hex");
const cfg = { mode: "personal", username: process.env.VANTAGE_USER, workspace: process.env.WORKSPACE, salt, digest, activated: true };
fs.writeFileSync("/tmp/vantage-personal.json", JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
' WORKSPACE="$WORKSPACE" VANTAGE_USER="$VANTAGE_USER" VANTAGE_PASS="$VANTAGE_PASS"
sudo mv /tmp/vantage-personal.json /etc/vantage/personal.json
sudo chmod 600 /etc/vantage/personal.json

sudo tee /etc/vantage/vantage.env >/dev/null <<EOF
LIFE_OS_PERSONAL_MODE=1
LIFE_OS_PERSONAL_CONFIG=/etc/vantage/personal.json
LIFE_OS_PERSONAL_DATABASE=postgres://health_personal_runtime:${DB_RUNTIME_PASS}@127.0.0.1:5432/postgres
LIFE_OS_WEB_PORT=4180
EOF
sudo chmod 600 /etc/vantage/vantage.env

# 5. Create and start systemd service
sudo tee /etc/systemd/system/vantage.service >/dev/null <<'EOF'
[Unit]
Description=Vantage Personal Platform
After=network.target postgresql.service

[Service]
Type=simple
WorkingDirectory=/opt/vantage
EnvironmentFile=/etc/vantage/vantage.env
ExecStart=/usr/bin/node --import tsx apps/health-web/src/serve.ts
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now vantage
sleep 2
sudo systemctl is-active vantage

# 6. Run initial GCS backup verification
sudo GCS_BUCKET="${GCS_BUCKET}" /usr/local/bin/vantage-backup-gcs.sh

echo "Vantage is LIVE at https://${VANTAGE_DOMAIN}"
