import { describe, expect, it } from 'vitest';
import {
  balancePairs,
  bodyweightSummary,
  estimatedOneRepMax,
  exerciseProgression,
  formatVolumeDisplay,
  loadBand,
  musclesFor,
  periodMuscleTarget,
  recentSessions,
  recordedBodyweightReps,
  recordedVolume,
  setLoad,
  trainingVolume
} from '../apps/health-web/src/muscle-load.js';

describe('muscle-load calculations', () => {
  it('counts a light effort as a quarter of a working set and skips a set that was not done', () => {
    expect(setLoad({ rpe: 4 })).toBe(0.25);
    expect(setLoad({ rpe: 8 })).toBe(1);
    expect(setLoad({ done: false, rpe: 9 })).toBe(0);
    expect(setLoad({ involvement: 'indirect' })).toBe(0.5);
  });

  it('turns reps and load into volume, keeping unweighted sets out of weighted tonnage', () => {
    expect(trainingVolume({ reps: 10, load: 20, rpe: 8 })).toBe(200);
    expect(trainingVolume({ reps: 10, load: 20, rpe: 3 })).toBe(50);
    expect(recordedVolume({ reps: 10, load: 20 })).toBe(200);
    expect(recordedVolume({ reps: 10, load: 0 })).toBeNull();
    expect(recordedVolume({ reps: 10 })).toBeNull();
    expect(estimatedOneRepMax(100, 1)).toBe(100);
    expect(estimatedOneRepMax(100, 5)).toBeCloseTo(116.666, 2);
    expect(estimatedOneRepMax(0, 5)).toBeNull();
  });

  it('tracks bodyweight sets and reps separately and formats BW display cleanly', () => {
    expect(recordedBodyweightReps({ reps: 12, load: 0 })).toBe(12);
    expect(recordedBodyweightReps({ reps: 15 })).toBe(15);
    expect(recordedBodyweightReps({ reps: 10, load: 40 })).toBeNull();
    expect(recordedBodyweightReps({ reps: 10, done: false })).toBeNull();

    const summary = bodyweightSummary([
      { reps: 12, load: 0 },
      { reps: 12 },
      { reps: 8, load: 50 },
      { reps: 10, done: false }
    ]);
    expect(summary).toEqual({ bwSets: 2, bwReps: 24 });
    expect(formatVolumeDisplay(null, 24)).toBe('24 reps (BW)');
    expect(formatVolumeDisplay(480, 24)).toBe('480');
    expect(formatVolumeDisplay(null, 0)).toBe('—');
  });

  it('maps a named exercise through the link table, and splits a general core name', () => {
    const links = [{ exercise: 'Bench press', muscle: 'Middle chest', effectiveness: 1 }];
    expect(musclesFor({ exercise: 'Bench press', muscle: 'Biceps' }, links)).toEqual(['Middle chest']);
    expect(musclesFor({ muscle: 'Abs' })).toEqual(['Upper abs', 'Lower abs']);
  });

  it('paints grey through red from the share of the period target and scales per-muscle targets', () => {
    expect(loadBand(0, 10)).toBe(0);
    expect(loadBand(2, 10)).toBe(1);
    expect(loadBand(4, 10)).toBe(2);
    expect(loadBand(8, 10)).toBe(3);
    expect(loadBand(10, 10)).toBe(4);

    expect(periodMuscleTarget('Lats', 7, { weeklyTarget: 10, muscleTargets: { Lats: 16 } })).toBe(16);
    expect(periodMuscleTarget('Biceps', 7, { weeklyTarget: 12, muscleTargets: { Lats: 16 } })).toBe(12);
    expect(periodMuscleTarget('Lats', 14, { weeklyTarget: 10, muscleTargets: { Lats: 16 } })).toBe(32);
  });

  it('computes exercise progression, Epley 1RM, RPE average, and vs-previous-session delta', () => {
    const prog = exerciseProgression([
      { on_date: '2026-11-21', exercise: 'Bench press', load: 77.5, reps: 8, rpe: 8 },
      { on_date: '2026-11-25', exercise: 'Bench press', load: 80, reps: 8, rpe: 8.5 }
    ], 'Bench press', '2026-11-01', '2026-11-28');

    expect(prog.bestSet).toEqual({ day: '2026-11-25', load: 80, reps: 8 });
    expect(prog.bestOneRepMax?.value).toBe(101.3);
    expect(prog.averageRpe).toBe(8.3);
    expect(prog.daily).toHaveLength(2);
    expect(prog.delta).toMatchObject({
      priorDay: '2026-11-21',
      latestDay: '2026-11-25',
      loadDelta: 2.5,
      repsDelta: 0,
      oneRepMaxDelta: 3.1
    });
    expect(prog.delta?.label).toContain('+2.5 load');
    expect(prog.delta?.label).toContain('vs 2026-11-21');
  });

  it('computes push/pull, front/back, upper/lower, and quads/posterior balance pairs', () => {
    const pairs = balancePairs({
      'Middle chest': 4,
      'Front delts': 2,
      Triceps: 2,
      Lats: 5,
      Biceps: 3,
      Quadriceps: 6,
      Hamstrings: 3,
      Glutes: 3
    });
    const pushPull = pairs.find(item => item.id === 'push-pull');
    const quadsPost = pairs.find(item => item.id === 'quads-posterior');
    expect(pushPull).toMatchObject({ left: 8, right: 8, leftShare: 50 });
    expect(quadsPost).toMatchObject({ left: 6, right: 6, leftShare: 50 });
  });

  it('groups recent sessions by date and flags repeated identical (exercise, load, reps) tuples', () => {
    const sessions = recentSessions([
      { on_date: '2026-11-28', exercise: 'Row', muscle: 'Lats', load: 60, reps: 10, rpe: 8 },
      { on_date: '2026-11-28', exercise: 'Row', muscle: 'Lats', load: 60, reps: 10, rpe: 9 },
      { on_date: '2026-11-26', exercise: 'Pull-up', muscle: 'Lats', load: 0, reps: 12 }
    ]);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({
      day: '2026-11-28',
      exerciseCount: 1,
      totalSets: 2,
      muscles: ['Lats'],
      averageRpe: 8.5,
      duplicates: ['Row 60×10 (×2)']
    });
    expect(sessions[1]?.duplicates).toEqual([]);
  });
});
