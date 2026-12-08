import { describe, expect, it } from 'vitest';
import { epleyEstimate, exposureByLabel, highlightBand, progressByExercise } from '../apps/health-web/src/set-exposure.js';

describe('set exposure', () => {
  const rows = [
    { on_date: '2026-11-28', muscle: 'Upper chest', involvement: 'direct', exercise: 'Press', reps: 8, load_kg: 60, volume_kg: 480 },
    { on_date: '2026-11-28', muscle: 'Front delts', involvement: 'indirect', exercise: 'Press', reps: 8, load_kg: 60, volume_kg: 480 },
    { on_date: '2026-11-20', muscle: 'Upper chest', involvement: 'direct', exercise: 'Fly', reps: 12, load_kg: 20, volume_kg: 240 },
    { on_date: '2026-10-01', muscle: 'Upper chest', involvement: 'direct', exercise: 'Old', reps: 5, load_kg: 80, volume_kg: 400 }
  ];

  it('counts direct sets fully and indirect sets at half, inside the date window', () => {
    const stats = exposureByLabel(rows, {
      from: '2026-11-01', to: '2026-11-28',
      labelField: 'muscle', involvementField: 'involvement',
      exerciseField: 'exercise', volumeField: 'volume_kg', repsField: 'reps'
    });
    const chest = stats.find(item => item.label === 'Upper chest');
    const delts = stats.find(item => item.label === 'Front delts');
    expect(chest).toMatchObject({ sessions: 2, directSets: 2, indirectSets: 0, exposure: 2, last: '2026-11-28' });
    expect(chest?.exercises).toEqual(['Fly', 'Press']);
    expect(delts).toMatchObject({ sessions: 1, directSets: 0, indirectSets: 1, exposure: 0.5 });
    expect(stats.some(item => item.label === 'Upper chest' && item.volume === 720)).toBe(true);
  });

  it('bands highlight from exposure and estimates a one-rep figure only for short sets', () => {
    expect(highlightBand(0)).toBe(0);
    expect(highlightBand(3)).toBe(1);
    expect(highlightBand(9)).toBe(2);
    expect(highlightBand(12)).toBe(3);
    expect(epleyEstimate(100, 5)).toBeCloseTo(116.666, 2);
    expect(epleyEstimate(100, 15)).toBeNull();
  });

  it('tracks best load and volume per exercise', () => {
    const progress = progressByExercise(rows, {
      from: '2026-11-01', to: '2026-11-28',
      exerciseField: 'exercise', loadField: 'load_kg', repsField: 'reps', volumeField: 'volume_kg'
    });
    expect(progress[0]?.exercise).toBe('Press');
    expect(progress.find(item => item.exercise === 'Press')).toMatchObject({ sets: 2, bestLoad: 60, volume: 960 });
  });
});
