import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { buildDriveArchivePath, normalizeRootFolder } from '../apps/health-web/src/drive-vault.js';
import {
  commitDocumentPreview,
  computeNumericRangeFlag,
  mergeExtractedRows,
  splitIntoChunks,
  deletePdfUnlockRule,
  listPdfUnlockRules,
  parseDelimitedText,
  parseDocumentForTracker,
  resolvePdfVaultSecrets,
  savePdfUnlockRule
} from '../apps/health-web/src/statement-import.js';

function createMockPool() {
  const tracker = {
    id: 'trk-reading-1',
    name: 'Reading',
    timeField: 'on_date',
    time_field: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'label', label: 'Label', type: 'text', required: true },
      { name: 'zone', label: 'Zone', type: 'choice', choices: ['North', 'South', 'Other'], required: false },
      { name: 'amount', label: 'Amount', type: 'number', required: false }
    ],
    version: 1
  };

  const entries: Array<{
    id: string;
    workspace: string;
    owner: string;
    trackerId: string;
    values: Record<string, unknown>;
    retryKey: string;
  }> = [];

  const profiles = new Map<string, Record<string, unknown>>();

  const pool = {
    async query(sql: string, params: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();

      if (normalized.includes('FROM personal_profile')) {
        const ws = String(params[0] ?? '');
        return { rows: [{ value: profiles.get(ws) ?? {} }] };
      }
      if (normalized.includes('INSERT INTO personal_profile')) {
        const ws = String(params[0] ?? '');
        const val = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
        profiles.set(ws, val as Record<string, unknown>);
        return { rows: [] };
      }
      if (normalized.includes('FROM tracker_contracts') && normalized.includes('id=$')) {
        if (params.includes(tracker.id)) {
          return { rows: [tracker] };
        }
        return { rows: [] };
      }
      if (normalized.includes('FROM tracker_contracts')) {
        return { rows: [tracker] };
      }
      if (normalized.includes('SELECT retry_key FROM tracker_entries')) {
        const keys = Array.isArray(params[2]) ? (params[2] as string[]) : [];
        const matched = entries
          .filter(e => e.workspace === params[0] && e.owner === params[1] && keys.includes(e.retryKey))
          .map(e => ({ retry_key: e.retryKey }));
        return { rows: matched };
      }
      if (normalized.includes('SELECT id, values FROM tracker_entries') && normalized.includes('retry_key=')) {
        const match = entries.find(
          e => e.workspace === params[0] && e.owner === params[1] && e.retryKey === params[2]
        );
        return { rows: match ? [{ id: match.id, values: match.values }] : [] };
      }
      if (normalized.startsWith('INSERT INTO tracker_entries')) {
        const [id, workspace, owner, , trackerId, , , , valuesJson, retryKey] = params as [
          string, string, string, string, string, number, string, string, string, string
        ];
        entries.push({
          id,
          workspace,
          owner,
          trackerId,
          values: typeof valuesJson === 'string' ? JSON.parse(valuesJson) : valuesJson,
          retryKey
        });
        return { rows: [] };
      }
      return { rows: [] };
    }
  } as unknown as Pool;

  return { pool, tracker, entries, profiles };
}

describe('parseDelimitedText', () => {
  it('skips leading metadata preamble lines and parses quoted commas, escaped quotes, and CRLF', () => {
    const csv = [
      'Export Report',
      'Generated: 2026-04-01',
      '',
      'Date,Label,Zone,Amount',
      '2026-04-01,"Sensor ""Alpha"", Bay 1",North,"1,250.50"',
      '2026-04-02,"Sensor Beta, Bay 2",South,840'
    ].join('\r\n');

    const parsed = parseDelimitedText(csv);
    expect(parsed.headers).toEqual(['Date', 'Label', 'Zone', 'Amount']);
    expect(parsed.rows).toEqual([
      { Date: '2026-04-01', Label: 'Sensor "Alpha", Bay 1', Zone: 'North', Amount: '1,250.50' },
      { Date: '2026-04-02', Label: 'Sensor Beta, Bay 2', Zone: 'South', Amount: '840' }
    ]);
  });
});

describe('parseDocumentForTracker & commitDocumentPreview', () => {
  it('previews without mutating tracker_entries, commits cleanly, and deduplicates re-uploads', async () => {
    const { pool, tracker, entries } = createMockPool();
    const csv = [
      'Station Export Summary',
      'Date,Label,Zone,Amount',
      '2026-04-01,"Station A, Wing 1",North,42.5',
      '2026-04-02,"Station B",South,19',
      '2026-04-02,"Station B",South,19'
    ].join('\n');

    const base64 = Buffer.from(csv, 'utf8').toString('base64');

    const preview = await parseDocumentForTracker({
      pool,
      workspace: 'personal-1234567890abcdef',
      owner: 'tester',
      trackerId: tracker.id,
      fileName: 'readings.csv',
      mimeType: 'text/csv',
      base64
    });

    // Zero writes before commit
    expect(entries).toHaveLength(0);
    expect(preview.targetTable).toBe('Reading');
    expect(preview.totalParsed).toBe(3);
    expect(preview.newRowCount).toBe(2);
    expect(preview.duplicateCount).toBe(1);
    expect(preview.sampleRows).toHaveLength(2);

    const committed = await commitDocumentPreview({
      pool,
      workspace: 'personal-1234567890abcdef',
      owner: 'tester',
      previewId: preview.previewId
    });

    expect(committed).toMatchObject({
      ok: true,
      imported: 2,
      skippedDuplicates: 1,
      tableName: 'Reading'
    });
    expect(entries).toHaveLength(2);

    // Preview is consumed on commit
    await expect(
      commitDocumentPreview({
        pool,
        workspace: 'personal-1234567890abcdef',
        owner: 'tester',
        previewId: preview.previewId
      })
    ).rejects.toThrow(/not found or expired/i);

    // Re-uploading the same CSV detects all rows as duplicates
    const secondPreview = await parseDocumentForTracker({
      pool,
      workspace: 'personal-1234567890abcdef',
      owner: 'tester',
      trackerId: tracker.id,
      fileName: 'readings.csv',
      mimeType: 'text/csv',
      base64
    });

    expect(secondPreview.totalParsed).toBe(3);
    expect(secondPreview.newRowCount).toBe(0);
    expect(secondPreview.duplicateCount).toBe(3);
  });
});

describe('PDF unlock vault (AES-256-GCM)', () => {
  it('encrypts secrets at rest, never exposes plaintext/ciphertext in listings, prioritizes filename matches, and deletes cleanly', async () => {
    const prevKey = process.env.LIFE_OS_BACKUP_KEY;
    process.env.LIFE_OS_BACKUP_KEY = 'test-vault-master-key-for-unit-tests';
    try {
      const { pool, profiles } = createMockPool();
      const ws = 'personal-1234567890abcdef';
      const owner = 'tester';

      const fallbackRule = await savePdfUnlockRule(pool, ws, owner, {
        label: 'General archive key',
        secret: 'FallBack#991'
      });
      const matchedRule = await savePdfUnlockRule(pool, ws, owner, {
        label: 'Quarterly export key',
        matchPattern: 'quarterly',
        secret: 'Quart3rly!42'
      });

      // Plaintext secrets must never appear in persisted personal_profile JSON
      const storedJson = JSON.stringify(profiles.get(ws) ?? {});
      expect(storedJson).not.toContain('FallBack#991');
      expect(storedJson).not.toContain('Quart3rly!42');

      // Listing returns only safe metadata (no secret, iv, tag, cipher)
      const listed = await listPdfUnlockRules(pool, ws, owner);
      expect(listed).toHaveLength(2);
      for (const item of listed) {
        expect(Object.keys(item).sort()).toEqual(['createdAt', 'id', 'label', 'matchPattern']);
      }
      expect(JSON.stringify(listed)).not.toContain('FallBack#991');
      expect(JSON.stringify(listed)).not.toContain('Quart3rly!42');

      // Matching rule is prioritized case-insensitively ahead of remaining rules
      const resolvedForMatch = await resolvePdfVaultSecrets(pool, ws, owner, '2026-QUARTERLY-summary.pdf');
      expect(resolvedForMatch).toEqual(['Quart3rly!42', 'FallBack#991']);

      // Deleting removes the rule from storage and listings
      const remaining = await deletePdfUnlockRule(pool, ws, owner, matchedRule.id);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.id).toBe(fallbackRule.id);

      const resolvedAfterDelete = await resolvePdfVaultSecrets(pool, ws, owner, '2026-QUARTERLY-summary.pdf');
      expect(resolvedAfterDelete).toEqual(['FallBack#991']);
    } finally {
      if (prevKey === undefined) delete process.env.LIFE_OS_BACKUP_KEY;
      else process.env.LIFE_OS_BACKUP_KEY = prevKey;
    }
  });
});

describe('computeNumericRangeFlag', () => {
  it('flags low, high and normal from numeric limits and stays blank when it cannot judge', () => {
    expect(computeNumericRangeFlag(3, 4, 10)).toBe('low');
    expect(computeNumericRangeFlag(11.5, 4, 10)).toBe('high');
    expect(computeNumericRangeFlag(10, 4, 10)).toBe('normal');
    expect(computeNumericRangeFlag('7', '4', '10')).toBe('normal');
    expect(computeNumericRangeFlag(2, undefined, 10)).toBe('normal');
    expect(computeNumericRangeFlag(12, null, 10)).toBe('high');
    expect(computeNumericRangeFlag(5, '', '')).toBe('');
    expect(computeNumericRangeFlag('n/a', 1, 2)).toBe('');
    expect(computeNumericRangeFlag(undefined, 1, 2)).toBe('');
  });
});

describe('multi-page chunking', () => {
  it('keeps every page, packs pages into chunks of at most 10,000 chars, and reports no truncation', () => {
    const pages = Array.from({ length: 12 }, (_, i) => `row ${i}\n` + 'x'.repeat(3_000));
    const split = splitIntoChunks(pages.join('\f'));
    expect(split.pageCount).toBe(12);
    expect(split.truncated).toBe(false);
    expect(split.chunks.length).toBeGreaterThan(1);
    for (const chunk of split.chunks) expect(chunk.length).toBeLessThanOrEqual(10_000);
    const joined = split.chunks.join('\n');
    for (let i = 0; i < 12; i += 1) expect(joined).toContain(`row ${i}`);
  });

  it('cuts an oversized page on line breaks and flags truncation past 8 chunks', () => {
    const bigPage = Array.from({ length: 4_000 }, (_, i) => `line ${i} ${'y'.repeat(30)}`).join('\n');
    const split = splitIntoChunks(bigPage);
    expect(split.chunks.length).toBe(8);
    expect(split.truncated).toBe(true);
    for (const chunk of split.chunks) expect(chunk.length).toBeLessThanOrEqual(10_000);
  });

  it('merges rows from several chunks and drops exact repeats', () => {
    const merged = mergeExtractedRows([
      [{ parameter: 'a', value: 1 }, { parameter: 'b', value: 2 }],
      [{ parameter: 'b', value: 2 }, { parameter: 'c ', value: 3 }],
      [{ parameter: 'c', value: 3 }, { parameter: 'd', value: 4 }]
    ]);
    expect(merged.map(r => String(r.parameter).trim())).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('buildDriveArchivePath', () => {
  const now = new Date('2026-03-09T10:00:00Z');
  it('puts reports and scans in their own month folders', () => {
    expect(buildDriveArchivePath('AppData/Vantage', 'report', 'panel.pdf', now)).toBe('AppData/Vantage/Reports-PDF/2026-03/panel.pdf');
    expect(buildDriveArchivePath('AppData/Vantage', 'scan', 'scan one.png', now)).toBe('AppData/Vantage/Scans-and-Imaging/2026-03/scan one.png');
  });
  it('cleans file names and root folders so nothing escapes the vault', () => {
    expect(buildDriveArchivePath('/AppData//Vantage/', 'report', '../../etc/passwd', now)).toBe('AppData/Vantage/Reports-PDF/2026-03/passwd');
    expect(normalizeRootFolder('../x/..')).not.toContain('..');
    expect(normalizeRootFolder('')).toBe('AppData/Vantage');
  });
});

describe('auto-proposed table and image reports', () => {
  it('proposes a long-format table, fills blank flags from limits, and reads an image through the vision generator', async () => {
    const { pool, entries } = createMockPool();
    const rows = {
      rows: [
        { on_date: '2026-03-01', parameter: 'alpha', value: 12, unit: 'u', ref_low: 4, ref_high: 10 },
        { on_date: '2026-03-01', parameter: 'beta', value: 7, unit: 'u', ref_low: 4, ref_high: 10 },
        { on_date: '2026-03-01', parameter: 'gamma', value: 1, unit: 'u', ref_low: 4, ref_high: 10 }
      ],
      insights: ['one image page']
    };
    let seenImages = 0;
    const preview = await parseDocumentForTracker({
      pool,
      workspace: 'personal-1234567890abcdef',
      owner: 'tester',
      autoProposeTable: true,
      fileName: 'report.png',
      mimeType: 'image/png',
      base64: Buffer.from('not-really-a-png').toString('base64'),
      generateWithImages: async (_prompt, images) => {
        seenImages = images.length;
        return JSON.stringify(rows);
      }
    });
    expect(seenImages).toBe(1);
    expect(entries).toHaveLength(0);
    expect(preview.proposedTable).toBe(true);
    expect(preview.trackerId).toBe('');
    expect(preview.fileKind).toBe('scan');
    expect(preview.chunkCount).toBe(1);
    expect(preview.truncated).toBe(false);
    expect(preview.totalParsed).toBe(3);
    expect(preview.flaggedCount).toBe(2);
    const flags = Object.fromEntries(preview.sampleRows.map(r => [r.parameter, r.flag]));
    expect(flags).toEqual({ alpha: 'high', beta: 'normal', gamma: 'low' });
  });

  it('refuses a missing table unless auto-propose is on', async () => {
    const { pool } = createMockPool();
    await expect(parseDocumentForTracker({
      pool, workspace: 'w', owner: 'o', fileName: 'a.csv', base64: Buffer.from('a,b\n1,2').toString('base64')
    })).rejects.toThrow(/Target table/);
  });
});
