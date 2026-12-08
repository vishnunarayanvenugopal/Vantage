import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseExpression, runCalculation } from '../apps/health-web/src/calculation-run.js';
import { calculationStarters, formulaLibrary, runFormula, starterAsCalculation, type FormulaResult } from '../apps/health-web/src/table-formulas.js';

describe('formula library', () => {
  it('lists every formula as an estimate with declared inputs', () => {
    expect(formulaLibrary.map(item => item.id)).toEqual([
      'bmi', 'bmr-mifflin', 'daily-energy-need', 'energy-target', 'protein-target', 'water-target',
      'energy-from-macros', 'trend-average', 'weekly-rate', 'eta-to-goal', 'projected-month-end',
      'remaining-budget', 'share-of-total', 'completion-rate', 'streak', 'pace-to-finish',
      'energy-deficit', 'energy-balance'
    ]);
    expect(formulaLibrary.every(item => item.explain.includes('estimate'))).toBe(true);
  });

  it('computes Mifflin-St Jeor for a 30 year old male at 80 kg and 180 cm', () => {
    const result = runFormula('bmr-mifflin', { weightKg: 80, heightCm: 180, ageYears: 30, gender: 'male' });
    expect(result.value).toBe(1780);
    expect(result.unit).toBe('kcal/day');
    expect(result.missing).toEqual([]);
    expect(result.formula).toContain('estimate');
  });

  it('leaves the value empty when an input is missing', () => {
    const result = runFormula('bmr-mifflin', { weightKg: 80, heightCm: 180, gender: 'male' });
    expect(result.value).toBeNull();
    expect(result.missing).toEqual(['ageYears']);
  });

  it('asks for male or female when the stored gender is something else', () => {
    const result = runFormula('bmr-mifflin', { weightKg: 80, heightCm: 180, ageYears: 30, gender: 'non-binary' });
    expect(result.value).toBeNull();
    expect(result.missing).toEqual(['gender (male or female for this formula)']);
    const storedNull = runFormula('bmr-mifflin', { weightKg: 80, heightCm: 180, ageYears: 30, gender: null });
    expect(storedNull.missing).toEqual(['gender (male or female for this formula)']);
  });

  it('warns on a weight outside 20..400 kg and does not invent a number', () => {
    const result = runFormula('bmi', { weightKg: 10, heightCm: 180 });
    expect(result.value).toBeNull();
    expect(result.warning).toContain('weightKg');
    expect(result.missing).toEqual([]);
  });

  it('keeps an energy target at 1200 kcal and says so', () => {
    const result = runFormula('energy-target', { needKcal: 1500, goalRateKgPerWeek: -1.5 });
    expect(result.value).toBe(1200);
    expect(result.warning).toContain('1200');
    expect(result.formula).toContain('estimate');
  });

  it('refuses a weekly goal rate outside -1.5..1.5', () => {
    const result = runFormula('energy-target', { needKcal: 2000, goalRateKgPerWeek: -2 });
    expect(result.value).toBeNull();
    expect(result.warning).toContain('goalRateKgPerWeek');
  });

  it('says eta-to-goal is not moving toward it', () => {
    const result = runFormula('eta-to-goal', { latest: 80, goal: 70, weeklyRate: 0.4, asOf: '2026-11-01' });
    expect(result.value).toBe('not moving toward it');
    expect(result.missing).toEqual([]);
  });

  it('projects a month-end total from the days already passed', () => {
    const result = runFormula('projected-month-end', { totalSoFar: 300, dayOfMonth: 10, daysInMonth: 30 });
    expect(result.value).toBe(900);
  });

  it('names the top contributor for two unrelated groupings', () => {
    const spending = runFormula('share-of-total', {
      groups: [{ name: 'rent', total: 1000 }, { name: 'food', total: 400 }, { name: 'transit', total: 100 }]
    });
    const study = runFormula('share-of-total', {
      groups: [{ name: 'math', total: 2 }, { name: 'history', total: 6 }]
    });
    expect(spending.value).toMatchObject({ top: 'rent' });
    expect(study.value).toMatchObject({ top: 'history', shares: [{ name: 'history', share: 75 }, { name: 'math', share: 25 }] });
  });

  it('stops a streak at a gap, on two unrelated day lists', () => {
    const weighIns = runFormula('streak', { series: ['2026-11-01', '2026-11-02', '2026-11-04', '2026-11-05'] });
    const reading = runFormula('streak', { series: [{ at: '2026-11-10', value: 20 }, { at: '2026-11-12', value: 15 }] });
    expect(weighIns.value).toBe(2);
    expect(reading.value).toBe(1);
  });
});

/**
 * `fixtures/table-formulas-before.json` holds what the library returned when each formula was a function in code.
 * The same inputs now go through the stored entries and the evaluator, and must give the same answer.
 */
describe('stored entries against the earlier results', () => {
  const before = JSON.parse(readFileSync(new URL('./fixtures/table-formulas-before.json', import.meta.url), 'utf8')) as {
    library: unknown;
    cases: Array<{ id: string; inputs: Record<string, unknown>; expected: FormulaResult }>;
  };
  /** The wording of how it was worked out changed for these, and only the wording. */
  const rewordedOnSuccess = new Set(['bmr-mifflin']);

  it('lists the same formulas with the same inputs', () => {
    const earlier = before.library as Array<{ id: string }>;
    expect(formulaLibrary.slice(0, earlier.length)).toEqual(earlier);
    expect(formulaLibrary.map(item => item.id).slice(earlier.length)).toEqual(['energy-deficit', 'energy-balance']);
  });

  it.each(before.cases.map(item => [item.id, JSON.stringify(item.inputs), item] as const))('%s %s', (_id, _inputs, item) => {
    const now = runFormula(item.id, item.inputs);
    const { formula: formulaNow, ...restNow } = now;
    const { formula: formulaBefore, ...restBefore } = item.expected;
    expect(restNow).toEqual(restBefore);
    if (!(rewordedOnSuccess.has(item.id) && item.expected.value !== null)) expect(formulaNow).toBe(formulaBefore);
  });

  it('keeps every stored entry readable by the evaluator, with every name it uses declared', () => {
    for (const entry of calculationStarters) {
      const declared = entry.inputs.flatMap(input => [input.name, ...(input.each ? [input.each] : []), ...(input.sum ? [input.sum] : [])]);
      for (const text of [entry.expression, ...(entry.checks ?? []).map(check => check.of)]) {
        expect(parseExpression(text, declared), `${entry.id}: ${text}`).toMatchObject({ ok: true });
      }
    }
  });

  it('turns a starting entry into a calculation that runs from a table and the profile', () => {
    const starter = calculationStarters.find(entry => entry.id === 'bmr-mifflin');
    if (!starter) throw new Error('missing starter');
    const made = starterAsCalculation(starter, { weightKg: { table: 'Weight', field: 'weight', aggregate: 'latest', period: 'all' } });
    expect(made.unmapped).toEqual([]);
    expect(starterAsCalculation(starter).unmapped).toEqual(['weightKg']);
    const sources = {
      rows: () => [{ day: '2026-11-20', values: { weight: 81 } }, { day: '2026-11-25', values: { weight: 80 } }],
      profile: { heightCm: 180, age: 30, gender: 'male' },
      today: '2026-11-27'
    };
    expect(runCalculation(made.calculation, sources)).toMatchObject({ ok: true, value: 1780, unit: 'kcal/day' });
    expect(runCalculation(made.calculation, { ...sources, profile: { heightCm: 180, gender: 'male' } })).toMatchObject({ ok: false, missing: ['ageYears'] });
  });
});

describe('the formula file', () => {
  it('holds no subject word and no formula constant', () => {
    const text = readFileSync(new URL('../apps/health-web/src/table-formulas.ts', import.meta.url), 'utf8').toLowerCase();
    for (const word of ['kcal', 'protein', 'meal', 'weight', 'spend', 'budget', 'height', 'gender', '7700', '1200', '6.25', '1.375']) {
      expect(text.includes(word), word).toBe(false);
    }
  });
});
