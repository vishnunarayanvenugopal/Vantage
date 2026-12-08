import { describe, expect, it } from 'vitest';
import {
  calculationSeries,
  daysEnding,
  runCalculation,
  runCalculationAcrossDays,
  type Calculation,
  type CalculationSources,
  type SourceRow
} from '../apps/health-web/src/calculation-run.js';
import { pageFromSettings } from '../apps/health-web/src/page-from-settings.js';
import { runTableQuery, type TableRow } from '../apps/health-web/src/table-query.js';
import { tableSettings } from '../apps/health-web/src/table-settings.js';
import type { TrackerContract } from '../apps/health-web/src/trackers.js';
import { replyClaimsNewSave, replyClaimsStoredRow, traceFacts } from '../apps/health-web/src/turn-claim.js';

describe('dashboard math & multi-day consistency guardrails', () => {
  const intakeContract: TrackerContract = {
    name: 'Food intake',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'at_time', label: 'Time', type: 'time', required: false },
      { name: 'name', label: 'Name', type: 'text', required: true },
      { name: 'energy_kcal', label: 'Energy', type: 'number', unit: 'kcal', required: false },
      { name: 'protein_g', label: 'Protein', type: 'number', unit: 'g', required: false },
      { name: 'carbs_g', label: 'Carbs', type: 'number', unit: 'g', required: false },
      { name: 'fat_g', label: 'Fat', type: 'number', unit: 'g', required: false }
    ]
  };

  const burnContract: TrackerContract = {
    name: 'Daily burn',
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'total_burn', label: 'Active calories', type: 'number', unit: 'kcal', required: false }
    ]
  };

  it('maintains exact TDEE - Eaten === Deficit identity across 7 days even when tables have different logged day counts', () => {
    // 7 days of food (including partial day 2026-11-29 with 479 kcal where Daily burn is missing)
    const foodRows: SourceRow[] = [
      { day: '2026-11-26', values: { on_date: '2026-11-26', energy_kcal: 2400, protein_g: 170, carbs_g: 260, fat_g: 75 } },
      { day: '2026-11-27', values: { on_date: '2026-11-27', energy_kcal: 2500, protein_g: 175, carbs_g: 270, fat_g: 80 } },
      { day: '2026-11-28', values: { on_date: '2026-11-28', energy_kcal: 2200, protein_g: 165, carbs_g: 240, fat_g: 65 } },
      { day: '2026-11-29', values: { on_date: '2026-11-29', energy_kcal: 479, protein_g: 45, carbs_g: 40, fat_g: 15 } },
      { day: '2026-11-30', values: { on_date: '2026-11-30', energy_kcal: 2350, protein_g: 168, carbs_g: 250, fat_g: 72 } },
      { day: '2026-12-01', values: { on_date: '2026-12-01', energy_kcal: 2720, protein_g: 180, carbs_g: 300, fat_g: 88 } },
      { day: '2026-12-02', values: { on_date: '2026-12-02', energy_kcal: 1766.42, protein_g: 165.95, carbs_g: 173.3, fat_g: 41.7 } }
    ];

    // Only 6 days of Daily burn (2026-11-29 has no Daily burn row!)
    const burnRows: TableRow[] = [
      { id: 'b1', at: '2026-11-26T12:00:00Z', values: { on_date: '2026-11-26', total_burn: 1100 } },
      { id: 'b2', at: '2026-11-27T12:00:00Z', values: { on_date: '2026-11-27', total_burn: 1200 } },
      { id: 'b3', at: '2026-11-28T12:00:00Z', values: { on_date: '2026-11-28', total_burn: 1050 } },
      { id: 'b5', at: '2026-11-30T12:00:00Z', values: { on_date: '2026-11-30', total_burn: 1300 } },
      { id: 'b6', at: '2026-12-01T12:00:00Z', values: { on_date: '2026-12-01', total_burn: 1116 } },
      { id: 'b7', at: '2026-12-02T12:00:00Z', values: { on_date: '2026-12-02', total_burn: 1550 } }
    ];

    const weightRows: SourceRow[] = [
      { day: '2026-12-02', values: { on_date: '2026-12-02', weight: 84.5 } }
    ];

    const bmrExpr = 'round(10 * weightKg + 6.25 * heightCm - 5 * ageYears + gender)';
    const tdeeExpr = `round((${bmrExpr}) + activeKcal)`;

    const settings = tableSettings.parse({
      calculations: [
        {
          name: 'Resting energy',
          unit: 'kcal/day',
          expression: bmrExpr,
          approvedAt: '2026-12-02',
          inputs: {
            weightKg: { table: 'Weight', field: 'weight', aggregate: 'latest', period: 'all' },
            heightCm: { profile: 'heightCm' },
            ageYears: { profile: 'age' },
            gender: { profile: 'gender', options: { male: 5, female: -161 } }
          }
        },
        {
          name: 'Active energy',
          unit: 'kcal',
          expression: 'activeKcal',
          approvedAt: '2026-12-02',
          inputs: { activeKcal: { table: 'Daily burn', field: 'total_burn', aggregate: 'latest', period: 'day' } }
        },
        {
          name: 'Daily energy need',
          unit: 'kcal/day',
          expression: tdeeExpr,
          approvedAt: '2026-12-02',
          inputs: {
            weightKg: { table: 'Weight', field: 'weight', aggregate: 'latest', period: 'all' },
            heightCm: { profile: 'heightCm' },
            ageYears: { profile: 'age' },
            gender: { profile: 'gender', options: { male: 5, female: -161 } },
            activeKcal: { table: 'Daily burn', field: 'total_burn', aggregate: 'latest', period: 'day' }
          }
        },
        {
          name: 'Eaten',
          unit: 'kcal',
          expression: 'eaten',
          approvedAt: '2026-12-02',
          inputs: { eaten: { table: 'Food intake', field: 'energy_kcal', aggregate: 'sum', period: 'day' } }
        },
        {
          name: 'Actual calorie deficit',
          unit: 'kcal',
          expression: `round((${tdeeExpr}) - eaten, 2)`,
          approvedAt: '2026-12-02',
          inputs: {
            weightKg: { table: 'Weight', field: 'weight', aggregate: 'latest', period: 'all' },
            heightCm: { profile: 'heightCm' },
            ageYears: { profile: 'age' },
            gender: { profile: 'gender', options: { male: 5, female: -161 } },
            activeKcal: { table: 'Daily burn', field: 'total_burn', aggregate: 'latest', period: 'day' },
            eaten: { table: 'Food intake', field: 'energy_kcal', aggregate: 'sum', period: 'day' }
          }
        },
        {
          name: 'Protein eaten',
          unit: 'g',
          expression: 'protein',
          approvedAt: '2026-12-02',
          inputs: { protein: { table: 'Food intake', field: 'protein_g', aggregate: 'sum', period: 'day' } }
        },
        {
          name: 'Protein remaining',
          unit: 'g',
          expression: '170 - protein',
          approvedAt: '2026-12-02',
          inputs: { protein: { table: 'Food intake', field: 'protein_g', aggregate: 'sum', period: 'day' } }
        }
      ],
      blocks: []
    });

    const built = pageFromSettings({
      contract: burnContract,
      rows: burnRows,
      settings,
      profile: { age: 29, heightCm: 175, gender: 'male' },
      otherRows: {
        'food intake': foodRows,
        weight: weightRows
      },
      day: '2026-12-02',
      calculationView: { mode: 'rolling', days: 7 }
    });

    const num = (name: string) => built.numbers.find(item => item.calculation === name)?.value ?? null;
    const tdee = num('Daily energy need')!;
    const eaten = num('Eaten')!;
    const deficit = num('Actual calorie deficit')!;
    const protein = num('Protein eaten')!;
    const proteinRem = num('Protein remaining')!;

    expect(tdee).not.toBeNull();
    expect(eaten).not.toBeNull();
    expect(deficit).not.toBeNull();
    // Exact algebraic consistency: TDEE - Eaten === Deficit (never off by 263 kcal!)
    expect(Math.round((tdee - eaten) * 100) / 100).toBeCloseTo(deficit, 2);
    expect(Math.round((170 - protein) * 100) / 100).toBeCloseTo(proteinRem, 2);
  });

  it('never treats unlogged days as 0 in multi-day averages or trend series (No data !== 0)', () => {
    const calc: Calculation = {
      name: 'Protein eaten',
      unit: 'g',
      expression: 'protein',
      inputs: { protein: { table: 'Food intake', field: 'protein_g', aggregate: 'sum', period: 'day' } }
    };
    const sources: CalculationSources = {
      rows: () => [
        { day: '2026-11-28', values: { on_date: '2026-11-28', protein_g: 160 } },
        { day: '2026-11-30', values: { on_date: '2026-11-30', protein_g: 180 } },
        { day: '2026-12-02', values: { on_date: '2026-12-02', protein_g: 170 } }
      ],
      profile: {},
      today: '2026-12-02'
    };
    const days = daysEnding('2026-12-02', 7);
    const multi = runCalculationAcrossDays(calc, sources, days);
    // 3 logged days average to (160 + 180 + 170) / 3 = 170, NOT 510 / 7 = 72.86
    expect(multi).toMatchObject({ ok: true, value: 170, observedDays: 3 });

    const series = calculationSeries(calc, sources, days);
    expect(series).toEqual([
      { day: '2026-11-28', value: 160 },
      { day: '2026-11-30', value: 180 },
      { day: '2026-12-02', value: 170 }
    ]);
  });

  it('preserves explicit 0 entries on logged days while still ignoring unlogged days', () => {
    const calc: Calculation = {
      name: 'Fast day energy',
      unit: 'kcal',
      expression: 'kcal',
      inputs: { kcal: { table: 'Food intake', field: 'energy_kcal', aggregate: 'sum', period: 'day' } }
    };
    const sources: CalculationSources = {
      rows: () => [
        { day: '2026-12-01', values: { on_date: '2026-12-01', energy_kcal: 0 } },
        { day: '2026-12-02', values: { on_date: '2026-12-02', energy_kcal: 2000 } }
      ],
      profile: {},
      today: '2026-12-02'
    };
    const multi = runCalculationAcrossDays(calc, sources, daysEnding('2026-12-02', 7));
    expect(multi).toMatchObject({ ok: true, value: 1000, observedDays: 2 });
  });

  it('does not double-average rolling 7-day weight inputs in multi-day views (85.014 exact, not 85.17)', () => {
    const sevenDayWeight: Calculation = {
      name: 'Seven-day average weight',
      unit: 'kg',
      expression: 'round(weight, 3)',
      inputs: { weight: { table: 'Weight', field: 'weight', aggregate: 'average', period: 7, min: 4 } }
    };
    const readings: SourceRow[] = [
      { day: '2026-11-24', values: { on_date: '2026-11-24', weight: 86.2 } },
      { day: '2026-11-25', values: { on_date: '2026-11-25', weight: 85.9 } },
      { day: '2026-11-26', values: { on_date: '2026-11-26', weight: 85.15 } },
      { day: '2026-11-27', values: { on_date: '2026-11-27', weight: 86.05 } },
      { day: '2026-11-28', values: { on_date: '2026-11-28', weight: 85.2 } },
      { day: '2026-11-29', values: { on_date: '2026-11-29', weight: 84.9 } },
      { day: '2026-11-30', values: { on_date: '2026-11-30', weight: 84.9 } },
      { day: '2026-12-01', values: { on_date: '2026-12-01', weight: 84.4 } },
      { day: '2026-12-02', values: { on_date: '2026-12-02', weight: 84.5 } }
    ];
    const sources: CalculationSources = { rows: () => readings, profile: {}, today: '2026-12-02' };
    const singleDay = runCalculation(sevenDayWeight, sources);
    const multiDay = runCalculationAcrossDays(sevenDayWeight, sources, daysEnding('2026-12-02', 7));
    expect(singleDay).toMatchObject({ ok: true, value: 85.014 });
    expect(multiDay).toMatchObject({ ok: true, value: 85.014 });
  });

  it('orders multi-day timed queries by date DESC then clock time ASC and keeps >50 rows intact', () => {
    const days = daysEnding('2026-12-02', 7);
    const rows: TableRow[] = [];
    let seq = 0;
    for (const d of days) {
      for (const slot of ['10:09', '10:15', '12:30', '14:54', '16:30', '19:27', '19:29', '20:45', '21:15', '22:00']) {
        seq += 1;
        rows.push({
          id: `r-${seq}`,
          at: `${d}T12:00:00Z`,
          values: { on_date: d, at_time: slot, name: `item-${seq}`, protein_g: 10 }
        });
      }
    }
    const result = runTableQuery(intakeContract, rows, {
      table: 'Food intake',
      from: '2026-11-26',
      to: '2026-12-02',
      orderBy: { field: 'at_time', direction: 'asc' },
      limit: 500
    });
    expect(result.rows.length).toBe(70);
    // First 10 rows are all from newest day 2026-12-02 in ascending time order (never interleaved across 7 breakfasts!)
    expect(result.rows.slice(0, 10).every(r => r.on_date === '2026-12-02')).toBe(true);
    expect(result.rows[0]?.at_time).toBe('10:09');
    expect(result.rows[9]?.at_time).toBe('22:00');
    expect(result.rows[10]?.on_date).toBe('2026-12-01');
  });

  it('catches unbacked row-save claims when tool trace is empty', () => {
    expect(traceFacts([])).toMatchObject({ read: false, saved: false, staged: false });
    expect(replyClaimsNewSave("I've saved your weight as 65. Undo removes it.")).toBe(true);
    expect(replyClaimsNewSave('Added 65g of chicken breast to Food intake. Undo removes it.')).toBe(true);
    expect(replyClaimsNewSave("I've logged 3 Bred, 1 apple, and 0.25 avacado to your Food intake table. Undo removes them.")).toBe(true);
    expect(replyClaimsNewSave('All changes have been saved to your Food intake table!')).toBe(true);
    expect(replyClaimsStoredRow('You already logged that earlier today.')).toBe(true);
  });
});
