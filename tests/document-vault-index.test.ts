import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { listIndexedDocuments, searchDocumentArchives, upsertDocumentArchives } from '../apps/health-web/src/drive-vault.js';
import { countFlaggedRows, normalizeFlag } from '../apps/health-web/src/statement-import.js';

function memoryPool(): Pool {
  let value: unknown = null;
  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (/^\s*SELECT/i.test(sql)) return { rows: value === null ? [] : [{ value }] };
      value = JSON.parse(String(params[1]));
      return { rows: [] };
    }
  } as unknown as Pool;
}

describe('flag counting', () => {
  it('normalizes star marks, case and spaces', () => {
    expect(normalizeFlag(' h* ')).toBe('H');
    expect(normalizeFlag('Low**')).toBe('LOW');
  });
  it('counts H*, L*, HIGH, LOW, ABNORMAL, CRITICAL and skips unflagged rows', () => {
    const rows: Array<{ values: Record<string, unknown> }> = ['H*', 'L*', 'HIGH', 'low', 'ABNORMAL', 'Critical*', '', 'normal', 'HEALTHY'].map(flag => ({ values: { flag } }));
    rows.push({ values: {} });
    expect(countFlaggedRows(rows)).toBe(6);
  });
});

describe('document index', () => {
  it('indexes existing Drive files without bytes and deduplicates by driveFileId', async () => {
    const pool = memoryPool();
    await upsertDocumentArchives(pool, 'w', 'u', [
      { name: 'Trip plan.pdf', driveFileId: 'f1', mimeType: 'application/pdf', tags: ['travel'], documentDate: '2026-03-01' },
      { name: 'Shelf list.xlsx', driveFileId: 'f2', tags: ['books', 'shelf'], category: 'inventory' }
    ]);
    await upsertDocumentArchives(pool, 'w', 'u', [{ name: 'Trip plan.pdf', driveFileId: 'f1', webViewLink: 'https://drive.example/f1', notes: 'summer' }]);
    const list = await listIndexedDocuments(pool, 'w', 'u');
    expect(list).toHaveLength(2);
    const trip = list.find(d => d.driveFileId === 'f1')!;
    expect(trip.webViewLink).toBe('https://drive.example/f1');
    expect(trip.tags).toEqual(['travel']);
    expect(trip.hasLocalCopy).toBe(false);
    expect(await listIndexedDocuments(pool, 'w', 'other')).toHaveLength(0);
  });

  it('ranks name and tag hits above notes hits', async () => {
    const pool = memoryPool();
    await upsertDocumentArchives(pool, 'w', 'u', [
      { name: 'misc.pdf', driveFileId: 'a', notes: 'mentions shelf once' },
      { name: 'Shelf list.xlsx', driveFileId: 'b' },
      { name: 'other.pdf', driveFileId: 'c', tags: ['shelf'] },
      { name: 'unrelated.pdf', driveFileId: 'd' }
    ]);
    const hits = searchDocumentArchives(await listIndexedDocuments(pool, 'w', 'u'), 'shelf');
    expect(hits.map(h => h.driveFileId)).toEqual(['b', 'c', 'a']);
    expect(searchDocumentArchives(await listIndexedDocuments(pool, 'w', 'u'), 'shel')[0]?.driveFileId).toBe('b');
  });
});
