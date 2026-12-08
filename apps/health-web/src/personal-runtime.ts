import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { startWeb } from './server.js';
import { CommandBuilder } from '../../builder/src/command-provider.js';
import { createComposerAgent, createConversationAgent } from './composer-agent.js';
import { runPrivateBuildOnce } from './personal-private-legos.js';

function personalStableSql() {
  const rank = (name: string) => {
    const leading = /^(\d+)/.exec(name)?.[1];
    return leading === undefined ? Number.POSITIVE_INFINITY : Number(leading);
  };
  return readdirSync('governance/personal-stable')
    .filter((name) => name.endsWith('.sql'))
    .sort((a, b) => {
      const delta = rank(a) - rank(b);
      if (delta) return delta;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map((name) => `governance/personal-stable/${name}`);
}

async function applyPersonalStable(query: (sql: string) => Promise<unknown>, delegatedPolicy = false) {
  let delegated = false;
  for (const file of personalStableSql()) {
    const leading = /^(\d+)/.exec(file.slice(file.lastIndexOf('/') + 1))?.[1];
    const order = leading === undefined ? Number.POSITIVE_INFINITY : Number(leading);
    if (delegatedPolicy && !delegated && !(order <= 2)) {
      await query(readFileSync('governance/phase-3a/delegated-policy.sql', 'utf8'));
      delegated = true;
    }
    await query(readFileSync(file, 'utf8'));
  }
  if (delegatedPolicy && !delegated) await query(readFileSync('governance/phase-3a/delegated-policy.sql', 'utf8'));
}

const configPath = resolve(process.env.LIFE_OS_PERSONAL_CONFIG ?? join(homedir(), '.life-os', 'personal-runtime.json'));
const container = process.env.LIFE_OS_PERSONAL_CONTAINER ?? 'life-os-personal-db';
const volume = process.env.LIFE_OS_PERSONAL_VOLUME ?? 'life-os-personal-data';
const password = process.env.LIFE_OS_PERSONAL_PASSWORD;
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
type Config = { mode: 'personal'; username: string; workspace: string; salt: string; digest: string; dbOwner: string; dbRuntime: string; container: string; volume: string; activated: boolean };
function existing(): Config | undefined { try { return JSON.parse(readFileSync(configPath, 'utf8')) as Config; } catch { return undefined; } }
function ensureContainer(owner: string) {
  try {
    const running = docker('inspect', '-f', '{{.State.Running}}', container);
    if (running !== 'true') docker('start', container);
    return;
  } catch { /* create below */ }
  const image = docker('image', 'inspect', 'postgres:16-alpine', '--format', '{{.Id}}');
  docker('run', '--name', container, '-v', `${volume}:/var/lib/postgresql/data`, '-e', `POSTGRES_PASSWORD=${owner}`, '-p', '127.0.0.1::5432', '-d', image);
}
async function provision(): Promise<Config> {
  const prior = existing();
  if (!prior && (!password || password.length < 12)) throw new Error('Set LIFE_OS_PERSONAL_PASSWORD (12+ characters) before first personal start.');
  if (password && password.length < 12) throw new Error('LIFE_OS_PERSONAL_PASSWORD must be at least 12 characters.');
  const workspace = prior?.workspace ?? `personal-${randomBytes(8).toString('hex')}`, username = prior?.username ?? process.env.LIFE_OS_PERSONAL_USERNAME ?? 'owner', dbOwner = prior?.dbOwner ?? randomBytes(24).toString('hex'), dbRuntime = prior?.dbRuntime ?? randomBytes(24).toString('hex');
  ensureContainer(dbOwner); const port = Number(docker('port', container, '5432/tcp').split(':').at(-1)); const owner = new Pool({ connectionString: `postgres://postgres:${dbOwner}@127.0.0.1:${port}/postgres`, connectionTimeoutMillis: 1_000 });
  try { for (let i = 0; i < 50; i++) { try { await owner.query('SELECT 1'); break; } catch { if (i === 49) throw new Error('Personal Postgres did not become ready'); await delay(150); } } await owner.query(readFileSync('governance/phase-1/001-health.sql', 'utf8')); await owner.query(`DO $$ BEGIN CREATE ROLE health_personal_runtime LOGIN PASSWORD '${dbRuntime}'; EXCEPTION WHEN duplicate_object THEN ALTER ROLE health_personal_runtime PASSWORD '${dbRuntime}'; END $$`); await applyPersonalStable((sql) => owner.query(sql), true); await owner.query('INSERT INTO personal_runtime_owner(workspace,owner) VALUES($1,$2) ON CONFLICT(workspace) DO UPDATE SET owner=EXCLUDED.owner', [workspace, username]); await owner.query("INSERT INTO runtime_identity(role_name,workspace) VALUES ('health_personal_runtime',$1) ON CONFLICT(role_name) DO UPDATE SET workspace=EXCLUDED.workspace", [workspace]); await owner.query("INSERT INTO personal_release(id,workspace,build_version,bundle_digest,default_layout_revision,appearance_revision,schema_version,approved_by,status) VALUES ('personal-stable-1',$1,'personal-stable-1','sha256:local-stable',0,0,1,'owner-review','active') ON CONFLICT(id) DO UPDATE SET workspace=EXCLUDED.workspace,status='active'", [workspace]); await owner.query("GRANT SELECT,INSERT,UPDATE,DELETE ON food_entries,weight_measurements,health_views,health_feature_choices,food_revisions,food_receipts,food_templates,daily_context,health_goals,appearance_preferences,evolution_requests,evolution_events,evolution_acks,personal_release,personal_layouts,personal_backup_ledger,personal_profile TO health_personal_runtime"); await owner.query('GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO health_personal_runtime'); }
  finally { await owner.end(); }
  const salt = prior?.salt ?? randomBytes(16).toString('hex'); const digest = password ? scryptSync(password, salt, 64).toString('hex') : prior!.digest; const config: Config = { mode: 'personal', username, workspace, salt, digest, dbOwner, dbRuntime, container, volume, activated: true }; mkdirSync(join(configPath, '..'), { recursive: true, mode: 0o700 }); writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 }); chmodSync(configPath, 0o600); return config;
}
function useExistingProfile() {
  const config = existing();
  if (config?.mode !== 'personal' || !config.activated || !/^personal-[a-f0-9]{16}$/.test(config.workspace) ||
      config.container !== 'life-os-personal-db' || config.volume !== 'life-os-personal-data')
    throw new Error('The stable release requires the existing personal profile and dedicated storage.');
  const mountedVolume = docker('inspect', '--format', '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}', config.container);
  if (mountedVolume !== config.volume) throw new Error('The personal database volume does not match its profile.');
  if (docker('inspect', '-f', '{{.State.Running}}', config.container) !== 'true') docker('start', config.container);
  return config;
}
const pinned = process.argv.includes('--existing-personal');
if (!pinned && existsSync(join(homedir(), '.life-os', 'active-release')))
  throw new Error('A personal release is pinned. Use pnpm personal:autostart to restart it.');
const config = pinned ? useExistingProfile() : await provision();
const binding = /^127\.0\.0\.1:(\d+)$/.exec(docker('port', config.container, '5432/tcp'));
if (!binding) throw new Error('The personal database must bind to loopback.');
const database = `postgres://health_personal_runtime:${config.dbRuntime}@127.0.0.1:${binding[1]}/postgres`;
const stablePort = 4180;
if (process.env.LIFE_OS_WEB_PORT && Number(process.env.LIFE_OS_WEB_PORT) !== stablePort) throw new Error(`Personal stable UI is fixed to 127.0.0.1:${stablePort}.`);
const model = CommandBuilder.fromEnvironment();
const auditModel = CommandBuilder.fromEnvironmentAudit() ?? model;
const personalOwner = new Pool({ connectionString: `postgres://postgres:${config.dbOwner}@127.0.0.1:${binding[1]}/postgres`, max: 1 });
await applyPersonalStable((sql) => personalOwner.query(sql));
const web = await startWeb(database, [{ username: config.username, workspace: config.workspace, salt: config.salt, digest: config.digest }], stablePort, undefined, undefined, 'personal', createComposerAgent(model), createConversationAgent(model), createConversationAgent(auditModel));
let buildBusy = false;
const pollBuilds = async () => {
  if (buildBusy) return;
  buildBusy = true;
  try { await runPrivateBuildOnce(personalOwner); }
  catch (error) { console.error('Private LEGO builder unavailable:', error instanceof Error ? error.message : 'unknown error'); }
  finally { buildBusy = false; }
};
const buildTimer = setInterval(() => { void pollBuilds(); }, 3000);
buildTimer.unref();
console.log(`Life OS personal stable runtime: ${web.url}`); console.log('Storage: persistent Docker volume; development/evolution data is separate.');
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, async () => {
  clearInterval(buildTimer);
  while (buildBusy) await delay(100);
  await personalOwner.end(); await web.close(); process.exit();
});
