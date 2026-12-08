#!/usr/bin/env node
/**
 * Data-only provisioning script that idempotently creates 3 wealth tables
 * in a user's personal Vantage workspace:
 *   1. Bank statements
 *   2. Investments
 *   3. Insurance & Wealth
 *
 * Usage:
 *   pnpm exec tsx tooling/provision-wealth-workspace.mjs --user=<username> --workspace=<workspace-id>
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { listTrackers, saveTracker, trackerContract } from '../apps/health-web/src/trackers.js';

function getArg(name) {
  const prefix = `--${name}=`;
  const eq = process.argv.find(a => a.startsWith(prefix));
  if (eq) return eq.slice(prefix.length).trim();
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1]?.trim() : undefined;
}

const owner = getArg('user') || process.env.LIFE_OS_OWNER || '';
let workspace = getArg('workspace') || process.env.VANTAGE_WORKSPACE || '';
let connectionString = process.env.DATABASE_URL || process.env.LIFE_OS_PERSONAL_DATABASE || '';

const lifeOsDir = process.env.LIFE_OS_DIR || join(homedir(), '.life-os');
const runtimePath = join(lifeOsDir, 'personal-runtime.json');
const accountsPath = join(lifeOsDir, 'accounts.json');

if (!workspace && existsSync(accountsPath)) {
  try {
    const accounts = JSON.parse(readFileSync(accountsPath, 'utf8'));
    const match = Array.isArray(accounts) ? accounts.find(a => a.username === owner) : null;
    if (match?.workspace) workspace = match.workspace;
  } catch { /* ignore */ }
}

if (!connectionString && existsSync(runtimePath)) {
  try {
    const runtime = JSON.parse(readFileSync(runtimePath, 'utf8'));
    const pw = runtime.dbOwner || runtime.dbPassword;
    const port = runtime.dbPort || 32768;
    if (pw) {
      connectionString = `postgresql://postgres:${encodeURIComponent(pw)}@127.0.0.1:${port}/postgres`;
    }
    if (!workspace && runtime.workspace) workspace = runtime.workspace;
  } catch { /* ignore */ }
}

if (!owner || !workspace) {
  console.error('Pass --user=<username> and --workspace=<workspace> (or set LIFE_OS_OWNER / VANTAGE_WORKSPACE).');
  process.exit(1);
}
if (!connectionString) {
  console.error('Missing DATABASE_URL and ~/.life-os/personal-runtime.json');
  process.exit(1);
}

const TABLES = [
  trackerContract.parse({
    name: 'Bank statements',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'account', label: 'Account', type: 'choice', choices: ['HDFC', 'SBI', 'Other'], required: false },
      { name: 'description', label: 'Description', type: 'text', required: true },
      {
        name: 'category',
        label: 'Category',
        type: 'choice',
        choices: ['Dining', 'Groceries', 'Bills', 'Shopping', 'Travel', 'Transfer', 'Income', 'Investments', 'Other'],
        required: false
      },
      { name: 'debit', label: 'Debit', type: 'money', required: false },
      { name: 'credit', label: 'Credit', type: 'money', required: false },
      { name: 'balance', label: 'Balance', type: 'money', required: false },
      { name: 'reference', label: 'Reference', type: 'text', required: false }
    ]
  }),
  trackerContract.parse({
    name: 'Investments',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      {
        name: 'source',
        label: 'Source',
        type: 'choice',
        choices: ['CDSL/NSDL CAS', 'Groww', 'EPF / PF', 'Gold', 'FD / Debt', 'Other'],
        required: false
      },
      { name: 'asset', label: 'Asset', type: 'text', required: true },
      {
        name: 'asset_class',
        label: 'Asset Class',
        type: 'choice',
        choices: ['Equity', 'Mutual Fund', 'EPF / PF', 'Gold', 'Debt / FD', 'Cash'],
        required: false
      },
      { name: 'units', label: 'Units', type: 'number', required: false },
      { name: 'invested', label: 'Invested', type: 'money', required: false },
      { name: 'current_value', label: 'Current Value', type: 'money', required: false }
    ]
  }),
  trackerContract.parse({
    name: 'Insurance & Wealth',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'policy_name', label: 'Policy Name', type: 'text', required: true },
      { name: 'provider', label: 'Provider', type: 'text', required: false },
      {
        name: 'kind',
        label: 'Kind',
        type: 'choice',
        choices: ['Term Life', 'Health', 'Wealth Builder / ULIP', 'Endowment', 'Vehicle', 'Other'],
        required: false
      },
      { name: 'premium', label: 'Premium', type: 'money', required: false },
      { name: 'sum_assured', label: 'Sum Assured', type: 'money', required: false },
      { name: 'current_value', label: 'Current Value', type: 'money', required: false },
      { name: 'renewal_date', label: 'Renewal Date', type: 'date', required: false }
    ]
  })
];

const pool = new Pool({ connectionString });
try {
  const existing = await listTrackers(pool, workspace, owner);
  const existingNames = new Set(existing.map(t => t.name.toLowerCase()));

  for (const contract of TABLES) {
    if (existingNames.has(contract.name.toLowerCase())) {
      console.log(`Skipped "${contract.name}" (already exists for ${owner} in ${workspace})`);
      continue;
    }
    const created = await saveTracker(pool, workspace, owner, contract);
    console.log(`Created "${contract.name}" (id: ${created.id}) for ${owner} in ${workspace}`);
  }
} finally {
  await pool.end();
}
