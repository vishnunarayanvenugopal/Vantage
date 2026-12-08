import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { WeightReading } from './transforms.js';

const weightRow = z.tuple([z.string().min(1), z.iso.date(), z.number().finite().positive()]);

const fixtureSchema = z.object({
  clock: z.string().min(1),
  zone: z.string().min(1),
  users: z.array(z.string().min(1)),
  weightColumns: z.array(z.string()),
  weights: z.array(weightRow)
}).passthrough();

export type WeightFixture = z.infer<typeof fixtureSchema>;

export const defaultWeightFixturePath = 'governance/personal-fixtures/finance.json';

export function loadWeightFixture(path = process.env.LIFE_OS_WEIGHT_FIXTURE ?? defaultWeightFixturePath): WeightFixture {
  return fixtureSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function mutateWeightFixture(fixture: WeightFixture, mutate: (draft: WeightFixture) => void): WeightFixture {
  const draft = structuredClone(fixture);
  mutate(draft);
  return fixtureSchema.parse(draft);
}

export type WeightRepository = {
  clock: string;
  timeZone: string;
  revision: string;
  readings(owner: string): WeightReading[];
};

export function syntheticWeightRepository(fixture: WeightFixture = loadWeightFixture()): WeightRepository {
  const revision = createHash('sha256').update(JSON.stringify({ clock: fixture.clock, zone: fixture.zone, weights: fixture.weights })).digest('hex');
  return {
    clock: fixture.clock,
    timeZone: fixture.zone,
    revision,
    readings(owner) {
      return fixture.weights
        .filter(([rowOwner]) => rowOwner === owner)
        .map(([, localDate, weightKg]) => ({ localDate, weightKg }));
    }
  };
}
