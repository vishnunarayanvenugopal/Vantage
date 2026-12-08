import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { personalReadCalculation, personalReviseFormula, personalReviseLayout } from '../apps/health-web/src/personal-adaptive.js';
import { goalSatisfied } from '../apps/health-web/src/table-goals.js';

const workspace = 'personal-0123456789abcdef';
const username = 'owner';
const trackerId = '11111111-1111-4111-8111-111111111111';

const page = {
  schemaVersion: 1,
  title: 'Board',
  queries: [],
  components: [
    { id: 'heading', lego: 'ui.heading@1', text: 'Hello', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } },
    { id: 'note', lego: 'ui.text@1', text: 'Note', placement: { row: 2, column: 1, span: 12, mobileSpan: 12 } }
  ]
};

const calculation = {
  name: 'Total',
  unit: 'points',
  expression: 'left + right',
  inputs: { left: { constant: 1 }, right: { constant: 2 } },
  approvedAt: '2026-01-01T00:00:00.000Z'
};

function poolFor(options: { page?: unknown; record?: unknown; capture: { page?: unknown; record?: unknown } }): Pool {
  const query = async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, ' ');
    if (text.includes('SELECT description FROM personal_layouts')) {
      return { rows: [{ description: options.page }], rowCount: 1 };
    }
    if (text.includes('UPDATE personal_layouts SET description')) {
      options.capture.page = JSON.parse(String(params[0]));
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('FROM tracker_contracts')) {
      return { rows: [{ id: trackerId, name: 'Notes', version: 1, timeField: 'when', fields: [] }], rowCount: 1 };
    }
    if (text.includes('SELECT record, previous FROM table_settings')) {
      return { rows: [{ record: options.record, previous: null }], rowCount: 1 };
    }
    if (text.includes('INSERT INTO table_settings')) {
      options.capture.record = JSON.parse(String(params[4]));
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return { query } as unknown as Pool;
}

describe('saved dashboard edits', () => {
  it('updates text and row on the same revision and ignores an unknown card', async () => {
    const capture: { page?: { components: Array<{ id: string; text?: string; placement: { row: number; column: number; span: number } }> } } = {};
    const result = await personalReviseLayout(poolFor({ page, capture }), {
      workspace, username, revision: 4,
      components: [
        { id: 'missing', text: 'nope' },
        { id: 'note', text: 'Updated note', row: 1 },
        { id: 'heading', row: 2 }
      ]
    });
    expect(result.revision).toBe(4);
    const components = capture.page?.components ?? [];
    expect(components.map(item => item.id)).toEqual(['heading', 'note']);
    expect(components.find(item => item.id === 'note')).toMatchObject({ text: 'Updated note', placement: { row: 1, column: 1, span: 12 } });
    expect(components.find(item => item.id === 'heading')?.placement.row).toBe(2);
  });

  it('replaces an expression and keeps the input names', async () => {
    const capture: { record?: { calculations: Array<{ name: string; unit: string; expression: string; inputs: Record<string, unknown> }> } } = {};
    const result = await personalReviseFormula(poolFor({ record: { blocks: [], calculations: [calculation] }, capture }), {
      workspace, username, table: 'Notes', name: 'Total', expression: 'left * right'
    });
    expect(result).toEqual({ name: 'Total' });
    expect(capture.record?.calculations[0]).toMatchObject({
      name: 'Total', unit: 'points', expression: 'left * right',
      inputs: { left: { constant: 1 }, right: { constant: 2 } }
    });
  });

  it('rejects an expression that names an input the calculation does not have', async () => {
    const capture = {};
    await expect(personalReviseFormula(poolFor({ record: { blocks: [], calculations: [calculation] }, capture }), {
      workspace, username, table: 'Notes', name: 'Total', expression: 'left + extra'
    })).rejects.toThrow(/extra/);
  });

  it('returns a calculation expression and input names', async () => {
    const loaded = await personalReadCalculation(poolFor({ record: { blocks: [], calculations: [calculation] }, capture: {} }), {
      workspace, username, table: 'Notes', name: 'Total'
    });
    expect(loaded).toMatchObject({
      name: 'Total',
      expression: 'left + right',
      unit: 'points',
      inputNames: ['left', 'right']
    });
  });
});

describe('goal tone', () => {
  it('treats at-least goals as met when over or on target', () => {
    expect(goalSatisfied('over', 'at-least')).toBe(true);
    expect(goalSatisfied('under', 'at-least')).toBe(false);
  });
  it('treats at-most goals as met when under or on target', () => {
    expect(goalSatisfied('under', 'at-most')).toBe(true);
    expect(goalSatisfied('over', 'at-most')).toBe(false);
  });
});
