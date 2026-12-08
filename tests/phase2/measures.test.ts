import { describe, expect, it } from 'vitest';
import { applyMeasureChain } from '../../apps/health-web/src/measures.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFlat } from '../../apps/health-web/src/datasets.js';
import { recipeShapesFrom } from '../../apps/health-web/src/blocks.js';
import { addFileRecord, readFileRecords } from '../../apps/health-web/src/file-store.js';

describe('measure links', () => {
  it('converts a teaspoon of flax through the item link, not a shared spoon weight', () => {
    const converted = applyMeasureChain(2, 'tsp', [{ measure: 'tsp', toAmount: 2.5, toMeasure: 'g' }], 'g');
    expect(converted).toEqual({ amount: 5, unit: 'g' });
  });

  it('keeps a different factor for the same spoon on another item', () => {
    const chia = applyMeasureChain(1, 'tsp', [{ measure: 'tsp', toAmount: 4, toMeasure: 'g' }], 'g');
    expect(chia).toEqual({ amount: 4, unit: 'g' });
  });

  it('converts kilograms with the shared mass rule', () => {
    expect(applyMeasureChain(1.5, 'kg', [], 'g')).toEqual({ amount: 1500, unit: 'g' });
  });

  it('does not invent a gram weight for a bowl', () => {
    expect(applyMeasureChain(1, 'bowl', [], 'g')).toBeUndefined();
  });

  it('converts a cup only when the item already prefers millilitres', () => {
    expect(applyMeasureChain(1, 'cup', [])).toBeUndefined();
    expect(applyMeasureChain(1, 'cup', [], 'g')).toBeUndefined();
    expect(applyMeasureChain(1, 'cup', [], 'ml')).toEqual({ amount: 240, unit: 'ml' });
  });

  it('reads a flat dataset through the shared reader', async () => {
    let sql = '';
    const rows = await readFlat({
      query: async (text, params) => {
        sql = text;
        expect(params).toEqual(['home']);
        return { rows: [{ item: 'flax seed', measure: 'tsp', toAmount: '2.5', toMeasure: 'g' }] };
      }
    }, 'home', 'records.measures@1');
    expect(sql).toContain('item_measures');
    expect(rows?.[0]).toMatchObject({ item: 'flax seed', toAmount: 2.5 });
  });

  it('keeps a custom picture to known shapes', () => {
    expect(recipeShapesFrom({ shapes: ['bar', 'eval', 'dot'] })).toEqual(['bar', 'dot']);
    expect(recipeShapesFrom({ shapes: ['ring', 'arc', 'dot'] })).toEqual(['arc', 'dot']);
  });

  it('writes a named number to the file store', () => {
    const dir = mkdtempSync(join(tmpdir(), 'life-os-records-'));
    addFileRecord('home', { name: 'steps', value: 8400, note: '' }, dir);
    expect(readFileRecords('home', dir)).toEqual([{ name: 'steps', value: 8400, note: '', owner: '', date: new Date().toISOString().slice(0, 10) }]);
  });
});
