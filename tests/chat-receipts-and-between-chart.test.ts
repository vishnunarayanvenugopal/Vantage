import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fieldTable, joinPreview, provenanceFooter, savedRowsReceipt } from '../apps/health-web/src/conversation-runtime.js';
import { goalStatusLine } from '../apps/health-web/src/table-goals.js';
import { emptyTableSettings, stampApproval } from '../apps/health-web/src/table-settings.js';
import { betweenFavorable } from '../apps/health-web/public/legos/line.js';

/**
 * Neutral fixtures only: a reading table with on_date, pages and shelf. Nothing here is about health or money.
 */
const fields = [
  { name: 'on_date', label: 'Date', type: 'date' },
  { name: 'pages', label: 'Pages read', type: 'number', unit: 'pages' },
  { name: 'shelf', label: 'Shelf', type: 'text' }
];

const rowValues = [
  { on_date: '2026-12-27', pages: 20, shelf: 'Oak' },
  { on_date: '2026-12-28', pages: 35, shelf: 'Oak' },
  { on_date: '2026-12-29', pages: 12, shelf: 'Oak' }
];

describe('multi-row save receipts keep every value', () => {
  it('keeps the shared shelf value on all three rows of one receipt', () => {
    const saved = rowValues.map(values => ({
      saved: true,
      table: 'Reading',
      preview: fieldTable(values, fields),
      provenance: { reused: 0, looked: 0 }
    }));

    const receipt = savedRowsReceipt('Reading', saved);
    const lines = receipt.split('\n');
    expect(lines[0]).toBe('Saved on Reading. Undo removes this.');
    const shelfCells = lines.filter(line => line.startsWith('|') && line.includes('Oak'));
    expect(shelfCells).toHaveLength(3);
    expect(lines).toContain('| Date | Pages read | Shelf |');
  });

  it('does not drop a repeated value when previews are joined', () => {
    const previews = rowValues.map(values => fieldTable(values, fields));
    const joined = joinPreview(previews);
    const shelfRows = joined.split('\n').filter(line => line === '| Shelf | Oak |');
    expect(shelfRows).toHaveLength(3);
  });

  it('shows the footer once for the whole receipt', () => {
    const saved = rowValues.map((values, index) => ({
      preview: fieldTable(values, fields),
      provenance: { reused: index === 0 ? 1 : 0, looked: index === 2 ? 1 : 0 }
    }));
    const receipt = savedRowsReceipt('Reading', saved);
    expect(receipt.split('\n').filter(line => line.startsWith('Reused'))).toEqual(['Reused 1 saved item · 1 looked up']);
    expect(provenanceFooter({ reused: 3, looked: 0 })).toBe('Reused 3 saved items');
    expect(provenanceFooter({ reused: 0, looked: 0 })).toBe('');
  });
});

describe('fieldTable shows human labels and units', () => {
  it('prints each field by its label, with the unit after a number', () => {
    const table = fieldTable({ on_date: '2026-12-29', pages: 12, shelf: 'Oak' }, fields);
    expect(table).toContain('| Date | 2026-12-29 |');
    expect(table).toContain('| Pages read | 12 pages |');
    expect(table).toContain('| Shelf | Oak |');
    expect(table).not.toContain('| pages |');
  });

  it('falls back to the field name when a label is missing', () => {
    expect(fieldTable({ pages: 5 }, [{ name: 'pages' }])).toContain('| pages | 5 |');
    expect(fieldTable({ pages: 5 })).toContain('| pages | 5 |');
  });
});

describe('between goal band', () => {
  it('is favorable inside the band and unfavorable outside it', () => {
    expect(betweenFavorable(400, 350, 550)).toBe(true);
    expect(betweenFavorable(350, 350, 550)).toBe(true);
    expect(betweenFavorable(550, 350, 550)).toBe(true);
    expect(betweenFavorable(300, 350, 550)).toBe(false);
    expect(betweenFavorable(600, 350, 550)).toBe(false);
  });

  it('has no verdict without a band', () => {
    expect(betweenFavorable(400, Number.NaN, 550)).toBeNull();
  });

  it('is checked by node --check', () => {
    const file = join(import.meta.dirname, '..', 'apps', 'health-web', 'public', 'legos', 'line.js');
    expect(() => execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })).not.toThrow();
  });
});

describe('engine goal status for a calculation', () => {
  it('states the engine verdict in plain words', () => {
    const between = { comparator: 'between' as const, value: 350, valueHigh: 550 };
    expect(goalStatusLine(861, between)).toBe('861 is outside 350–550 (above by 311)');
    expect(goalStatusLine(300, between)).toBe('300 is outside 350–550 (below by 50)');
    expect(goalStatusLine(400, between)).toBe('400 is inside 350–550');
    expect(goalStatusLine(12.5, { comparator: 'at-least', value: 10 }, 'pages')).toBe('12.5 pages meets the goal of at least 10 pages');
  });
});

describe('a changed formula gets a new approval time', () => {
  const at = '2026-12-29T09:14:00.000Z';
  const before = '2026-01-01T00:00:00.000Z';
  const stored = {
    ...emptyTableSettings(),
    calculations: [{ name: 'Pages left', unit: 'pages', expression: 'total - read', inputs: { total: { constant: 300 }, read: { constant: 20 } }, approvedAt: before }]
  };

  it('stamps the new time when the expression changes, even if the old time was sent back', () => {
    const proposed = {
      calculations: [{ ...stored.calculations[0], expression: 'total - read - 1', approvedAt: before }]
    };
    const out = stampApproval(proposed, stored, at) as { calculations: Array<{ approvedAt: string }> };
    expect(out.calculations[0]?.approvedAt).toBe(at);
  });

  it('keeps the time when the formula is unchanged', () => {
    const proposed = { calculations: [{ ...stored.calculations[0], unit: 'pages' }] };
    const out = stampApproval(proposed, stored, at) as { calculations: Array<{ approvedAt: string }> };
    expect(out.calculations[0]?.approvedAt).toBe(before);
  });
});
