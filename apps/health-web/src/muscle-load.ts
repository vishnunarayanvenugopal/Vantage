/** Working load for one logged set, and the colour band for a period. */

export type SetRow = {
  on_date?: string;
  localDate?: string;
  muscle?: string;
  exercise?: string;
  side?: string;
  involvement?: string;
  effectiveness?: number;
  rpe?: number;
  done?: boolean | string;
  reps?: number;
  load?: number;
  load_kg?: number;
};

export type ExerciseLink = {
  exercise: string;
  muscle: string;
  effectiveness?: number;
  involvement?: string;
  rpe?: number;
  done?: boolean;
};

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function signed(value: number): string {
  const rounded = round1(value);
  return rounded > 0 ? `+${rounded}` : String(rounded);
}

function rowDay(row: SetRow): string {
  const value = row.on_date ?? row.localDate;
  return typeof value === 'string' ? value.slice(0, 10) : '';
}

function isCompleted(row: SetRow): boolean {
  return row.done !== false && row.done !== 'false';
}

export function setLoad(row: SetRow): number {
  if (!isCompleted(row)) return 0;
  if (typeof row.rpe === 'number' && row.rpe > 0 && row.rpe < 5) return 0.25;
  if (typeof row.effectiveness === 'number' && row.effectiveness > 0) return Math.min(row.effectiveness, 1);
  return String(row.involvement ?? 'direct').toLowerCase() === 'indirect' ? 0.5 : 1;
}

export function trainingVolume(row: SetRow): number {
  const reps = Number(row.reps);
  const load = Number(row.load_kg ?? row.load);
  if (!Number.isFinite(reps) || !Number.isFinite(load)) return 0;
  return reps * load * setLoad(row);
}

/** A recorded external load. Missing and zero are not a weight that was lifted. */
export function recordedLoad(row: SetRow): number | null {
  const load = Number(row.load_kg ?? row.load);
  if (!Number.isFinite(load) || load <= 0) return null;
  return load;
}

export function recordedReps(row: SetRow): number | null {
  const reps = Number(row.reps);
  if (!Number.isFinite(reps) || reps <= 0) return null;
  return reps;
}

/** Unweighted bodyweight reps when load is absent or zero and reps are positive. */
export function recordedBodyweightReps(row: SetRow): number | null {
  if (!isCompleted(row)) return null;
  if (recordedLoad(row) !== null) return null;
  return recordedReps(row);
}

export function bodyweightSummary(rows: readonly SetRow[]): { bwSets: number; bwReps: number } {
  let bwSets = 0;
  let bwReps = 0;
  for (const row of rows) {
    const reps = recordedBodyweightReps(row);
    if (reps !== null) {
      bwSets += 1;
      bwReps += reps;
    }
  }
  return { bwSets, bwReps };
}

/** Weight times reps, scaled by how much the set counts. Null when either number was not recorded. */
export function recordedVolume(row: SetRow): number | null {
  if (!isCompleted(row)) return null;
  const reps = recordedReps(row);
  const load = recordedLoad(row);
  if (reps === null || load === null) return null;
  return reps * load * setLoad(row);
}

/** Formats weighted volume when present, falling back to bodyweight reps when unweighted. */
export function formatVolumeDisplay(volume: number | null | undefined, bwReps?: number | null): string {
  if (typeof volume === 'number' && Number.isFinite(volume) && volume > 0) return String(Math.round(volume));
  if (typeof bwReps === 'number' && Number.isFinite(bwReps) && bwReps > 0) return `${Math.round(bwReps)} reps (BW)`;
  return '—';
}

/** Epley estimate from one set. It is not compared across exercises. */
export function estimatedOneRepMax(load: number, reps: number): number | null {
  if (!Number.isFinite(load) || load <= 0 || !Number.isFinite(reps) || reps < 1) return null;
  if (reps === 1) return load;
  return load * (1 + reps / 30);
}

/** 0 grey, 1 light yellow, 2 yellow, 3 orange, 4 red. */
export function loadBand(score: number, target: number): number {
  if (score <= 0 || target <= 0) return 0;
  const ratio = score / target;
  if (ratio < 0.25) return 1;
  if (ratio < 0.5) return 2;
  if (ratio < 0.85) return 3;
  return 4;
}

/** Period effective-set target for one muscle, scaling weeklyTarget or per-muscle muscleTargets by window days. */
export function periodMuscleTarget(
  label: string,
  spanDaysCount: number,
  options?: { weeklyTarget?: number; muscleTargets?: Record<string, number> }
): number {
  const days = Number.isFinite(spanDaysCount) && spanDaysCount > 0 ? spanDaysCount : 7;
  const custom = options?.muscleTargets ? Number(options.muscleTargets[label]) : NaN;
  const fallbackWeekly = Number(options?.weeklyTarget);
  const weekly = Number.isFinite(custom) && custom > 0
    ? custom
    : Number.isFinite(fallbackWeekly) && fallbackWeekly > 0
      ? fallbackWeekly
      : 10;
  return (weekly * days) / 7;
}

export function musclesFor(row: SetRow, links: ReadonlyArray<ExerciseLink> = []): string[] {
  const exercise = String(row.exercise ?? '').trim().toLowerCase();
  const mapped = exercise ? links.filter(link => link.exercise.trim().toLowerCase() === exercise).map(link => link.muscle) : [];
  const names = mapped.length ? mapped : (row.muscle ? [row.muscle] : []);
  return names.flatMap(name => name === 'Abs' ? ['Upper abs', 'Lower abs'] : [name]);
}

export type ExerciseDayPoint = {
  day: string;
  sets: number;
  topLoad: number | null;
  topReps: number | null;
  topOneRepMax: number | null;
  bwSets: number;
  bwReps: number;
};

export type ExerciseDelta = {
  priorDay: string;
  latestDay: string;
  loadDelta: number | null;
  repsDelta: number | null;
  oneRepMaxDelta: number | null;
  bwRepsDelta: number | null;
  label: string;
};

export type ExerciseProgression = {
  exercise: string;
  totalSets: number;
  bestSet: { day: string; load: number; reps: number | null } | null;
  bestOneRepMax: { day: string; value: number; load: number; reps: number } | null;
  averageRpe: number | null;
  bwSets: number;
  bwReps: number;
  daily: ExerciseDayPoint[];
  delta: ExerciseDelta | null;
};

export function exerciseProgression(
  rows: readonly SetRow[],
  exerciseName: string,
  from?: string,
  to?: string
): ExerciseProgression {
  const wanted = exerciseName.trim().toLowerCase();
  const matching = rows.filter(row => {
    if (!isCompleted(row)) return false;
    if (String(row.exercise ?? '').trim().toLowerCase() !== wanted) return false;
    const day = rowDay(row);
    if (!day) return false;
    if (from && day < from) return false;
    if (to && day > to) return false;
    return true;
  });

  let rpeSum = 0;
  let rpeCount = 0;
  let bwSets = 0;
  let bwReps = 0;
  let bestSet: { day: string; load: number; reps: number | null } | null = null;
  let bestOneRepMax: { day: string; value: number; load: number; reps: number } | null = null;
  const byDay = new Map<string, ExerciseDayPoint>();

  for (const row of matching) {
    const day = rowDay(row);
    const load = recordedLoad(row);
    const reps = recordedReps(row);
    const rpe = Number(row.rpe);
    if (Number.isFinite(rpe) && rpe > 0) {
      rpeSum += rpe;
      rpeCount += 1;
    }
    const entry = byDay.get(day) ?? {
      day,
      sets: 0,
      topLoad: null,
      topReps: null,
      topOneRepMax: null,
      bwSets: 0,
      bwReps: 0
    };
    entry.sets += 1;

    if (load !== null) {
      if (
        !bestSet ||
        load > bestSet.load ||
        (load === bestSet.load && (reps ?? 0) > (bestSet.reps ?? 0))
      ) {
        bestSet = { day, load, reps };
      }
      if (
        entry.topLoad === null ||
        load > entry.topLoad ||
        (load === entry.topLoad && (reps ?? 0) > (entry.topReps ?? 0))
      ) {
        entry.topLoad = load;
        entry.topReps = reps;
      }
      if (reps !== null) {
        const est = estimatedOneRepMax(load, reps);
        if (est !== null) {
          const roundedEst = round1(est);
          if (!bestOneRepMax || est > bestOneRepMax.value) {
            bestOneRepMax = { day, value: roundedEst, load, reps };
          }
          if (entry.topOneRepMax === null || roundedEst > entry.topOneRepMax) {
            entry.topOneRepMax = roundedEst;
          }
        }
      }
    } else if (reps !== null) {
      bwSets += 1;
      bwReps += reps;
      entry.bwSets += 1;
      entry.bwReps += reps;
    }
    byDay.set(day, entry);
  }

  const daily = [...byDay.values()].sort((left, right) => left.day.localeCompare(right.day));
  let delta: ExerciseDelta | null = null;
  if (daily.length >= 2) {
    const prior = daily[daily.length - 2]!;
    const latest = daily[daily.length - 1]!;
    const loadDelta = latest.topLoad !== null && prior.topLoad !== null ? round1(latest.topLoad - prior.topLoad) : null;
    const repsDelta = latest.topReps !== null && prior.topReps !== null ? latest.topReps - prior.topReps : null;
    const oneRepMaxDelta = latest.topOneRepMax !== null && prior.topOneRepMax !== null
      ? round1(latest.topOneRepMax - prior.topOneRepMax)
      : null;
    const bwRepsDelta = loadDelta === null && (latest.bwReps > 0 || prior.bwReps > 0)
      ? latest.bwReps - prior.bwReps
      : null;
    const parts: string[] = [];
    if (loadDelta !== null && loadDelta !== 0) parts.push(`${signed(loadDelta)} load`);
    if (repsDelta !== null && repsDelta !== 0) parts.push(`${signed(repsDelta)} reps`);
    if (oneRepMaxDelta !== null && oneRepMaxDelta !== 0) parts.push(`${signed(oneRepMaxDelta)} est. 1RM`);
    if (!parts.length && bwRepsDelta !== null && bwRepsDelta !== 0) parts.push(`${signed(bwRepsDelta)} BW reps`);
    const summary = parts.length ? `${parts.join(' · ')} vs ${prior.day}` : `Matched ${prior.day}`;
    delta = { priorDay: prior.day, latestDay: latest.day, loadDelta, repsDelta, oneRepMaxDelta, bwRepsDelta, label: summary };
  }

  return {
    exercise: exerciseName.trim(),
    totalSets: matching.length,
    bestSet,
    bestOneRepMax,
    averageRpe: rpeCount ? round1(rpeSum / rpeCount) : null,
    bwSets,
    bwReps,
    daily,
    delta
  };
}

export type BalancePair = {
  id: string;
  title: string;
  leftLabel: string;
  rightLabel: string;
  left: number;
  right: number;
  leftShare: number;
};

const balanceGroups: ReadonlyArray<{
  id: string;
  title: string;
  leftLabel: string;
  rightLabel: string;
  leftMuscles: readonly string[];
  rightMuscles: readonly string[];
}> = [
  {
    id: 'front-back',
    title: 'Front vs Back',
    leftLabel: 'Front',
    rightLabel: 'Back',
    leftMuscles: ['Upper chest', 'Middle chest', 'Lower chest', 'Front delts', 'Biceps', 'Upper abs', 'Lower abs', 'Obliques', 'Quadriceps', 'Adductors'],
    rightMuscles: ['Rear delts', 'Triceps', 'Lats', 'Traps', 'Rhomboids', 'Lower back', 'Hamstrings', 'Glutes']
  },
  {
    id: 'push-pull',
    title: 'Push vs Pull',
    leftLabel: 'Push',
    rightLabel: 'Pull',
    leftMuscles: ['Upper chest', 'Middle chest', 'Lower chest', 'Front delts', 'Side delts', 'Triceps'],
    rightMuscles: ['Lats', 'Traps', 'Rhomboids', 'Lower back', 'Rear delts', 'Biceps', 'Forearms']
  },
  {
    id: 'upper-lower',
    title: 'Upper vs Lower',
    leftLabel: 'Upper',
    rightLabel: 'Lower',
    leftMuscles: ['Upper chest', 'Middle chest', 'Lower chest', 'Front delts', 'Side delts', 'Rear delts', 'Biceps', 'Triceps', 'Forearms', 'Lats', 'Traps', 'Rhomboids', 'Lower back'],
    rightMuscles: ['Quadriceps', 'Hamstrings', 'Glutes', 'Calves', 'Adductors']
  },
  {
    id: 'quads-posterior',
    title: 'Quads vs Hamstrings & Glutes',
    leftLabel: 'Quads',
    rightLabel: 'Hamstrings & Glutes',
    leftMuscles: ['Quadriceps'],
    rightMuscles: ['Hamstrings', 'Glutes']
  }
];

function isMuscleMap(value: ReadonlyMap<string, number> | Record<string, number>): value is ReadonlyMap<string, number> {
  return typeof (value as ReadonlyMap<string, number>).get === 'function' && value instanceof Map;
}

export function balancePairs(byMuscle: ReadonlyMap<string, number> | Record<string, number>): BalancePair[] {
  const read = (muscle: string): number => {
    const raw = isMuscleMap(byMuscle) ? byMuscle.get(muscle) : byMuscle[muscle];
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
  };
  return balanceGroups.map(spec => {
    const left = round1(spec.leftMuscles.reduce((sum, name) => sum + read(name), 0));
    const right = round1(spec.rightMuscles.reduce((sum, name) => sum + read(name), 0));
    const total = left + right;
    const leftShare = total > 0 ? Math.round((left / total) * 100) : 50;
    return {
      id: spec.id,
      title: spec.title,
      leftLabel: spec.leftLabel,
      rightLabel: spec.rightLabel,
      left,
      right,
      leftShare
    };
  });
}

export type SessionSummary = {
  day: string;
  exerciseCount: number;
  totalSets: number;
  muscles: string[];
  averageRpe: number | null;
  duplicates: string[];
};

export function recentSessions(
  rows: readonly SetRow[],
  links: ReadonlyArray<ExerciseLink> = [],
  from?: string,
  to?: string
): SessionSummary[] {
  const byDay = new Map<string, {
    exercises: Set<string>;
    muscles: Set<string>;
    totalSets: number;
    rpeSum: number;
    rpeCount: number;
    tuples: Map<string, { label: string; count: number }>;
  }>();

  for (const row of rows) {
    if (!isCompleted(row)) continue;
    const day = rowDay(row);
    if (!day) continue;
    if (from && day < from) continue;
    if (to && day > to) continue;

    const session = byDay.get(day) ?? {
      exercises: new Set<string>(),
      muscles: new Set<string>(),
      totalSets: 0,
      rpeSum: 0,
      rpeCount: 0,
      tuples: new Map<string, { label: string; count: number }>()
    };
    session.totalSets += 1;

    const exercise = String(row.exercise ?? '').trim();
    if (exercise) session.exercises.add(exercise);
    for (const muscle of musclesFor(row, links)) {
      if (muscle) session.muscles.add(muscle);
    }

    const rpe = Number(row.rpe);
    if (Number.isFinite(rpe) && rpe > 0) {
      session.rpeSum += rpe;
      session.rpeCount += 1;
    }

    const load = recordedLoad(row);
    const reps = recordedReps(row);
    if (exercise && reps !== null) {
      const key = `${exercise.toLowerCase()}|${load ?? 'bw'}|${reps}`;
      const display = `${exercise} ${load !== null ? `${load}×${reps}` : `${reps} reps (BW)`}`;
      const held = session.tuples.get(key);
      session.tuples.set(key, { label: held?.label ?? display, count: (held?.count ?? 0) + 1 });
    }
    byDay.set(day, session);
  }

  return [...byDay.entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([day, session]) => ({
      day,
      exerciseCount: session.exercises.size,
      totalSets: session.totalSets,
      muscles: [...session.muscles].sort(),
      averageRpe: session.rpeCount ? round1(session.rpeSum / session.rpeCount) : null,
      duplicates: [...session.tuples.values()]
        .filter(item => item.count >= 2)
        .map(item => `${item.label} (×${item.count})`)
    }));
}
