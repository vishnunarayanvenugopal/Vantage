import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { scryptSync } from 'node:crypto';

const configPath = resolve(process.env.LIFE_OS_PERSONAL_CONFIG ?? join(homedir(), '.life-os', 'personal-runtime.json'));
const username = process.env.LIFE_OS_PERSONAL_USERNAME;
const password = process.env.LIFE_OS_PERSONAL_PASSWORD;
if (!username || !/^[a-z0-9-]{1,64}$/.test(username)) throw new Error('Set LIFE_OS_PERSONAL_USERNAME using lowercase letters, numbers or hyphens.');
if (!password || password.length < 12) throw new Error('Set LIFE_OS_PERSONAL_PASSWORD with at least 12 characters.');
const config = JSON.parse(readFileSync(configPath, 'utf8')) as { mode: 'personal'; workspace: string; salt: string; digest: string; [key: string]: unknown };
if (config.mode !== 'personal' || !config.workspace.startsWith('personal-')) throw new Error('Personal profile is not valid.');
config.digest = scryptSync(password, config.salt, 64).toString('hex');
config.username = username;
writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
chmodSync(configPath, 0o600);
console.log(JSON.stringify({ status: 'PASS', username, configPath, passwordPersisted: false }, null, 2));
