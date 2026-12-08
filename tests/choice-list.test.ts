import { expect, it } from 'vitest';
import { setFieldChoices, type TrackerContract } from '../apps/health-web/src/trackers.ts';

const shelf: TrackerContract = {
  name: 'Shelf',
  timeField: 'on_date',
  fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'shelf', label: 'Shelf', type: 'choice', choices: ['top'], required: false }
  ]
};

it('replaces the stored words on a choice field', () => {
  const next = setFieldChoices(shelf, { field: 'shelf', values: ['top', 'low'] });
  expect(next.fields.find(field => field.name === 'shelf')?.choices).toEqual(['top', 'low']);
});

it('refuses a choice change on a field that is not a list', () => {
  expect(() => setFieldChoices(shelf, { field: 'on_date', values: ['today'] })).toThrow(/not a choice list/);
});
