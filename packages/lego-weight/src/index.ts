import type { Context, ModuleDefinition } from '@life-os/kernel-contracts';
import { contracts } from '@life-os/health-contracts';
import { dateInZone } from '@life-os/health-contracts';
import type { WeightMeasurement } from '@life-os/health-contracts';
import { moduleManifest } from '@life-os/health-contracts';

export type { WeightMeasurement } from '@life-os/health-contracts';

type StoredWeight = { fingerprint: string; entry: WeightMeasurement };

/**
 * A repository scoped by workspace and an optional owner. The owner is derived
 * from trusted session context by the module's owner resolver; it is never
 * accepted from contract input. Passing `null` keeps the legacy
 * workspace-scoped behaviour used by the personal stable runtime and CLI.
 */
export interface WeightRepository {
  findRetry(workspace: string, owner: string | null, key: string): StoredWeight | undefined | Promise<StoredWeight | undefined>;
  save(workspace: string, owner: string | null, key: string, fingerprint: string, entry: WeightMeasurement): WeightMeasurement | Promise<WeightMeasurement>;
  list(workspace: string, owner: string | null): WeightMeasurement[] | Promise<WeightMeasurement[]>;
}

export type OwnerResolver = (context: Context) => string | null;

export type DatedWeightReading = { localDate: string; weightKg: number };
export type ObservedDailyMean = { localDate: string; meanKg: number; measurements: number };
/**
 * The Health rule for Weight: a reading is a point observation, so first take
 * the mean of each observed local day, then take the mean of those observed
 * daily means. Unobserved days stay unknown and are never treated as zero.
 */
export function meanOfObservedDailyMeans(readings: readonly DatedWeightReading[]) {
  const daily = new Map<string, number[]>();
  for (const reading of readings) {
    if (!Number.isFinite(reading.weightKg) || reading.weightKg <= 0) throw new Error('weight readings must be positive finite kilograms');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(reading.localDate)) throw new Error('weight readings need a local calendar date');
    const list = daily.get(reading.localDate) ?? [];
    list.push(reading.weightKg);
    daily.set(reading.localDate, list);
  }
  const dailyMeans: ObservedDailyMean[] = [...daily.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([localDate, values]) => ({ localDate, meanKg: values.reduce((sum, value) => sum + value, 0) / values.length, measurements: values.length }));
  const averageKg = dailyMeans.length
    ? Math.round((dailyMeans.reduce((sum, day) => sum + day.meanKg, 0) / dailyMeans.length) * 100) / 100
    : null;
  return { averageKg, observedDays: dailyMeans.length, measurementCount: readings.length, dailyMeans, aggregation: 'mean-of-observed-daily-means' as const };
}

export function memoryWeightRepository(): WeightRepository {
  const records = new Map<string, Map<string, StoredWeight>>();
  const scope = (workspace: string, owner: string | null) => `${workspace}\u0000${owner ?? ''}`;
  return {
    findRetry(workspace, owner, key) {
      const found = records.get(scope(workspace, owner))?.get(key);
      return found ? structuredClone(found) : undefined;
    },
    save(workspace, owner, key, fingerprint, entry) {
      const scoped = records.get(scope(workspace, owner)) ?? new Map<string, StoredWeight>();
      const existing = scoped.get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new Error('idempotency conflict');
        return structuredClone(existing.entry);
      }
      scoped.set(key, structuredClone({ fingerprint, entry }));
      records.set(scope(workspace, owner), scoped);
      return entry;
    },
    list: (workspace, owner) => [...(records.get(scope(workspace, owner))?.values() ?? [])].map(record => structuredClone(record.entry))
  };
}

/**
 * Weight LEGO. The owner resolver is optional: when omitted the module keeps
 * the legacy workspace-scoped behaviour used by the CLI, rollout gateway and
 * acceptance tests. The web demo passes a resolver so writes carry the
 * server-derived account owner and reads cannot see another account's rows.
 */
export function weightModule(repository: WeightRepository, ownerOf: OwnerResolver = () => null): ModuleDefinition {
  return {
    manifest: moduleManifest(
      'health.weight',
      ['weight.add', 'weight.trend', 'weight.daily-observations'],
      [],
      [],
      ['weight.measurements.own'],
      ['weight.measurements.own']
    ),
    handlers: {
      async 'weight.add'(input, context) {
        const owner = ownerOf(context);
        const command = contracts['weight.add'].input.parse(input);
        const fingerprint = JSON.stringify(command);
        const existing = await repository.findRetry(context.workspaceId, owner, command.idempotencyKey);
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw new Error('idempotency conflict');
          return existing.entry;
        }
        const entry: WeightMeasurement = {
          ...command,
          id: `weight-${context.workspaceId}-${owner ?? 'legacy'}-${command.idempotencyKey}`,
          localDate: dateInZone(command.occurredAt, command.timeZone),
          source: 'synthetic-manual'
        };
        return repository.save(context.workspaceId, owner, command.idempotencyKey, fingerprint, entry);
      },
      async 'weight.trend'(input, context) {
        const owner = ownerOf(context);
        const query = contracts['weight.trend'].input.parse(input);
        const startDate = shiftDate(query.localDate, 1 - query.windowDays);
        const readings: DatedWeightReading[] = [];
        for (const measurement of await repository.list(context.workspaceId, owner)) {
          const localDate = dateInZone(measurement.occurredAt, query.timeZone);
          if (localDate < startDate || localDate > query.localDate) continue;
          readings.push({ localDate, weightKg: measurement.weightKg });
        }
        const result = meanOfObservedDailyMeans(readings);
        return {
          windowDays: query.windowDays,
          startDate,
          endDate: query.localDate,
          averageKg: result.averageKg,
          observedDays: result.observedDays,
          missingDays: query.windowDays - result.observedDays,
          measurementCount: result.measurementCount,
          aggregation: result.aggregation
        };
      },
      async 'weight.daily-observations'(input, context) {
        const owner = ownerOf(context);
        const query = contracts['weight.daily-observations'].input.parse(input);
        const startDate = shiftDate(query.localDate, 1 - query.days);
        const readings = await repository.list(context.workspaceId, owner);
        const byDate = new Map<string, number[]>();
        for (const measurement of readings) {
          const localDate = dateInZone(measurement.occurredAt, query.timeZone);
          if (localDate < startDate || localDate > query.localDate) continue;
          const list = byDate.get(localDate) ?? [];
          list.push(measurement.weightKg);
          byDate.set(localDate, list);
        }
        const rows: Array<{ localDate: string; weightKg: number | null; observed: boolean; measurementCount: number }> = [];
        for (let index = 0; index < query.days; index += 1) {
          const localDate = shiftDate(startDate, index);
          const values = byDate.get(localDate) ?? [];
          rows.push({
            localDate,
            weightKg: values.length ? Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 100) / 100 : null,
            observed: values.length > 0,
            measurementCount: values.length
          });
        }
        return rows;
      }
    }
  };
}

function shiftDate(localDate: string, days: number): string {
  const date = new Date(`${localDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
