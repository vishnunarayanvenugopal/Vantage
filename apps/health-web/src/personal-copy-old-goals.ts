import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Pool } from 'pg';
import { copyOldGoals, oldGoalsCopyInput } from './old-goals-copy.js';

/**
 * Run by the person, once, when they choose to:
 *   node --import tsx apps/health-web/src/personal-copy-old-goals.ts '<json>'
 * The JSON names the table and maps each old value to a field. See old-goals-copy.ts.
 * It is safe to run again: a goal that is already stored is left alone.
 */
type Config = { container: string; dbRuntime: string; username?: unknown; workspace?: unknown };
const input = oldGoalsCopyInput.parse(JSON.parse(process.argv[2] ?? 'null'));
const configPath = resolve(process.env.LIFE_OS_PERSONAL_CONFIG ?? join(homedir(), '.life-os', 'personal-runtime.json'));
const config = JSON.parse(readFileSync(configPath, 'utf8')) as Config;
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const port = Number(docker('port', config.container, '5432/tcp').split(':').at(-1));
const pool = new Pool({ connectionString: `postgres://health_personal_runtime:${config.dbRuntime}@127.0.0.1:${port}/postgres`, connectionTimeoutMillis: 1_000 });
function requiredScope(value: unknown) {
  if (typeof value !== 'string' || value.length === 0) throw new Error('This copy needs the owner and workspace from the personal config');
  return value;
}
try {
  const result = await copyOldGoals(pool, requiredScope(config.workspace), requiredScope(config.username), input);
  console.log(JSON.stringify({ status: 'PASS', ...result }, null, 2));
} finally { await pool.end(); }
