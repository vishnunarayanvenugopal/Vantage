import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import {
  commitDocumentPreview,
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

    expect(committed).toEqual({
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
