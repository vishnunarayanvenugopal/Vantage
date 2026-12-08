import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { layoutPage } from '../apps/health-web/src/page-spec.js';
import { saveProfile, readStoredProfile } from '../apps/health-web/src/profile-read.js';
import { exportSetup, importSetup } from '../apps/health-web/src/setup-export.js';
import { listGoals, saveGoal } from '../apps/health-web/src/table-goals.js';
import { readTableSettings, saveTableSettings } from '../apps/health-web/src/table-settings.js';
import { listEntries, listTrackers, saveEntry, saveTracker } from '../apps/health-web/src/trackers.js';
import { personalLatest, personalSave } from '../apps/health-web/src/personal-adaptive.js';

const home = mkdtempSync(join(tmpdir(), 'setup-export-'));
const workspace = 'synthetic-personal';
const owner = 'owner';

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  const { Pool } = await import('pg');
  runtime = new Pool({ connectionString: database.personalUrl() });
}, 120_000);

afterAll(async () => {
  await runtime?.end();
  await database?.close();
}, 60_000);

function db(): Pool {
  if (!runtime) throw new Error('database did not start');
  return runtime;
}

describe('copy tables and dashboards without rows', () => {
  it('exports shapes and loads them onto another account, leaving logged rows behind', async () => {
    const pool = db();
    const created = await saveTracker(pool, workspace, owner, {
      name: 'Practice',
      timeField: 'logged_on',
      fields: [
        { name: 'logged_on', label: 'Day', type: 'date', required: true },
        { name: 'item', label: 'Item', type: 'text', required: true },
        { name: 'amount', label: 'Amount', type: 'number', required: false }
      ]
    });
    await saveEntry(pool, workspace, owner, owner, created.id, {
      logged_on: '2026-11-28', item: 'keep private', amount: 3
    }, '2026-11-28T08:00:00.000Z', 'UTC', 'setup-export-row-1');
    await saveTableSettings(pool, workspace, owner, created.id, {
      labelField: 'item', blocks: [], calculations: []
    });
    await saveGoal(pool, {
      workspace, owner, table: created.id,
      field: 'amount', comparator: 'at-least', value: 10, period: 'day'
    });
    const page = layoutPage({
      title: 'Board',
      queries: [{ id: 'play', source: 'health.tracker.series@1', params: { name: 'Practice', days: 7 } }],
      components: [{ id: 'line', lego: 'ui.line-chart@1', title: 'Amount', query: 'play', xField: 'localDate', yField: 'value', unit: '' }]
    });
    const savedView = await personalSave(pool, {
      workspace, username: owner, name: 'Board', pageSpec: page, expectedRevision: 0
    });
    expect(savedView.ok).toBe(true);
    await saveProfile(pool, workspace, {
      heightCm: 180, age: 40, gender: 'male', goal: 'private', activity: 1.4,
      values: [{ name: 'stride', value: 80, unit: 'cm' }]
    });
    const incoming = await saveTracker(pool, workspace, owner, {
      name: 'Incoming',
      timeField: 'logged_on',
      fields: [
        { name: 'logged_on', label: 'Day', type: 'date', required: true },
        { name: 'item', label: 'Item', type: 'text', required: true }
      ]
    });

    const file = await exportSetup(pool, workspace, owner);
    const text = JSON.stringify(file);
    expect(file.kind).toBe('tables-and-dashboards');
    expect(text).not.toContain('keep private');
    expect(text).not.toContain('heightCm');
    expect(file.trackers.some(item => item.name === 'Practice' && item.fields.some(field => field.name === 'amount'))).toBe(true);
    expect(file.settings.some(item => item.table === 'Practice' && item.record.labelField === 'item')).toBe(true);
    expect(file.goals.some(item => item.tableName === 'Practice' && item.value === 10)).toBe(true);
    expect(file.layouts.some(item => item.name === 'Board')).toBe(true);
    expect(file.values?.some(item => item.name === 'stride' && item.value === 80)).toBe(true);

    await saveProfile(pool, workspace, {
      heightCm: 170, age: 22, gender: 'female', goal: 'stay', activity: 1.2, values: []
    });
    const renamed = {
      ...file,
      trackers: file.trackers
        .filter(item => item.name === 'Practice')
        .map(item => ({ ...item, name: 'Incoming' })),
      settings: file.settings
        .filter(item => item.table === 'Practice')
        .map(item => ({ ...item, table: 'Incoming' })),
      goals: file.goals
        .filter(item => item.tableName === 'Practice')
        .map(item => ({ ...item, tableName: 'Incoming' })),
      layouts: file.layouts.map(item => ({ ...item, name: item.name === 'Board' ? 'Board copy' : item.name })),
      defaultLayoutName: undefined
    };
    const result = await importSetup(pool, workspace, owner, renamed);
    expect(result.updatedTables).toContain('Incoming');
    expect(result.settings).toContain('Incoming');
    expect(result.goals).toContain('Incoming');
    expect(result.layouts).toContain('Board copy');
    expect(result.values).toBe(1);

    const tables = await listTrackers(pool, workspace, owner);
    const incomingTable = tables.find(item => item.name === 'Incoming' && item.id === incoming.id)
      ?? tables.find(item => item.name === 'Incoming');
    expect(incomingTable?.fields.some(field => field.name === 'amount')).toBe(true);
    expect((await readTableSettings(pool, workspace, owner, incomingTable!.id)).labelField).toBe('item');
    expect((await listGoals(pool, workspace, owner, incomingTable!.id)).some(goal => goal.value === 10)).toBe(true);
    expect(await listEntries(pool, workspace, owner, 'Incoming', '1970-01-01', 50)).toEqual([]);
    expect(await listEntries(pool, workspace, owner, 'Practice', '1970-01-01', 50)).toHaveLength(1);
    const destProfile = await pool.query('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
    const stored = readStoredProfile(destProfile.rows[0]?.value);
    expect(stored.heightCm).toBe(170);
    expect(stored.age).toBe(22);
    expect(stored.goal).toBe('stay');
    expect(stored.values.some(item => item.name === 'stride' && item.value === 80)).toBe(true);
    expect(await personalLatest(pool, workspace, owner, 'Board copy')).not.toBeNull();
  }, 60_000);
});
