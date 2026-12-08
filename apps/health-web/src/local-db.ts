import { execFileSync } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';

export const fixtureUsers = [
  { username: 'demo', password: 'life-os-demo', workspace: 'synthetic-a' },
  { username: 'demo-two', password: 'life-os-demo-two', workspace: 'synthetic-b' },
  { username: 'demo-peer', password: 'life-os-demo-peer', workspace: 'synthetic-a' }
];
export const fixtureAccounts = fixtureUsers.map(({ username, password, workspace }) => {
  const salt = randomBytes(16).toString('hex');
  return { username, workspace, salt, digest: scryptSync(password, salt, 64).toString('hex') };
});
export function docker(...args: string[]) {
  return execFileSync('docker', args, { timeout: 30_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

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

export async function startLocalDatabase(state?: { owner: string; runtime: string }, profile: 'demo' | 'personal' = 'demo') {
  const credentials = state ?? { owner: randomBytes(24).toString('hex'), runtime: randomBytes(24).toString('hex') };
  const workerPassword=randomBytes(24).toString('hex');
  const image = docker('image', 'inspect', 'postgres:16-alpine', '--format', '{{.Id}}');
  const extra = state ? ['--name', 'life-os-health-web-db', '-v', 'life-os-health-web-data:/var/lib/postgresql/data'] : [];
  const id = docker('run', '--rm', '--pull=never', '-d', '-p', '127.0.0.1::5432', ...extra, '-e', `POSTGRES_PASSWORD=${credentials.owner}`, image);
  const port = Number(docker('port', id, '5432/tcp').split(':').at(-1));
  const owner = new Pool({ connectionString: `postgres://postgres:${credentials.owner}@127.0.0.1:${port}/postgres`, connectionTimeoutMillis: 600 });
  const url = (database = 'postgres') => `postgres://health_web:${credentials.runtime}@127.0.0.1:${port}/${database}`;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 50 && !ready; attempt++) {
      try { await owner.query('SELECT 1'); ready = true; }
      catch { await delay(150); }
    }
    if (!ready) throw new Error('Local Postgres did not become ready');
    await owner.query(readFileSync('governance/phase-1/001-health.sql', 'utf8'));
    if (!(await owner.query("SELECT 1 FROM pg_roles WHERE rolname='health_web'")).rowCount) {
      if (!/^[a-f0-9]{48}$/.test(credentials.runtime)) throw new Error('invalid local runtime password');
      await owner.query(`CREATE ROLE health_web LOGIN PASSWORD '${credentials.runtime}'`);
    }
    if(!(await owner.query("SELECT 1 FROM pg_roles WHERE rolname='health_evolution_worker'")).rowCount)await owner.query('CREATE ROLE health_evolution_worker LOGIN');
    if (profile === 'personal' && !(await owner.query("SELECT 1 FROM pg_roles WHERE rolname='health_personal_runtime'")).rowCount) {
      await owner.query(`CREATE ROLE health_personal_runtime LOGIN PASSWORD '${credentials.runtime}'`);
    }
    if (profile === 'personal') await applyPersonalStable((sql) => owner.query(sql), true);
    if (profile === 'personal') {
      await owner.query(`ALTER ROLE health_personal_runtime PASSWORD '${credentials.runtime}'`);
      await owner.query("INSERT INTO runtime_identity (role_name, workspace) VALUES ('health_personal_runtime','synthetic-personal') ON CONFLICT (role_name) DO UPDATE SET workspace=EXCLUDED.workspace");
      await owner.query("INSERT INTO personal_runtime_owner(workspace,owner) VALUES('synthetic-personal','owner') ON CONFLICT(workspace) DO UPDATE SET owner=EXCLUDED.owner");
      await owner.query("INSERT INTO personal_release (id,workspace,build_version,bundle_digest,default_layout_revision,appearance_revision,schema_version,approved_by,status) VALUES ('synthetic-release-1','synthetic-personal','synthetic-1','sha256:synthetic',0,0,1,'synthetic-review','active') ON CONFLICT (id) DO NOTHING");
      await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON food_entries, weight_measurements, health_views, health_feature_choices, food_revisions, food_receipts, food_templates, daily_context, health_goals, appearance_preferences, evolution_requests, evolution_events, evolution_acks, personal_release, personal_layouts, personal_backup_ledger TO health_personal_runtime`);
      await owner.query('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO health_personal_runtime');
    }
    await owner.query(`ALTER ROLE health_evolution_worker PASSWORD '${workerPassword}'`);
    await owner.query('GRANT SELECT, INSERT ON evolution_requests,evolution_acks TO health_web');
    await owner.query('GRANT SELECT ON evolution_events TO health_web');
    await owner.query('GRANT SELECT ON evolution_requests TO health_evolution_worker');
    await owner.query('GRANT SELECT, INSERT ON evolution_events TO health_evolution_worker');
    await owner.query('GRANT USAGE ON SEQUENCE evolution_events_revision_seq TO health_evolution_worker');
    await owner.query('GRANT SELECT, INSERT ON food_entries, weight_measurements, health_views, health_feature_choices, food_revisions, food_receipts, food_templates, daily_context, health_goals, appearance_preferences, adaptive_pages TO health_web');
    await owner.query('GRANT USAGE ON SEQUENCE health_views_revision_seq, health_feature_choices_revision_seq, daily_context_revision_seq, health_goals_revision_seq, appearance_preferences_revision_seq, adaptive_pages_revision_seq TO health_web');
    return { id, image, url, personalUrl: profile === 'personal' ? ((database='postgres')=>`postgres://health_personal_runtime:${credentials.runtime}@127.0.0.1:${port}/${database}`) : undefined, workerUrl:(database='postgres')=>`postgres://health_evolution_worker:${workerPassword}@127.0.0.1:${port}/${database}`, ownerUrl:`postgres://postgres:${credentials.owner}@127.0.0.1:${port}/postgres`, async close() { await owner.end(); docker('stop', id); } };
  } catch (error) {
    await owner.end();
    docker('stop', id);
    throw error;
  }
}
