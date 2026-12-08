import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadPending, stagePending } from '../../apps/health-web/src/conversation-pending.js';
import { startLocalDatabase } from '../../apps/health-web/src/local-db.js';

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let owner: Pool | undefined;

beforeAll(async () => {
  database = await startLocalDatabase(undefined, 'personal');
  owner = new Pool({ connectionString: database.ownerUrl });
}, 120_000);

afterAll(async () => {
  await owner?.end();
  await database?.close();
}, 60_000);

describe('one waiting change per table', () => {
  it('keeps two tables and still refuses a second change when no table is named', async () => {
    const workspace = 'pending-tables';
    const reading = await stagePending(owner!, workspace, 'owner', {
      kind: 'tracker-create', contract: { name: 'Reading', timeField: 'on_date', fields: [] }
    }, 'Reading');
    const sleep = await stagePending(owner!, workspace, 'owner', {
      kind: 'tracker-create', contract: { name: 'Sleep', timeField: 'on_date', fields: [] }
    }, 'Sleep');
    expect(reading.staged).toBe(true);
    expect(sleep.staged).toBe(true);
    const { rows } = await owner!.query('SELECT table_key FROM conversation_pending WHERE workspace=$1 ORDER BY table_key', [workspace]);
    expect(rows.map(row => row.table_key)).toEqual(['Reading', 'Sleep']);

    const other = `pending-one-${workspace}`;
    const first = await stagePending(owner!, other, 'owner', { kind: 'weight-commit', kg: 80, occurredAt: '2026-11-26T00:00:00.000Z', timeZone: 'UTC', idempotencyKey: 'w' });
    const second = await stagePending(owner!, other, 'owner', { kind: 'food-draft', text: 'later' });
    expect(first.staged).toBe(true);
    expect(second.staged).toBe(false);
    expect((await loadPending(owner!, other))?.kind).toBe('weight-commit');
  });
});
