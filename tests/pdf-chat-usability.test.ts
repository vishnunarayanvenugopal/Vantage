import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { splitAgreement } from '../apps/health-web/src/assistant-config.js';
import { isStrayConfirmation, nothingPendingReply, pendingDocumentsPromptBlock } from '../apps/health-web/src/chat-context.js';
import { upsertDocumentArchives, listIndexedDocuments } from '../apps/health-web/src/drive-vault.js';
import { commitDocumentPreview, listPendingDocumentPreviewsForUser, parseDocumentForTracker } from '../apps/health-web/src/statement-import.js';

function createPool() {
  const tracker = {
    id: 'trk-reading-1',
    name: 'Reading',
    timeField: 'on_date',
    time_field: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'pages', label: 'Pages', type: 'number', required: false },
      { name: 'shelf', label: 'Shelf', type: 'text', required: false }
    ],
    version: 1
  };
  const profiles = new Map<string, Record<string, unknown>>();
  const entries: Array<{ retryKey: string }> = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('FROM personal_profile')) return { rows: [{ value: profiles.get(String(params[0])) ?? {} }] };
      if (q.includes('INSERT INTO personal_profile')) {
        profiles.set(String(params[0]), JSON.parse(String(params[1])));
        return { rows: [] };
      }
      if (q.includes('FROM tracker_contracts')) return { rows: [tracker] };
      if (q.includes('SELECT retry_key FROM tracker_entries')) return { rows: [] };
      if (q.includes('SELECT id, values FROM tracker_entries')) return { rows: [] };
      if (q.startsWith('INSERT INTO tracker_entries')) {
        entries.push({ retryKey: String(params[9]) });
        return { rows: [] };
      }
      return { rows: [] };
    }
  } as unknown as Pool;
  return { pool, tracker, entries, profiles };
}

const csv = ['Date,Pages,Shelf', '2026-04-01,30,A', '2026-04-02,12,B'].join('\n');
const upload = (pool: Pool, trackerId: string, workspace: string, owner: string) =>
  parseDocumentForTracker({
    pool, workspace, owner, trackerId,
    fileName: `${owner}-log.csv`, mimeType: 'text/csv',
    base64: Buffer.from(csv, 'utf8').toString('base64')
  });

afterEach(() => vi.useRealTimers());

describe('listPendingDocumentPreviewsForUser', () => {
  it('is scoped by workspace and owner and drops expired previews', async () => {
    const { pool, tracker } = createPool();
    const mine = await upload(pool, tracker.id, 'ws-a', 'ann');
    await upload(pool, tracker.id, 'ws-a', 'bob');
    await upload(pool, tracker.id, 'ws-b', 'ann');

    const list = listPendingDocumentPreviewsForUser('ws-a', 'ann');
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual({
      previewId: mine.previewId,
      fileName: 'ann-log.csv',
      tableName: 'Reading',
      totalParsed: 2,
      flaggedCount: 0
    });
    expect(listPendingDocumentPreviewsForUser('ws-a', 'nobody')).toEqual([]);

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 31 * 60 * 1000);
    expect(listPendingDocumentPreviewsForUser('ws-a', 'ann')).toEqual([]);
    expect(listPendingDocumentPreviewsForUser('ws-b', 'ann')).toEqual([]);
  });

  it('disappears once committed, and the commit result names the file', async () => {
    const { pool, tracker, entries } = createPool();
    const preview = await upload(pool, tracker.id, 'ws-c', 'cy');
    const result = await commitDocumentPreview({ pool, workspace: 'ws-c', owner: 'cy', previewId: preview.previewId });
    expect(result).toMatchObject({ ok: true, imported: 2, fileName: 'cy-log.csv', driveWebViewLink: null });
    expect(entries).toHaveLength(2);
    expect(listPendingDocumentPreviewsForUser('ws-c', 'cy')).toEqual([]);
  });
});

describe('archive status', () => {
  it('marks a stored file archived, then committed when its rows are saved', async () => {
    const { pool, tracker } = createPool();
    const [stored] = await upsertDocumentArchives(pool, 'ws-d', 'dee', [{ name: 'dee-log.csv', status: 'archived' }]);
    expect(stored?.status).toBe('archived');
    expect(stored?.archivedAt).toBeTruthy();

    const preview = await upload(pool, tracker.id, 'ws-d', 'dee');
    await commitDocumentPreview({
      pool, workspace: 'ws-d', owner: 'dee', previewId: preview.previewId,
      archiveFile: async () => ({ fileUrl: 'local:/x', archiveId: stored!.archiveId })
    });
    const [after] = await listIndexedDocuments(pool, 'ws-d', 'dee');
    expect(after).toMatchObject({ status: 'committed', rowCount: 2, archivedAt: stored!.archivedAt });
  });
});

describe('stray confirmation', () => {
  it.each(['yes', 'Yeah', 'yep', 'confirm', 'save it', 'yes!'])('treats bare "%s" with nothing pending as stray', text => {
    expect(isStrayConfirmation(text, splitAgreement, false, 0)).toBe(true);
  });

  it('is not stray when a change or a document is waiting, or the message has a request', () => {
    expect(isStrayConfirmation('yes', splitAgreement, true, 0)).toBe(false);
    expect(isStrayConfirmation('yes', splitAgreement, false, 1)).toBe(false);
    expect(isStrayConfirmation('how many pages did I read', splitAgreement, false, 0)).toBe(false);
  });

  it('gives an honest fixed reply and tells the model what to say with no document attached', () => {
    expect(nothingPendingReply).toBe("Nothing is waiting for confirmation right now. Let me know what you'd like to log or check!");
    expect(pendingDocumentsPromptBlock([])).toContain('invite them to upload or attach the file directly');
    const withDoc = pendingDocumentsPromptBlock([{ previewId: 'p1', fileName: 'f.csv', tableName: 'Reading', totalParsed: 2, flaggedCount: 0 }]);
    expect(withDoc).toContain('document.commit_pending');
    expect(withDoc).toContain('p1');
  });
});
