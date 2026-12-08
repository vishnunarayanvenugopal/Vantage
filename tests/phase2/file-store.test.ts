import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { addFileRecord, readFileRecords, updateFileRecord } from '../../apps/health-web/src/file-store.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'life-os-file-store-'));
}

describe('file store rows', () => {
  it('stores date and owner, refuses row 201, and keeps row 1', () => {
    const dir = tempDir();
    addFileRecord('home', { name: 'row-1', value: 1, note: 'first', date: '2026-03-04', owner: 'ada' }, dir);
    for (let index = 2; index <= 200; index += 1) {
      addFileRecord('home', { name: `row-${index}`, value: index, note: '' }, dir);
    }

    let message = '';
    try {
      addFileRecord('home', { name: 'row-201', value: 201, note: 'overflow' }, dir);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe('limit is 200');

    const rows = readFileRecords('home', dir);
    expect(rows).toHaveLength(200);
    expect(rows[0]).toEqual({ name: 'row-1', value: 1, note: 'first', date: '2026-03-04', owner: 'ada' });
    expect(rows.some(row => row.name === 'row-201')).toBe(false);
    expect(readdirSync(dir).some(name => name.endsWith('.tmp'))).toBe(false);

    const stored = JSON.parse(readFileSync(join(dir, 'records.json'), 'utf8')) as { home: Array<{ name: string; date: string; owner: string }> };
    expect(stored.home).toHaveLength(200);
    expect(stored.home[0]).toMatchObject({ name: 'row-1', date: '2026-03-04', owner: 'ada' });
  });

  it('defaults a missing date to the UTC day and owner to an empty string', () => {
    const dir = tempDir();
    const today = new Date().toISOString().slice(0, 10);
    addFileRecord('home', { name: 'steps', value: 10, note: 'walk' }, dir);
    expect(readFileRecords('home', dir)).toEqual([
      { name: 'steps', value: 10, note: 'walk', date: today, owner: '' },
    ]);
  });

  it('does not delete older rows when a later row is updated', () => {
    const dir = tempDir();
    const seeded = Array.from({ length: 201 }, (_, index) => ({
      name: `row-${index + 1}`,
      value: index + 1,
      note: '',
      date: '2026-04-01',
      owner: index === 0 ? 'ada' : '',
    }));
    writeFileSync(join(dir, 'records.json'), JSON.stringify({ home: seeded }));
    const today = new Date().toISOString().slice(0, 10);
    const updated = updateFileRecord('home', 'row-201', 7, 'edited', dir);
    expect(updated).toHaveLength(201);
    expect(updated[0]).toEqual({ name: 'row-1', value: 1, note: '', date: '2026-04-01', owner: 'ada' });
    expect(updated[200]).toEqual({ name: 'row-201', value: 7, note: 'edited', date: today, owner: '' });
    expect(readFileRecords('home', dir)).toHaveLength(201);
  });
});
