import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const stateDir = join(homedir(), '.life-os');
const pointer = join(stateDir, 'active-release');
const id = process.argv[2] ?? (existsSync(pointer) ? readFileSync(pointer, 'utf8').trim() : '');
if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Pass a release ID from pnpm personal:release.');
const release = join(stateDir, 'releases', id);
const runner = join(release, 'run.mjs');
const label = 'com.lifeos.personal-stable';
const launchDir = join(homedir(), 'Library', 'LaunchAgents');
const plist = join(launchDir, label + '.plist');
const logs = join(stateDir, 'logs');
const gui = 'gui/' + process.getuid();
const node = process.execPath;
const xmlEscape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const launchctl = (action, ...args) => execFileSync('/bin/launchctl', [action, ...args], { timeout: 10000, encoding: 'utf8' });
const curl = path => execFileSync('/usr/bin/curl', ['-fsS', '--max-time', '2', `http://127.0.0.1:4180${path}`],
  { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] });

async function pinDatabaseRelease(nextId) {
  const { default: pg } = await import('pg');
  const config = JSON.parse(readFileSync(join(stateDir, 'personal-runtime.json'), 'utf8'));
  if (config.mode !== 'personal' || config.container !== 'life-os-personal-db' ||
      config.volume !== 'life-os-personal-data' || !config.dbOwner || !config.workspace)
    throw new Error('Personal release database profile is invalid.');
  const binding = /^127\.0\.0\.1:(\d+)$/.exec(execFileSync('docker', ['port', config.container, '5432/tcp'],
    { encoding: 'utf8', timeout: 10000 }).trim());
  if (!binding) throw new Error('The personal database is not loopback bound.');
  const pool = new pg.Pool({ connectionString: `postgres://postgres:${config.dbOwner}@127.0.0.1:${binding[1]}/postgres` });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const active = await client.query("SELECT * FROM personal_release WHERE workspace=$1 AND status='active' FOR UPDATE", [config.workspace]);
    if (active.rowCount !== 1) throw new Error('Exactly one active personal release is required.');
    const old = active.rows[0];
    if (old.id !== nextId) {
      await client.query("UPDATE personal_release SET status='superseded' WHERE id=$1", [old.id]);
      const existing = await client.query('SELECT id FROM personal_release WHERE id=$1', [nextId]);
      if (existing.rowCount) {
        await client.query("UPDATE personal_release SET status='active', previous_release_id=$2, activated_at=now() WHERE id=$1 AND workspace=$3",
          [nextId, old.id, config.workspace]);
      } else {
        await client.query(`INSERT INTO personal_release
          (id,workspace,build_version,bundle_digest,default_layout_revision,appearance_revision,schema_version,previous_release_id,status,approved_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active','owner-authorized')`,
          [nextId, config.workspace, nextId, `sha256:${nextId}`, old.default_layout_revision,
            old.appearance_revision, old.schema_version, old.id]);
      }
    }
    await client.query('COMMIT');
    return old.id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

// Optional owner-held model configuration contains an executable path and a
// model ID, never provider credentials. The transport obtains its own auth
// outside this release; the child process still receives an allowlisted env.
const composerConfigPath = join(stateDir, 'composer-runtime.json');
let composerEnvironment = '';
if (existsSync(composerConfigPath)) {
  if ((statSync(composerConfigPath).mode & 0o077) !== 0) throw new Error('Composer configuration must be owner-only.');
  const config = JSON.parse(readFileSync(composerConfigPath, 'utf8'));
  if (!Array.isArray(config.command) || config.command.length < 1 || config.command.length > 8 ||
      !config.command.every(value => typeof value === 'string' && value.length > 0) ||
      !config.command[0].startsWith('/') || typeof config.model !== 'string' || !config.model.trim() ||
      !Number.isInteger(config.timeoutMs) || config.timeoutMs < 1000 || config.timeoutMs > 120000)
    throw new Error('Invalid owner-held composer configuration.');
  composerEnvironment = `
    <key>LIFE_OS_COMPOSER_COMMAND_JSON</key><string>${xmlEscape(JSON.stringify(config.command))}</string>
    <key>LIFE_OS_COMPOSER_MODEL</key><string>${xmlEscape(config.model)}</string>
    <key>LIFE_OS_COMPOSER_TIMEOUT_MS</key><string>${config.timeoutMs}</string>`;
}

execFileSync(node, [runner, '--check'], { stdio: 'inherit' });
mkdirSync(launchDir, { recursive: true, mode: 0o700 });
mkdirSync(logs, { recursive: true, mode: 0o700 });
const starter = join(stateDir, 'start-personal.sh');
writeFileSync(starter, `#!/bin/sh
# Wait until the personal database accepts connections, then start the release.
# Docker may still be opening after login or after the laptop wakes.
open -g -a Docker 2>/dev/null || true
i=0
while [ "$i" -lt 90 ]; do
  docker start life-os-personal-db >/dev/null 2>&1 || true
  if docker exec life-os-personal-db pg_isready -U postgres >/dev/null 2>&1; then
    break
  fi
  i=$((i + 1))
  sleep 2
done
exec "$1" "$2"
`, { mode: 0o700 });
const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>${xmlEscape(starter)}</string><string>${xmlEscape(node)}</string><string>${xmlEscape(runner)}</string></array>
  <key>WorkingDirectory</key><string>${xmlEscape(release)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xmlEscape(join(homedir(), '.docker', 'bin'))}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>${composerEnvironment}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(join(logs, 'personal-stable.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(join(logs, 'personal-stable.err.log'))}</string>
</dict></plist>
`;
execFileSync('/usr/bin/plutil', ['-lint', '-'], { input: xml, encoding: 'utf8', timeout: 10000 });
const previous = existsSync(plist) ? readFileSync(plist) : null;
let previousDatabaseRelease = null;
function unload() {
  try { launchctl('bootout', gui + '/' + label); } catch { /* May be stopped. */ }
  // launchd can report bootout before the service label is fully removed.
  // Starting the replacement in that window returns bootstrap error 5.
  for (let attempt = 0; attempt < 20; attempt++) {
    try { launchctl('print', gui + '/' + label); }
    catch { return; }
    execFileSync('/bin/sleep', ['0.25']);
  }
  throw new Error('Previous personal launch agent did not stop in time.');
}
unload();
try {
  writeFileSync(plist, xml, { mode: 0o600 });
  launchctl('bootstrap', gui, plist);
  const expected = readFileSync(join(release, 'apps/health-web/public/personal-dashboard.html'), 'utf8');
  const composeAsset = join(release, 'apps/health-web/public/personal-compose.js');
  const expectedCompose = existsSync(composeAsset) ? readFileSync(composeAsset, 'utf8') : null;
  let ready = false;
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      ready = curl('/personal-dashboard') === expected &&
        (expectedCompose === null || curl('/personal-compose.js') === expectedCompose);
      if (ready) break;
    } catch { /* wait for launchd to start the candidate */ }
    execFileSync('/bin/sleep', ['1']);
  }
  if (!ready) throw new Error('The running dashboard or Compose asset does not match the release.');
  previousDatabaseRelease = await pinDatabaseRelease(id);
  writeFileSync(pointer, id + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ release, url: 'http://127.0.0.1:4180/', status: 'active' }));
} catch (error) {
  if (previousDatabaseRelease && previousDatabaseRelease !== id) {
    try { await pinDatabaseRelease(previousDatabaseRelease); } catch { /* preserve original failure */ }
  }
  unload();
  if (previous) {
    writeFileSync(plist, previous, { mode: 0o600 });
    launchctl('bootstrap', gui, plist);
  }
  throw error;
}
