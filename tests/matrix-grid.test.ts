import { expect, it } from 'vitest';
import { matrixGrid, parseAxisOrder } from '../apps/health-web/public/legos/matrix.js';

it('keeps listed rows and columns when no record uses them, and groups the rest', () => {
  const order = parseAxisOrder('north, south; soon, later');
  const grid = matrixGrid([
    { lane: 'north', when: 'soon', title: 'Shelf', mark: 'open' },
    { lane: 'north', when: 'soon', title: 'Lamp', mark: 'done' },
    { lane: 'east', when: 'later', title: 'Map', mark: 'open' }
  ], {
    rowField: 'lane', columnField: 'when', labelField: 'title', statusField: 'mark',
    rowOrder: order.rows, columnOrder: order.columns, query: ''
  });
  expect(grid.rowNames).toEqual(['north', 'south', 'east']);
  expect(grid.columnNames).toEqual(['soon', 'later']);
  expect(grid.cells.get('north\u0000soon')?.map(card => card.title)).toEqual(['Shelf', 'Lamp']);
  expect(grid.cells.get('south\u0000soon')).toBeUndefined();
});

it('filters cards by any stored text', () => {
  const grid = matrixGrid([
    { lane: 'north', when: 'soon', title: 'Shelf' },
    { lane: 'north', when: 'later', title: 'Lamp' }
  ], { rowField: 'lane', columnField: 'when', labelField: 'title', query: 'lamp' });
  expect(grid.cells.get('north\u0000later')?.map(card => card.title)).toEqual(['Lamp']);
  expect(grid.cells.has('north\u0000soon')).toBe(false);
});
