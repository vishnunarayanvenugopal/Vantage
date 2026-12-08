import { describe, expect, it } from 'vitest';
import { addField, amendsTodayRow, applyChoiceBands, fieldForModel, fillBlankChoices, matchStoredName, missingFromLatest, namesMatch, namesNear, parseEntryValues, recentReadingWindowMs, recentSameReading, removeField, scaleFromStored, trackerContract } from '../../apps/health-web/src/trackers.js';
import { createIntent, extractEntry, proposeTracker } from '../../apps/health-web/src/tracker-rules.js';

describe('custom trackers', () => {
  it('proposes a generic table and refuses files', () => {
    const proposal = proposeTracker('I want to track my reading and attach photos');
    expect(proposal.contract.name).toBe('Reading and attach photos');
    expect(proposal.contract.fields.map(field => field.type)).toEqual(['date', 'number', 'text']);
    expect(proposal.sample).toEqual([]);
    expect(proposal.note).toMatch(/public tracker was not used/);
    expect(proposal.refused[0]).toMatch(/Files/);
    expect(() => trackerContract.parse(proposal.contract)).not.toThrow();
  });

  it('lets the owner remove an optional field and keeps the date', () => {
    const { contract } = proposeTracker('track reading');
    const next = removeField(contract, 'notes');
    expect(next.fields.some(field => field.name === 'notes')).toBe(false);
    expect(() => removeField(contract, 'on_date')).toThrow(/date field stays/);
  });

  it('copies absent figures from the latest row of the same item', () => {
    const fields = trackerContract.parse({
      name: 'Log', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'name', label: 'Name', type: 'text', required: true },
        { name: 'amount', label: 'Amount', type: 'number', required: true },
        { name: 'unit', label: 'Unit', type: 'text', required: true },
        { name: 'protein_g', label: 'Protein', type: 'number', required: false },
        { name: 'energy_kcal', label: 'Energy', type: 'number', required: false },
        { name: 'at_time', label: 'Time', type: 'time', required: false }
      ]
    }).fields;
    const latest = { on_date: '2026-11-27', name: 'MuscleBlaze Bioenzyme whey', amount: 1, unit: 'serving', protein_g: 25, energy_kcal: 138, at_time: '13:30' };
    expect(missingFromLatest(fields, 'on_date', {
      on_date: '2026-11-28', name: 'MuscleBlaze Bioenzyme whey', amount: 1, unit: 'scoop'
    }, latest, 'name')).toEqual({
      on_date: '2026-11-28', name: 'MuscleBlaze Bioenzyme whey', amount: 1, unit: 'scoop', protein_g: 25, energy_kcal: 138
    });
  });

  it('scales the same name and does not copy a similar name', () => {
    const fields = trackerContract.parse({
      name: 'Log', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'name', label: 'Name', type: 'text', required: true },
        { name: 'amount', label: 'Amount', type: 'number', required: true },
        { name: 'unit', label: 'Unit', type: 'text', required: true },
        { name: 'energy_kcal', label: 'Energy', type: 'number', required: false },
        { name: 'fiber_g', label: 'Fiber', type: 'number', required: false }
      ]
    }).fields;
    expect(namesMatch('green raw grape', 'green grape')).toBe(true);
    expect(namesMatch('banana', 'plantain banana')).toBe(false);
    expect(namesNear('banana', 'plantain banana')).toBe(true);
    expect(namesNear('grape', 'green grape')).toBe(true);
    expect(namesNear('buttermilk', 'butter')).toBe(false);
    expect(namesMatch('grape', 'green grape')).toBe(false);
    const rows = [
      { name: 'green grape', amount: 8, unit: 'piece', energy_kcal: 27.6, fiber_g: 0.36 },
      { name: 'plantain banana', amount: 1, unit: 'count', energy_kcal: 220, fiber_g: 2 }
    ];
    expect(matchStoredName('green grape', rows, 'name').kind).toBe('same');
    expect(matchStoredName('banana', rows, 'name')).toEqual({ kind: 'near', names: ['plantain banana'] });
    const scaled = scaleFromStored(fields, 'on_date', 'name', { name: 'green grape', amount: 12, unit: 'pieces' }, rows[0]!);
    expect(scaled).toEqual({
      values: { name: 'green grape', amount: 12, unit: 'pieces', energy_kcal: 41.4, fiber_g: 0.54 },
      scaled: ['energy_kcal', 'fiber_g']
    });
    expect('unit' in scaleFromStored(fields, 'on_date', 'name', { name: 'green grape', amount: 40, unit: 'g' }, rows[0]!)).toBe(true);
    const weighed = scaleFromStored(fields, 'on_date', 'name', { name: 'green grape', amount: 40, unit: 'gm' }, { ...rows[0]!, unit: 'g', amount: 40 });
    expect('values' in weighed && weighed.values.energy_kcal).toBe(27.6);
  });

  it('reuses today\'s choice and treats a same-day unit fix as an amend', () => {
    const fields = trackerContract.parse({
      name: 'Log', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'name', label: 'Name', type: 'text', required: true },
        { name: 'amount', label: 'Amount', type: 'number', required: true },
        { name: 'unit', label: 'Unit', type: 'text', required: true },
        { name: 'group', label: 'Group', type: 'choice', required: false, choices: ['Morning', 'Noon'] }
      ]
    }).fields;
    expect(fillBlankChoices(fields, { name: 'greens', amount: 2, unit: 'leaves' }, { group: 'Morning' })).toMatchObject({ group: 'Morning' });
    expect(fillBlankChoices(fields, { name: 'greens' }, { name: 'other', group: 'Morning' }, 'name').group).toBeUndefined();
    expect(amendsTodayRow(
      { on_date: '2026-11-28', name: 'Lettuce', amount: 2, unit: 'leaves' },
      { on_date: '2026-11-28', name: 'Lettuce', amount: 2, unit: 'slice' },
      'name', 'on_date'
    )).toBe(true);
  });

  it('flags the same reading inside four hours and ignores an older or different one', () => {
    const fields = trackerContract.parse({
      name: 'Log', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'name', label: 'Name', type: 'text', required: true },
        { name: 'amount', label: 'Amount', type: 'number', required: true },
        { name: 'unit', label: 'Unit', type: 'text', required: true },
        { name: 'at_time', label: 'Time', type: 'time', required: false },
        { name: 'group', label: 'Group', type: 'choice', required: false, choices: ['Morning', 'Noon'] }
      ]
    }).fields;
    const now = Date.parse('2026-11-30T07:00:00.000Z');
    const incoming = { on_date: '2026-11-30', name: 'sample', amount: 2, unit: 'count', group: 'Noon' };
    const same = { on_date: '2026-11-30', name: 'Sample', amount: 2, unit: 'count', at_time: '11:00', group: 'Morning' };
    expect(recentSameReading(fields, 'on_date', incoming, [
      { occurredAt: new Date(now - 30 * 60 * 1000), values: same }
    ], now)?.at).toBe(new Date(now - 30 * 60 * 1000).toISOString());
    expect(recentSameReading(fields, 'on_date', incoming, [
      { occurredAt: new Date(now - recentReadingWindowMs - 60_000), values: same }
    ], now)).toBeUndefined();
    expect(recentSameReading(fields, 'on_date', incoming, [
      { occurredAt: new Date(now - 30 * 60 * 1000), values: { ...same, amount: 3 } }
    ], now)).toBeUndefined();
  });

  it('lists the stored options of a choice field for the model', () => {
    const mood = trackerContract.parse({
      name: 'Mood log', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'mood', label: 'Mood', type: 'choice', required: false, choices: ['good', 'ok', 'rough'] }
      ]
    }).fields[1]!;
    expect(fieldForModel(mood)).toBe('mood choice; one of: good, ok, rough');
    expect(fieldForModel({ name: 'amount', label: 'Amount', type: 'number', required: false })).toBe('amount number');
  });

  it('stores a choice by the listed spelling when the case differs', () => {
    const contract = trackerContract.parse({
      name: 'Meals', timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'name', label: 'Name', type: 'text', required: true },
        { name: 'amount', label: 'Amount', type: 'number', required: true },
        { name: 'unit', label: 'Unit', type: 'text', required: true },
        { name: 'meal', label: 'Meal', type: 'choice', required: false, choices: ['Breakfast', 'Lunch'] }
      ]
    });
    expect(parseEntryValues(contract, {
      on_date: '2026-11-28', name: 'whole egg', amount: '3', unit: 'count', meal: 'breakfast'
    })).toEqual({
      on_date: '2026-11-28', name: 'whole egg', amount: 3, unit: 'count', meal: 'Breakfast'
    });
  });

  it('adds a bounded field', () => {
    const { contract } = proposeTracker('track reading');
    const next = addField(contract, { name: 'mood', label: 'Mood', type: 'choice', choices: ['good', 'ok', 'rough'], required: false });
    expect(next.fields.at(-1)?.name).toBe('mood');
  });

  it('accepts 32 choice options and rejects 101', () => {
    const date = { name: 'on_date', label: 'Date', type: 'date' as const, required: true };
    const mood = (count: number) => ({
      name: 'mood',
      label: 'Mood',
      type: 'choice' as const,
      required: false,
      choices: Array.from({ length: count }, (_, index) => `option-${index}`)
    });
    const contract = { name: 'Mood log', timeField: 'on_date', fields: [date, mood(32)] };
    expect(trackerContract.parse(contract).fields[1]?.choices).toHaveLength(32);
    expect(() => trackerContract.parse({ ...contract, fields: [date, mood(101)] })).toThrow();
  });

  it('extracts a spoken number onto the generic value field', () => {
    const { contract } = proposeTracker('track my reading');
    const values = extractEntry(contract, 'read 40 pages', '2026-11-25');
    expect(values).toMatchObject({ on_date: '2026-11-25', value: 40 });
  });

  it('treats full and whole as the same name and scales piece from count', () => {
    expect(namesMatch('egg full', 'whole egg')).toBe(true);
    expect(namesMatch('egg full', 'egg white')).toBe(false);
    const fields = [
      { name: 'on_date', label: 'Date', type: 'date' as const, required: true },
      { name: 'name', label: 'Name', type: 'text' as const, required: true },
      { name: 'amount', label: 'Amount', type: 'number' as const, required: true },
      { name: 'unit', label: 'Unit', type: 'text' as const, required: false },
      { name: 'energy_kcal', label: 'Energy', type: 'number' as const, required: false }
    ];
    const scaled = scaleFromStored(fields, 'on_date', 'name', { name: 'cashew', amount: 4, unit: 'count' }, { name: 'cashew', amount: 3, unit: 'piece', energy_kcal: 24 });
    expect(scaled).toMatchObject({ values: { amount: 4, unit: 'count', energy_kcal: 32 } });
  });

  it('fills a blank choice from the clock and leaves a set choice', () => {
    const fields = [
      { name: 'at_time', label: 'Time', type: 'time' as const, required: false },
      { name: 'slot', label: 'Slot', type: 'choice' as const, required: false, choices: ['Morning', 'Evening'], bands: [{ choice: 'Morning', from: '05:00', to: '11:59' }, { choice: 'Evening', from: '18:00', to: '23:59' }] }
    ];
    expect(applyChoiceBands(fields, { at_time: '19:52' }).slot).toBe('Evening');
    expect(applyChoiceBands(fields, { at_time: '19:52', slot: 'Morning' }).slot).toBe('Morning');
  });

  it('detects create intent without treating a show request as a new table', () => {
    expect(createIntent('I want to track my reading')).toBe(true);
    expect(createIntent('show my week')).toBe(false);
  });
});
