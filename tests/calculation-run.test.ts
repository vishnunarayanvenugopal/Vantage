import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  aggregateValues, calculationSeries, daysEnding, evaluate, parseExpression, resolveInputs, runCalculation,
  type Calculation, type CalculationSources
} from '../apps/health-web/src/calculation-run.js';

const constants = (names: string[]): Calculation['inputs'] => Object.fromEntries(names.map(name => [name, { profile: name }]));
const calc = (expression: string, names: string[] = []): Calculation => ({ name: 'test', unit: '', expression, inputs: constants(names) });
const valueOf = (expression: string, values: Record<string, number> = {}): unknown => {
  const result = evaluate(calc(expression, Object.keys(values)), values);
  return result.ok ? result.value : result;
};

describe('expression parser', () => {
  it('follows precedence, brackets and unary minus', () => {
    expect(valueOf('2 + 3 * 4')).toBe(14);
    expect(valueOf('(2 + 3) * 4')).toBe(20);
    expect(valueOf('20 - 6 - 4')).toBe(10);
    expect(valueOf('24 / 4 / 2')).toBe(3);
    expect(valueOf('-3 + 5')).toBe(2);
    expect(valueOf('2 * -3')).toBe(-6);
    expect(valueOf('-(2 + 3) * 2')).toBe(-10);
    expect(valueOf('--4')).toBe(4);
    expect(valueOf('.5 + 1.25')).toBe(1.75);
  });

  it('supports min, max and round only', () => {
    expect(valueOf('min(4, 2, 9)')).toBe(2);
    expect(valueOf('max(4, 2 * 5, 9)')).toBe(10);
    expect(valueOf('round(2.5)')).toBe(3);
    expect(valueOf('round(-2.5)')).toBe(-2);
    expect(valueOf('round(3.14159, 2)')).toBe(3.14);
    expect(valueOf('round(a / b, 1)', { a: 10, b: 3 })).toBe(3.3);
    expect(valueOf('round(1, 2, 3)')).toMatchObject({ ok: false, error: expect.stringContaining('round') });
    expect(valueOf('round(1, 0.5)')).toMatchObject({ ok: false, error: expect.stringContaining('decimal places') });
  });

  it('lists the input names an expression uses', () => {
    const parsed = parseExpression('max(a, b) * a - limit / 2');
    expect(parsed).toMatchObject({ ok: true, inputs: ['a', 'b', 'limit'] });
  });

  it('rejects names that are not declared inputs, such as constructor and process', () => {
    for (const name of ['constructor', 'process', '__proto__', 'prototype', 'globalThis', 'toString']) {
      expect(parseExpression(`${name} + 1`, ['a'])).toMatchObject({ ok: false });
      expect(evaluate(calc(`${name} + 1`, ['a']), { a: 1 })).toMatchObject({ ok: false, error: expect.stringContaining(name) });
    }
    expect(parseExpression('constructor + 1')).toMatchObject({ ok: false });
    expect(parseExpression('__proto__')).toMatchObject({ ok: false });
    expect(evaluate({ name: 't', unit: '', expression: 'constructor', inputs: {} }, {})).toMatchObject({ ok: false, error: expect.any(String) });
  });

  it('rejects unknown functions and anything that is not arithmetic', () => {
    expect(parseExpression('sqrt(4)')).toMatchObject({ ok: false, error: expect.stringContaining('sqrt') });
    expect(parseExpression('eval(1)')).toMatchObject({ ok: false });
    expect(parseExpression('constructor(1)')).toMatchObject({ ok: false });
    for (const text of ['a.b', 'a[0]', '"x"', 'a; b', 'a = 1', '1 ? 2 : 3', 'a ** 2', '2 +', '(1 + 2', '1 2', '', '   ', '1e5', 'a => a', '`x`', 'a % 2', '()']) {
      expect(parseExpression(text), text).toMatchObject({ ok: false });
    }
    expect(parseExpression('1+'.repeat(300) + '1')).toMatchObject({ ok: false });
    expect(parseExpression('('.repeat(60) + '1' + ')'.repeat(60))).toMatchObject({ ok: false, error: expect.stringContaining('nested') });
  });

  it('reports division by zero and results that are not finite', () => {
    expect(valueOf('1 / (2 - 2)')).toMatchObject({ ok: false, error: expect.stringContaining('zero') });
    expect(valueOf('a * a', { a: 1e200 })).toMatchObject({ ok: false, error: expect.any(String) });
  });

  it('returns a missing input by name and never fills it in', () => {
    expect(evaluate(calc('a + b', ['a', 'b']), { a: 1 })).toEqual({ ok: false, missing: ['b'] });
    expect(evaluate(calc('a + b', ['a', 'b']), { a: 1, b: Number.NaN })).toEqual({ ok: false, missing: ['b'] });
    const withConstant: Calculation = { name: 't', unit: '', expression: 'a * k', inputs: { a: { profile: 'a' }, k: { constant: 3 } } };
    expect(evaluate(withConstant, { a: 2 })).toEqual({ ok: true, value: 6, used: { a: 2, k: 3 } });
  });
});

describe('series aggregates', () => {
  const points = [
    { day: '2026-11-03', value: 4 }, { day: '2026-11-01', value: 10 }, { day: '2026-11-08', value: 3 }, { day: '2026-11-07', value: 5 }
  ];
  it('reduces dated values in day order', () => {
    expect(aggregateValues(points, 'sum')).toBe(22);
    expect(aggregateValues(points, 'average')).toBe(5.5);
    expect(aggregateValues(points, 'latest')).toBe(3);
    expect(aggregateValues(points, 'first')).toBe(10);
    expect(aggregateValues(points, 'count')).toBe(4);
    expect(aggregateValues(points, 'days')).toBe(4);
    expect(aggregateValues(points, 'changePerWeek')).toBe(-7);
    expect(aggregateValues(points, 'dayRun')).toBe(2);
    expect(aggregateValues(points, 'average', 2)).toBe(4);
  });
  it('gives nothing when there is not enough to work with', () => {
    expect(aggregateValues([], 'average')).toBeUndefined();
    expect(aggregateValues([], 'latest')).toBeUndefined();
    expect(aggregateValues(points.slice(0, 1), 'changePerWeek')).toBeUndefined();
    expect(aggregateValues([{ day: '2026-11-26', value: 10 }, { day: '2026-11-27', value: 12 }], 'changePerWeek')).toBeUndefined();
    expect(aggregateValues(points, 'average', 5)).toBeUndefined();
  });
});

/** Resting energy as it would be stored on a table: the expression's input names are mapped to a field called `weight` and to profile values. */
const restingEnergy: Calculation = {
  name: 'Resting energy',
  unit: 'kcal/day',
  expression: 'round(10 * weightKg + 6.25 * heightCm - 5 * ageYears + genderOffset)',
  inputs: {
    weightKg: { table: 'Weight', field: 'weight', aggregate: 'latest', period: 'all' },
    heightCm: { profile: 'heightCm' },
    ageYears: { profile: 'age' },
    genderOffset: { profile: 'gender', options: { male: 5, female: -161 } }
  }
};

const weightRows = [
  { day: '2026-11-20', values: { on_date: '2026-11-20', weight: 81.2 } },
  { day: '2026-11-25', values: { on_date: '2026-11-25', weight: '80' } },
  { day: '2026-11-22', values: { on_date: '2026-11-22', weight: 80.6, note: 'after travel' } }
];

const readingRows = [
  { day: '2026-11-16', values: { on_date: '2026-11-16', pages: 30, shelf: 'history' } },
  { day: '2026-11-23', values: { on_date: '2026-11-23', pages: 20, shelf: 'history' } },
  { day: '2026-11-24', values: { on_date: '2026-11-24', pages: 35, shelf: 'history' } },
  { day: '2026-11-26', values: { on_date: '2026-11-26', pages: 15, shelf: 'history' } },
  { day: '2026-11-27', values: { on_date: '2026-11-27', pages: null, shelf: 'history' } }
];

function sources(profile: CalculationSources['profile']): CalculationSources {
  return {
    rows: table => table === 'Weight' ? weightRows : table === 'Reading' ? readingRows : [],
    profile,
    today: '2026-11-27'
  };
}

describe('calculations run from stored data', () => {
  it('works out resting energy from a field called weight and from profile values', () => {
    const result = runCalculation(restingEnergy, sources({ heightCm: 180, age: 30, gender: 'male' }));
    expect(result).toEqual({
      ok: true,
      name: 'Resting energy',
      value: 1780,
      unit: 'kcal/day',
      used: { weightKg: 80, heightCm: 180, ageYears: 30, genderOffset: 5 },
      worked: 'round(10 * 80 + 6.25 * 180 - 5 * 30 + 5) = 1780 kcal/day'
    });
    const other = runCalculation(restingEnergy, sources({ heightCm: 165, age: 40, gender: 'female' }));
    expect(other).toMatchObject({ ok: true, value: 1470, worked: 'round(10 * 80 + 6.25 * 165 - 5 * 40 + (-161)) = 1470 kcal/day' });
  });

  it('names the missing input when a profile value is absent', () => {
    expect(runCalculation(restingEnergy, sources({ heightCm: 180, gender: 'male' })))
      .toEqual({ ok: false, name: 'Resting energy', unit: 'kcal/day', missing: ['ageYears'] });
    expect(runCalculation(restingEnergy, sources({ heightCm: null, age: 30, gender: 'non-binary' })))
      .toMatchObject({ ok: false, missing: ['heightCm', 'genderOffset'] });
    const noRows: CalculationSources = { rows: () => [], profile: { heightCm: 180, age: 30, gender: 'male' }, today: '2026-11-27' };
    expect(runCalculation(restingEnergy, noRows)).toMatchObject({ ok: false, missing: ['weightKg'] });
  });

  it('leaves an average missing until the window has enough values, and can end that window before today', () => {
    const rolling: Calculation = {
      name: 'Rolling average', unit: '', expression: 'value',
      inputs: { value: { table: 'Reading', field: 'pages', aggregate: 'average', period: 7, min: 4 } }
    };
    expect(runCalculation(rolling, sources({}))).toMatchObject({ ok: false, missing: ['value'] });
    const enough: Calculation = {
      ...rolling,
      inputs: { value: { table: 'Reading', field: 'pages', aggregate: 'average', period: 7, min: 3 } }
    };
    expect(runCalculation(enough, sources({}))).toMatchObject({ ok: true, value: (20 + 35 + 15) / 3 });
    const earlier: Calculation = {
      name: 'Earlier sum', unit: '', expression: 'value',
      inputs: { value: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 7, ago: 7 } }
    };
    expect(runCalculation(earlier, sources({}))).toMatchObject({ ok: true, value: 30 });
  });

  it('maps logged active kcal to an activity factor on the piecewise ramp', () => {
    const factor: Calculation = {
      name: 'Activity factor',
      unit: 'factor',
      expression: 'round(max(1.35, min(1.725, 1.35 + max(0, min(activeKcal, 700) - 300) / 400 * 0.2 + max(0, min(activeKcal, 10000) - 700) / 300 * 0.175)), 3)',
      inputs: { activeKcal: { table: 'Daily burn', field: 'total_burn', aggregate: 'latest', period: 'day' } }
    };
  const burnRows = (kcal: number) => [{ day: '2026-11-27', values: { on_date: '2026-11-27', total_burn: kcal } }];
    const run = (kcal: number) => runCalculation(factor, { rows: () => burnRows(kcal), profile: {}, today: '2026-11-27' });
    expect(run(300)).toMatchObject({ ok: true, value: 1.35 });
    expect(run(700)).toMatchObject({ ok: true, value: 1.55 });
    expect(run(1000)).toMatchObject({ ok: true, value: 1.725 });
    expect(run(1350)).toMatchObject({ ok: true, value: 1.725 });
  });

  it('works out a pace for a reading table with fields on_date and pages', () => {
    const pace: Calculation = {
      name: 'Days to finish the book',
      unit: 'days',
      expression: 'round((bookPages - readSoFar) / (readThisWeek / daysThisWeek), 1)',
      inputs: {
        bookPages: { profile: 'book pages' },
        readSoFar: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 'all' },
        readThisWeek: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 'week' },
        daysThisWeek: { constant: 7 }
      }
    };
    const result = runCalculation(pace, sources({ 'book pages': 400 }));
    expect(result).toEqual({
      ok: true,
      name: 'Days to finish the book',
      value: 30,
      unit: 'days',
      used: { bookPages: 400, readSoFar: 100, readThisWeek: 70, daysThisWeek: 7 },
      worked: 'round((400 - 100) / (70 / 7), 1) = 30 days'
    });
    expect(runCalculation(pace, sources({}))).toMatchObject({ ok: false, missing: ['bookPages'] });
  });

  it('reads each period up to today, with weeks starting on Monday', () => {
    const mapping = (aggregate: 'sum' | 'average' | 'latest' | 'count', period: 'day' | 'week' | 'month' | 'all') =>
      ({ x: { table: 'Reading', field: 'pages', aggregate, period } });
    const from = sources({});
    expect(resolveInputs(mapping('sum', 'day'), from)).toEqual({ values: { x: 0 }, missing: [] });
    expect(resolveInputs(mapping('latest', 'day'), from)).toEqual({ values: {}, missing: ['x'] });
    expect(resolveInputs(mapping('sum', 'week'), from).values.x).toBe(70);
    expect(resolveInputs(mapping('sum', 'month'), from).values.x).toBe(100);
    expect(resolveInputs(mapping('average', 'all'), from).values.x).toBe(25);
    expect(resolveInputs(mapping('count', 'week'), from).values.x).toBe(3);
    expect(resolveInputs({ x: { table: 'Reading', field: 'chapters', aggregate: 'sum', period: 'all' } }, from)).toEqual({ values: {}, missing: ['x'] });
    expect(resolveInputs({ x: { table: 'Nowhere', field: 'pages', aggregate: 'count', period: 'all' } }, from)).toEqual({ values: {}, missing: ['x'] });
  });

  it('charts one expression across days, reading two tables', () => {
    const gap: Calculation = {
      name: 'Gap', unit: 'pages', expression: 'read - held',
      inputs: {
        read: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 'day' },
        held: { table: 'Weight', field: 'weight', aggregate: 'latest', period: 'all' }
      }
    };
    const points = calculationSeries(gap, sources({}), daysEnding('2026-11-27', 8));
    expect(points.find(point => point.day === '2026-11-24')).toEqual({ day: '2026-11-24', value: 35 - 80.6 });
    expect(points.find(point => point.day === '2026-11-26')).toEqual({ day: '2026-11-26', value: 15 - 80 });
    expect(points.every(point => point.day >= '2026-11-20' && point.day <= '2026-11-27')).toBe(true);
  });

  it('reports an expression error instead of a value', () => {
    const broken: Calculation = { name: 'Broken', unit: '', expression: 'process.exit(1)', inputs: {} };
    expect(runCalculation(broken, sources({}))).toMatchObject({ ok: false, error: expect.any(String) });
  });
});

describe('the evaluator file', () => {
  it('names no subject', () => {
    const original = readFileSync(new URL('../apps/health-web/src/calculation-run.ts', import.meta.url), 'utf8');
    const text = original.toLowerCase();
    for (const word of ['weight', 'kcal', 'calorie', 'protein', 'meal', 'food', 'spend', 'budget', 'height', 'gender', 'energy', 'money', 'page']) {
      expect(text.includes(word), word).toBe(false);
    }
    expect(/\beval\b|new Function|Function\(/.test(original)).toBe(false);
  });
});
