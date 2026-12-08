import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
function cli(commands: unknown[], workspace = 'synthetic-a', version = '1.0.0') {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'apps/health-cli/src/main.ts', workspace, version], { input: commands.map(c => JSON.stringify(c)).join('\n')+'\n', encoding: 'utf8', timeout: 10000 });
  return { ...result, records: result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}
it('runs user-provided commands through one local CLI session', () => {
  const result = cli([
    { capability: 'food.create', input: { text: '150 grams raw chicken', occurredAt: '2026-11-18T07:00:00Z', timeZone: 'Asia/Kolkata', idempotencyKey: 'cli-meal' } },
    { capability: 'weight.add', input: { weightKg: 84, occurredAt: '2026-11-18T02:00:00Z', timeZone: 'Asia/Kolkata', idempotencyKey: 'cli-weight' } },
    { capability: 'dashboard.summary', input: { localDate: '2026-11-18', timeZone: 'Asia/Kolkata' } }
  ], 'synthetic-a', '1.1.0');
  expect(result.status).toBe(0); expect(result.records).toHaveLength(3);
  expect(result.records[2].result.nutrition.nutrients.proteinG).toBe(34.5);
  expect(result.records[2].result.weight7.averageKg).toBe(84);
});
it('rejects unknown operations/context injection and keeps processing subsequent reads', () => {
  const result = cli([
    { capability: 'career.notes', input: {} },
    { capability: 'food.list', input: { localDate: '2026-11-18', timeZone: 'UTC' }, context: { workspaceId: 'synthetic-b' } },
    { capability: 'food.list', input: { localDate: '2026-11-18', timeZone: 'UTC' } }
  ]);
  expect(result.status).toBe(1); expect(result.records.map(r => r.ok)).toEqual([false, false, true]);
  expect(result.records[2].result).toEqual([]);
});
it('refuses a production workspace at CLI startup', () => { expect(cli([], 'production').status).not.toBe(0); });
