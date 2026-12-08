import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { readAdaptiveControl, setAdaptiveControl } from './personal-adaptive-control.js';

/**
 * Operator CLI for the personal adaptive kill switch.
 *
 *   pnpm personal:kill-switch status
 *   pnpm personal:kill-switch off "why the lane is paused"
 *   pnpm personal:kill-switch on "why the lane may resume"
 *
 * Turning the lane off does not touch the pinned dashboard, saved views or
 * trusted data-entry forms. It only refuses new adaptive requests and rollout.
 */

const configPath = resolve(process.env.LIFE_OS_PERSONAL_CONFIG ?? join(homedir(), '.life-os', 'personal-runtime.json'));
const command = process.argv[2] ?? 'status';

if (!existsSync(configPath)) {
  console.log(JSON.stringify({ configured: false, configPath, note: 'No personal runtime profile. Nothing to switch.' }, null, 2));
  process.exit(0);
}

const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
  mode: string;
  container: string;
  dbOwner?: string;
  dbRuntime?: string;
};
if (config.mode !== 'personal') throw new Error('Kill switch requires a personal runtime configuration.');

const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const port = docker('port', config.container, '5432/tcp').split(':').at(-1);
const password = config.dbOwner ?? config.dbRuntime;
if (!password) throw new Error('Personal runtime configuration has no database password.');

const pool = new Pool({
  connectionString: `postgres://postgres:${password}@127.0.0.1:${port}/postgres`,
  connectionTimeoutMillis: 1_000
});
try {
  if (command === 'status') {
    console.log(JSON.stringify(await readAdaptiveControl(pool), null, 2));
  } else if (command === 'on' || command === 'off') {
    const enabled = command === 'on';
    const reason = process.argv[3] ?? (enabled ? 'operator enabled the adaptive lane' : 'operator disabled the adaptive lane');
    const state = await setAdaptiveControl(pool, { enabled, reason, updatedBy: process.env.USER ?? 'operator' });
    console.log(JSON.stringify(state, null, 2));
  } else {
    throw new Error(`Unknown command: ${command}. Use status, on or off.`);
  }
} finally {
  await pool.end();
}
