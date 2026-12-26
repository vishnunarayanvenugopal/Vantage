import { describe, expect, it } from 'vitest';
import {
  backupLocation, buildBackupBundle, exportFullUserWorkspaceBackup, listUsersDueForBackup, redactSecrets, verifyBackupBundle, type BackupBundle
} from '../apps/health-web/src/drive-backup.js';

const profileRow = {
  workspace: 'ws-1',
  value: {
    name: 'Sam',
    documentArchivesByUser: { sam: [{ archiveId: 'a1', name: 'file.pdf' }, { archiveId: 'a2', name: 'other.pdf' }] },
    driveVault: { sam: { enabled: true, mode: 'oauth', encryptedRefreshToken: 'SECRET-TOKEN', rootFolder: 'AppData/Vantage' } },
    calendarSync: { sam: { accounts: [{ label: 'x', encryptedUrl: 'SECRET-URL', syncRule: 'daily' }] } }
  }
};
const tables = { personal_profile: [profileRow], shelf_rows: [{ id: 1, pages: 10 }, { id: 2, pages: 20 }], empty_table: [] };

describe('secret redaction', () => {
  it('strips sealed credentials at any depth and keeps everything else', () => {
    const out = redactSecrets(profileRow);
    const text = JSON.stringify(out);
    expect(text).not.toContain('SECRET-TOKEN');
    expect(text).not.toContain('SECRET-URL');
    expect(text).not.toContain('encryptedRefreshToken');
    expect(text).not.toContain('encryptedUrl');
    expect(out.value.documentArchivesByUser.sam).toHaveLength(2);
    expect(out.value.driveVault.sam.rootFolder).toBe('AppData/Vantage');
    expect(out.value.calendarSync.sam.accounts[0]?.syncRule).toBe('daily');
    expect(profileRow.value.driveVault.sam.encryptedRefreshToken).toBe('SECRET-TOKEN');
  });
});

describe('bundle format', () => {
  it('has the full shape, counts, and a verifiable digest', () => {
    const bundle = buildBackupBundle({ workspaceId: 'ws-1', owner: 'sam', tables, now: new Date('2026-12-26T10:00:00Z') });
    expect(bundle.schemaVersion).toBe(2);
    expect(bundle.workspaceId).toBe('ws-1');
    expect(bundle.owner).toBe('sam');
    expect(bundle.exportedAt).toBe('2026-12-26T10:00:00.000Z');
    expect(bundle.tableCounts).toEqual({ empty_table: 0, personal_profile: 1, shelf_rows: 2 });
    expect(bundle.totalRows).toBe(3);
    expect(bundle.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyBackupBundle(bundle)).toBe(true);
    expect(verifyBackupBundle({ ...bundle, totalRows: 99, tables: { ...bundle.tables, shelf_rows: [] } } as BackupBundle)).toBe(false);
  });

  it('names the file and folder by UTC date', () => {
    expect(backupLocation(undefined, new Date('2026-03-05T23:59:00Z'))).toEqual({ fileName: 'vantage-backup-2026-03-05.json', folderPath: 'AppData/Vantage/Backups/2026-03' });
    expect(backupLocation('My Root', new Date('2026-12-01T00:00:00Z')).folderPath).toBe('My Root/Backups/2026-12');
  });
});

/** A minimal stand-in for the database: it answers the catalogue query and one read per table. */
function fakePool(data: Record<string, unknown[]>, broken: string[] = []) {
  return {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('information_schema')) {
        return { rows: [...Object.keys(data), ...broken, 'device_logins'].map(table_name => ({ table_name, column_name: 'workspace' })) };
      }
      const name = /FROM "([^"]+)"/.exec(sql)?.[1] ?? '';
      if (broken.includes(name)) throw new Error('relation missing');
      expect(params).toEqual(['ws-1']);
      return { rows: (data[name] ?? []).map(row => ({ row })) };
    }
  } as never;
}

describe('export', () => {
  it('exports discovered tables, skips unreadable and runtime tables, and never leaks secrets', async () => {
    const out = await exportFullUserWorkspaceBackup(fakePool({ personal_profile: [profileRow], shelf_rows: [{ id: 1 }] }, ['optional_missing']), {
      workspaceId: 'ws-1', owner: 'sam', now: new Date('2026-12-26T10:00:00Z')
    });
    const parsed = JSON.parse(out.jsonBuffer.toString('utf8')) as BackupBundle;
    expect(out.fileName).toBe('vantage-backup-2026-12-26.json');
    expect(out.folderPath).toBe('AppData/Vantage/Backups/2026-12');
    expect(out.bytes).toBe(out.jsonBuffer.length);
    expect(out.totalRows).toBe(2);
    expect(out.tableCounts).toEqual({ personal_profile: 1, shelf_rows: 1 });
    expect(Object.keys(parsed.tables)).not.toContain('device_logins');
    expect(Object.keys(parsed.tables)).not.toContain('optional_missing');
    expect(parsed.sha256).toBe(out.sha256);
    expect(verifyBackupBundle(parsed)).toBe(true);
    expect(out.jsonBuffer.toString('utf8')).not.toContain('SECRET');
  });
});

describe('who is due', () => {
  it('lists only enabled oauth users without a backup today', async () => {
    const pool = { async query() {
      return { rows: [{ workspace: 'ws-1', value: { driveVault: {
        a: { enabled: true, mode: 'oauth', lastBackupDate: '2026-12-25' },
        b: { enabled: true, mode: 'oauth', lastBackupDate: '2026-12-26' },
        c: { enabled: false, mode: 'oauth' },
        d: { enabled: true, mode: 'rclone' }
      } } }] };
    } } as never;
    expect(await listUsersDueForBackup(pool, '2026-12-26')).toEqual([{ workspaceId: 'ws-1', owner: 'a' }]);
  });
});
