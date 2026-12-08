#!/usr/bin/env node
/**
 * Multi-user account provisioning CLI for hosted Vantage (up to 20 isolated RLS workspaces).
 * Usage:
 *   node tooling/provision-user.mjs --file /etc/vantage/accounts.json --username alice --password 'strong-passphrase' [--workspace personal-...]
 */
import { randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

function arg(name) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const filePath = resolve(arg('file') ?? '');
const username = arg('username')?.trim();
const password = arg('password');
const requestedWorkspace = arg('workspace')?.trim();

if (!arg('file') || !username || !password) {
  console.error('Usage: node tooling/provision-user.mjs --file <accounts.json> --username <name> --password <12+ chars> [--workspace personal-<16hex>]');
  process.exit(1);
}
if (!/^[a-z0-9_-]{2,64}$/.test(username)) {
  console.error('Username must be 2-64 chars of [a-z0-9_-].');
  process.exit(1);
}
if (password.length < 12) {
  console.error('Password must be at least 12 characters.');
  process.exit(1);
}
if (requestedWorkspace && !/^personal-[a-f0-9]{16}$/.test(requestedWorkspace)) {
  console.error('Workspace must match personal-<16-hex>.');
  process.exit(1);
}

let accounts = [];
if (existsSync(filePath)) {
  accounts = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!Array.isArray(accounts)) {
    console.error(`${filePath} must contain a JSON array of accounts.`);
    process.exit(1);
  }
}

const existing = accounts.find((a) => a.username === username);
const workspace = requestedWorkspace ?? existing?.workspace ?? `personal-${randomBytes(8).toString('hex')}`;
const salt = randomBytes(16).toString('hex');
const digest = scryptSync(password, salt, 64).toString('hex');
const record = { username, workspace, salt, digest };

if (existing) {
  Object.assign(existing, record);
} else {
  accounts.push(record);
}

mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
writeFileSync(filePath, JSON.stringify(accounts, null, 2) + '\n', { mode: 0o600 });
chmodSync(filePath, 0o600);
console.log(`${existing ? 'Updated' : 'Added'} user "${username}" (workspace: ${workspace}) in ${filePath}`);
