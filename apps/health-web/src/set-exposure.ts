/**
 * Counts working sets against a label field, with direct vs half-weight indirect sets.
 * Used by the region map card. Knows no anatomy; labels come from stored rows.
 */

export type ExposureRow = Record<string, unknown>;

export type LabelExposure = {
  label: string;
  sessions: number;
  directSets: number;
  indirectSets: number;
  exposure: number;
  last: string | null;
  volume: number;
  reps: number;
  exercises: string[];
};

function dayOf(row: ExposureRow): string {
  const value = row.on_date ?? row.localDate ?? row.logged_on;
  return typeof value === 'string' ? value.slice(0, 10) : '';
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function epleyEstimate(load: number, reps: number): number | null {
  if (!(load > 0) || !(reps > 0) || reps > 12) return null;
  return load * (1 + reps / 30);
}

export function highlightBand(exposure: number): 0 | 1 | 2 | 3 {
  if (exposure <= 0) return 0;
  if (exposure < 4) return 1;
  if (exposure < 10) return 2;
  return 3;
}

/** Direct sets count as 1. Indirect sets count as 0.5. Sessions are unique days. */
export function exposureByLabel(
  rows: readonly ExposureRow[],
  options: { from: string; to: string; labelField: string; involvementField: string; exerciseField: string; volumeField: string; repsField: string }
): LabelExposure[] {
  const groups = new Map<string, {
    days: Set<string>;
    directSets: number;
    indirectSets: number;
    last: string;
    volume: number;
    reps: number;
    exercises: Set<string>;
  }>();
  for (const row of rows) {
    const day = dayOf(row);
    if (!day || day < options.from || day > options.to) continue;
    const label = String(row[options.labelField] ?? '').trim();
    if (!label) continue;
    const involvement = String(row[options.involvementField] ?? 'direct').toLowerCase();
    let group = groups.get(label);
    if (!group) {
      group = { days: new Set(), directSets: 0, indirectSets: 0, last: day, volume: 0, reps: 0, exercises: new Set() };
      groups.set(label, group);
    }
    group.days.add(day);
    if (day > group.last) group.last = day;
    if (involvement === 'indirect') group.indirectSets += 1;
    else group.directSets += 1;
    group.volume += numberOf(row[options.volumeField]);
    group.reps += numberOf(row[options.repsField]);
    const exercise = String(row[options.exerciseField] ?? '').trim();
    if (exercise) group.exercises.add(exercise);
  }
  return [...groups.entries()].map(([label, group]) => ({
    label,
    sessions: group.days.size,
    directSets: group.directSets,
    indirectSets: group.indirectSets,
    exposure: group.directSets + group.indirectSets * 0.5,
    last: group.last || null,
    volume: group.volume,
    reps: group.reps,
    exercises: [...group.exercises].sort()
  })).sort((a, b) => b.exposure - a.exposure || a.label.localeCompare(b.label));
}

export type ExerciseProgress = {
  exercise: string;
  sets: number;
  reps: number;
  volume: number;
  bestLoad: number | null;
  bestReps: number | null;
  estimated: number | null;
};

export function progressByExercise(
  rows: readonly ExposureRow[],
  options: { from: string; to: string; exerciseField: string; loadField: string; repsField: string; volumeField: string }
): ExerciseProgress[] {
  const groups = new Map<string, ExerciseProgress>();
  for (const row of rows) {
    const day = dayOf(row);
    if (!day || day < options.from || day > options.to) continue;
    const exercise = String(row[options.exerciseField] ?? '').trim();
    if (!exercise) continue;
    let group = groups.get(exercise);
    if (!group) {
      group = { exercise, sets: 0, reps: 0, volume: 0, bestLoad: null, bestReps: null, estimated: null };
      groups.set(exercise, group);
    }
    const load = numberOf(row[options.loadField]);
    const reps = numberOf(row[options.repsField]);
    group.sets += 1;
    group.reps += reps;
    group.volume += numberOf(row[options.volumeField]);
    if (load > (group.bestLoad ?? 0)) {
      group.bestLoad = load;
      group.bestReps = reps;
      group.estimated = epleyEstimate(load, reps);
    }
  }
  return [...groups.values()].sort((a, b) => b.volume - a.volume || a.exercise.localeCompare(b.exercise));
}
