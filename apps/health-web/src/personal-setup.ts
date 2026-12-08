import { mkdirSync, writeFileSync, chmodSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';

// Setup writes only a verifier, never the password. The actual database URL is
// supplied at runtime through LIFE_OS_PERSONAL_DATABASE, outside this repo.
const username = process.env.LIFE_OS_PERSONAL_USERNAME ?? 'owner';
const workspace = process.env.LIFE_OS_PERSONAL_WORKSPACE ?? `personal-${randomBytes(8).toString('hex')}`;
if (!/^[a-z0-9-]{1,64}$/.test(username) || !/^personal-[a-f0-9]{16}$/.test(workspace)) throw new Error('invalid personal username/workspace');
const password = process.env.LIFE_OS_PERSONAL_PASSWORD;
if (!password || password.length < 12) throw new Error('set LIFE_OS_PERSONAL_PASSWORD (12+ characters) for setup');
const salt = randomBytes(16).toString('hex');
const output = resolve(process.env.LIFE_OS_PERSONAL_CONFIG ?? join(homedir(), '.life-os', 'personal-runtime.json'));
if (output.startsWith(resolve(process.cwd()) + '/') || output === resolve(process.cwd())) throw new Error('personal config must be outside the repository');
mkdirSync(join(output, '..'), { recursive: true, mode: 0o700 });
writeFileSync(output, JSON.stringify({ mode: 'personal', username, workspace, salt, digest: scryptSync(password, salt, 64).toString('hex'), databaseEnv: 'LIFE_OS_PERSONAL_DATABASE', bindHost: '127.0.0.1', activated: false }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
chmodSync(output, 0o600);
console.log(`Personal verifier written to ${realpathSync(output)}; password was not persisted.`);
