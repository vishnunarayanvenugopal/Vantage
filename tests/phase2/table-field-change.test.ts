import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';
import {
  applyFieldChange,
  fieldChangeRequest,
  previewFieldChange,
  undoFieldChange,
  type FieldChangeRow
} from '../../apps/health-web/src/table-field-change.js';
import { listTrackers, saveEntry, saveTracker, type TrackerContract } from '../../apps/health-web/src/trackers.js';

const workspace = 'synthetic-personal';
const ownerName = 'owner';

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let owner: Pool | undefined;

beforeAll(async () => {
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.ownerUrl) throw new Error('owner database url missing');
  owner = new Pool({ connectionString: database.ownerUrl });
  await owner.query(`CREATE TABLE IF NOT EXISTS table_undo (
    id uuid PRIMARY KEY,
    workspace text NOT NULL,
    owner text NOT NULL,
    tracker_id uuid NOT NULL,
    kind text NOT NULL,
    before jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
}, 120_000);

afterAll(async () => {
  await owner?.end();
  await database?.close();
}, 60_000);

function notes(fields: TrackerContract['fields'], timeField = 'on_date'): TrackerContract {
  return { name: 'Notes', timeField, fields };
}

function row(id: string, values: Record<string, unknown>): FieldChangeRow {
  return { id, at: '2026-11-25T02:30:00.000Z', values };
}

const dated = { name: 'on_date', label: 'On date', type: 'date' as const, required: true };

it('renames a column and keeps the stored value, including the time field when it stays a date', () => {
  const contract = notes([
    dated,
    { name: 'body', label: 'Body', type: 'text', required: true }
  ]);
  const rows = [row('n1', { on_date: '2026-11-25', body: 'hello' })];
  const preview = previewFieldChange(contract, rows, { kind: 'rename', table: 'Notes', from: 'body', to: 'note' });
  expect(preview.count).toBe(1);
  expect(preview.rows[0]?.values).toEqual({ on_date: '2026-11-25', note: 'hello' });
  expect(preview.examples[0]).toEqual({
    before: { on_date: '2026-11-25', body: 'hello' },
    after: { on_date: '2026-11-25', note: 'hello' }
  });
  expect(() => previewFieldChange(contract, rows, { kind: 'rename', table: 'Notes', from: 'body', to: 'on_date' })).toThrow(/already exists/);

  const moved = previewFieldChange(contract, rows, { kind: 'rename', table: 'Notes', from: 'on_date', to: 'noted_on' });
  expect(moved.contract.timeField).toBe('noted_on');
  expect(moved.contract.fields[0]).toMatchObject({ name: 'noted_on', type: 'date' });
  expect(moved.rows[0]?.values).toEqual({ noted_on: '2026-11-25', body: 'hello' });
});

it('refuses a retype that cannot convert every value, and converts when every value can', () => {
  const contract = notes([
    dated,
    { name: 'amount', label: 'Amount', type: 'text', required: true }
  ]);
  const mixed = [
    row('a', { on_date: '2026-11-25', amount: '4' }),
    row('b', { on_date: '2026-11-25', amount: 'nope' }),
    row('c', { on_date: '2026-11-26', amount: 'bad' })
  ];
  expect(() => previewFieldChange(contract, mixed, { kind: 'retype', table: 'Notes', field: 'amount', type: 'number' }))
    .toThrow(/Cannot convert 2 values to number: "nope", "bad"/);

  const ready = [
    row('a', { on_date: '2026-11-25', amount: '4' }),
    row('b', { on_date: '2026-11-25', amount: '8' })
  ];
  const preview = previewFieldChange(contract, ready, { kind: 'retype', table: 'Notes', field: 'amount', type: 'number' });
  expect(preview.count).toBe(2);
  expect(preview.rows.map(item => item.values.amount)).toEqual([4, 8]);
  expect(preview.contract.fields.find(field => field.name === 'amount')?.type).toBe('number');
});

it('extends choice options and refuses a replace that would drop a stored value', () => {
  const contract = notes([
    dated,
    { name: 'tag', label: 'Tag', type: 'choice', required: true, choices: ['red', 'blue'] }
  ]);
  const rows = [row('a', { on_date: '2026-11-25', tag: 'blue' })];
  const extended = previewFieldChange(contract, rows, {
    kind: 'set-options', table: 'Notes', field: 'tag', mode: 'extend', options: ['blue', 'green']
  });
  expect(extended.contract.fields.find(field => field.name === 'tag')?.choices).toEqual(['red', 'blue', 'green']);
  expect(extended.count).toBe(0);
  expect(() => previewFieldChange(contract, rows, {
    kind: 'set-options', table: 'Notes', field: 'tag', mode: 'replace', options: ['red']
  })).toThrow(/drop stored values \(1\): "blue"/);
});

it('fills a column from a mapping and reports rows whose source value is unmapped', () => {
  const contract = notes([
    dated,
    { name: 'body', label: 'Body', type: 'text', required: true },
    { name: 'tag', label: 'Tag', type: 'choice', required: false, choices: ['alpha', 'beta'] }
  ]);
  const rows = [
    row('a', { on_date: '2026-11-25', body: 'hello', tag: 'beta' }),
    row('b', { on_date: '2026-11-26', body: 'goodbye', tag: 'beta' })
  ];
  const preview = previewFieldChange(contract, rows, {
    kind: 'fill', table: 'Notes', field: 'tag', from: 'body', mapping: { hello: 'alpha' }
  });
  expect(preview.count).toBe(1);
  expect(preview.rows[0]?.values.tag).toBe('alpha');
  expect(preview.rows[1]?.values.tag).toBe('beta');
  expect(preview.problems).toEqual(['1 row was left unchanged because the source value was not in the mapping.']);
  expect(() => previewFieldChange(contract, rows, {
    kind: 'fill', table: 'Notes', field: 'tag', from: 'body', mapping: { hello: 'nope' }
  })).toThrow(/not options \(1\): "nope"/);
});

it('accepts 32 choice options', () => {
  const options = Array.from({ length: 32 }, (_, index) => `n${String(index).padStart(2, '0')}`);
  const parsed = fieldChangeRequest.parse({
    kind: 'set-options', table: 'Notes', field: 'tag', mode: 'replace', options
  });
  expect(parsed.kind === 'set-options' ? parsed.options : []).toHaveLength(32);
  const contract = notes([
    dated,
    { name: 'tag', label: 'Tag', type: 'choice', required: true, choices: ['n00'] }
  ]);
  const preview = previewFieldChange(contract, [row('a', { on_date: '2026-11-25', tag: 'n00' })], {
    kind: 'set-options', table: 'Notes', field: 'tag', mode: 'replace', options
  });
  expect(preview.contract.fields.find(field => field.name === 'tag')?.choices).toHaveLength(32);
});

it('undo restores rewritten values and drops the newer contract version', async () => {
  if (!owner) throw new Error('database did not start');
  const pool = owner;
  const tracker = await saveTracker(pool, workspace, ownerName, notes([
    dated,
    { name: 'body', label: 'Body', type: 'text', required: true }
  ]));
  const saved = await saveEntry(
    pool, workspace, ownerName, ownerName, tracker.id,
    { on_date: '2026-11-25', body: 'hello' },
    '2026-11-25T02:30:00.000Z', 'Asia/Kolkata', 'notes-1'
  );
  const preview = previewFieldChange(
    { name: tracker.name, timeField: tracker.timeField, fields: tracker.fields },
    [row(saved.id, { on_date: '2026-11-25', body: 'hello' })],
    { kind: 'rename', table: 'Notes', from: 'body', to: 'note' }
  );
  const applied = await applyFieldChange(pool, workspace, ownerName, 'Notes', preview);
  expect(applied.version).toBe(2);
  const renamed = await pool.query('SELECT values FROM tracker_entries WHERE id=$1', [saved.id]);
  expect(renamed.rows[0]?.values).toEqual({ on_date: '2026-11-25', note: 'hello' });
  const undoRows = await pool.query(
    'SELECT kind, before FROM table_undo WHERE workspace=$1 AND owner=$2',
    [workspace, ownerName]
  );
  expect(undoRows.rows[0]?.kind).toBe('rename');
  expect(undoRows.rows[0]?.before.contractVersionBefore).toBe(1);

  const undone = await undoFieldChange(pool, workspace, ownerName, 'Notes');
  expect(undone).toEqual({ version: 1, restored: 1 });
  const restored = await pool.query('SELECT values FROM tracker_entries WHERE id=$1', [saved.id]);
  expect(restored.rows[0]?.values).toEqual({ on_date: '2026-11-25', body: 'hello' });
  const versions = await pool.query(
    'SELECT version FROM tracker_contracts WHERE workspace=$1 AND owner=$2 AND name=$3 ORDER BY version',
    [workspace, ownerName, 'Notes']
  );
  expect(versions.rows.map(item => item.version)).toEqual([1]);
  expect((await listTrackers(pool, workspace, ownerName)).find(item => item.name === 'Notes')?.version).toBe(1);
}, 60_000);
