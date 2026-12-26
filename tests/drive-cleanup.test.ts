import { describe, expect, it } from 'vitest';
import { analyzeDriveCleanupSuggestions, filenameTags } from '../apps/health-web/src/drive-vault.js';

const MB = 1024 * 1024;
const now = new Date('2026-06-01T00:00:00Z');
const f = (name: string, extra: Record<string, unknown> = {}) => ({ id: name, name, mimeType: 'application/pdf', size: 1000, modifiedTime: '2026-05-01T00:00:00Z', ...extra });

describe('analyzeDriveCleanupSuggestions', () => {
  it('groups md5 duplicates and keeps the newest', () => {
    const r = analyzeDriveCleanupSuggestions([
      f('a.pdf', { md5Checksum: 'x', modifiedTime: '2026-01-01T00:00:00Z' }),
      f('b.pdf', { md5Checksum: 'x', modifiedTime: '2026-05-01T00:00:00Z' })
    ], now);
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0]!.keep.name).toBe('b.pdf');
    expect(r.duplicates[0]!.candidates.map(c => c.name)).toEqual(['a.pdf']);
    expect(r.reclaimableBytes).toBe(1000);
  });
  it('groups (1) and Copy of names with same mime', () => {
    const r = analyzeDriveCleanupSuggestions([
      f('Shelf Notes.pdf', { modifiedTime: '2026-05-01T00:00:00Z' }),
      f('shelf notes (1).pdf', { modifiedTime: '2026-05-02T00:00:00Z' }),
      f('Copy of Shelf  Notes.pdf', { modifiedTime: '2026-04-01T00:00:00Z' }),
      f('shelf notes.png', { mimeType: 'image/png' })
    ], now);
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0]!.keep.name).toBe('shelf notes (1).pdf');
    expect(r.duplicates[0]!.candidates).toHaveLength(2);
  });
  it('flags zero-byte and untitled files', () => {
    const r = analyzeDriveCleanupSuggestions([f('empty.pdf', { size: 0 }), f('Untitled document'), f('tmp123.pdf'), f('kept.pdf')], now);
    expect(r.emptyOrInvalid.map(x => x.name).sort()).toEqual(['Untitled document', 'empty.pdf', 'tmp123.pdf']);
  });
  it('flags expired and stale files for review', () => {
    const r = analyzeDriveCleanupSuggestions([
      f('old.pdf', { modifiedTime: '2024-01-01T00:00:00Z' }),
      f('exp.pdf', { expiryDate: '2026-01-01' }),
      f('fresh.pdf'),
      f('dated.pdf', { documentDate: '2020-01-01' })
    ], now);
    const by = Object.fromEntries(r.expiredOrStale.map(x => [x.name, x.why]));
    expect(by).toEqual({ 'old.pdf': 'stale', 'exp.pdf': 'expired', 'dated.pdf': 'stale' });
    expect(r.reclaimableBytes).toBe(0);
  });
  it('sorts large files descending', () => {
    const r = analyzeDriveCleanupSuggestions([f('s.pdf', { size: 30 * MB }), f('b.pdf', { size: 90 * MB }), f('t.pdf', { size: 25 * MB - 1 })], now);
    expect(r.largeFiles.map(x => x.name)).toEqual(['b.pdf', 's.pdf']);
    expect(r.totalScanned).toBe(3);
    expect(r.totalSuggestions).toBe(2);
  });
  it('derives lowercase filename tokens', () => {
    expect(filenameTags('Shelf_Notes-2024.PDF')).toEqual(['shelf', 'notes', '2024']);
  });
});
