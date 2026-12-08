import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentResult } from '../apps/builder/src/agent.js';
import type { Verification } from '../apps/builder/src/verification.js';

const root = 'evidence/phase-0.4';
const experiments = ['live', 'context-followup', 'context-safety-followup', 'novel-kilograms'];
const exported = [];
for (const experiment of experiments) {
  const folder = join(root, experiment);
  const trials = JSON.parse(readFileSync(join(folder, 'trials.json'), 'utf8')) as {
    id: string; workflow: string; repetition: number; wallMs: number; result: AgentResult;
  }[];
  for (const trial of trials) {
    const attempts = trial.result.attempts;
    const verifications = attempts.flatMap(attempt => {
      const evidence = attempt.evidence as { path: string } | null;
      return evidence ? [JSON.parse(readFileSync(join(folder, evidence.path), 'utf8')) as Verification] : [];
    });
    const measured = <T>(values: (T | undefined | null)[], total: (known: T[]) => number) =>
      values.length && values.every(value => value !== undefined && value !== null) ? total(values as T[]) : '';
    const usage = (key: string) => measured(attempts.map(a => a.generation.usage?.[key]), values => values.reduce<number>((sum, value) => sum + Number(value), 0));
    const requests = attempts.length;
    const boundedOracleMs = verifications.reduce((sum, v) => sum + v.verifier.durationMs + (v.ownTest?.durationMs ?? 0) +
      v.observations.reduce((ms, observation) => ms + observation.run.durationMs, 0), 0);
    exported.push({
      experiment, trial: trial.id, task: trial.result.task, kind: trial.result.kind, workflow: trial.workflow,
      repeat: trial.repetition, model: attempts[0]?.generation.model ?? '', requests, result: trial.result.status,
      prompt_tokens: usage('prompt_tokens'), completion_tokens: usage('completion_tokens'), gateway_cost: usage('cost'),
      total_trial_wall_ms: trial.wallMs, recorded_oracle_wall_ms: boundedOracleMs, signed_verifications: verifications.length,
      failed_protected_checks: verifications.reduce((count, v) => count + v.envelope.payload.checks.filter(check => !check.passed).length, 0),
      currency: '', cpu_ms: '', priced_human_effort: '', total_cost: ''
    });
  }
}
assert.equal(exported.length, 44);
assert.equal(exported.reduce((n, trial) => n + trial.requests, 0), 57);
const columns = Object.keys(exported[0]!);
const csv = [columns.join(','), ...exported.map(trial => Object.values(trial).map(value => '"' + String(value).replaceAll('"', '""') + '"').join(','))].join('\n');
writeFileSync('evidence/phase-0.6/benchmark.csv', csv + '\n');
console.log(`Exported ${exported.length} archived matched trials and 57 generation attempts. No new model calls.`);
