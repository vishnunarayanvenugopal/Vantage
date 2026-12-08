import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Pool } from 'pg';
import { queryPersonalExport } from './store-adapter.js';

type Config = { container: string; dbRuntime: string; username?: unknown; workspace?: unknown };
const configPath = resolve(process.env.LIFE_OS_PERSONAL_CONFIG ?? join(homedir(), '.life-os', 'personal-runtime.json'));
const config = JSON.parse(readFileSync(configPath, 'utf8')) as Config;
const outDir = resolve(process.env.LIFE_OS_PERSONAL_EXPORT_DIR ?? join(homedir(), '.life-os', 'exports'));
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const port = Number(docker('port', config.container, '5432/tcp').split(':').at(-1));
const pool = new Pool({ connectionString: `postgres://health_personal_runtime:${config.dbRuntime}@127.0.0.1:${port}/postgres`, connectionTimeoutMillis: 1_000 });
const csv = (value: unknown) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return `"${text.replaceAll('"', '""')}"`;
};
function requiredScope(value: unknown) {
  if (typeof value !== 'string' || value.length === 0) throw new Error('This read needs the caller owner and workspace');
  return value;
}
const tables = ['food', 'weight', 'daily-context'] as const;
try {
  const owner = requiredScope(config.username);
  const workspace = requiredScope(config.workspace);
  const files: string[] = [];
  for (const name of tables) {
    const result = await queryPersonalExport(pool, workspace, owner, name);
    const headers = result.fields.map(field => field.name);
    const lines = [headers.map(csv).join(','), ...result.rows.map(row => headers.map(header => csv(row[header])).join(','))];
    const file = join(outDir, `${name}.csv`);
    writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
    files.push(file);
  }
  console.log(JSON.stringify({ status: 'PASS', format: 'CSV', files, destination: 'local owner-only export directory', note: 'Import these copies into Google Sheets manually; no Google credentials or network sync are used.' }, null, 2));
} finally { await pool.end(); }
