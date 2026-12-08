// AR0.1 consistency checker.
//
// Generates the source inventory live from real module factories (not from a
// saved JSON file), then compares the corrected AR0/AR0.1 artifacts against it.
// Emits a JSON report. Exit code 1 if any check fails.
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildSourceInventory } from './inventory-source.js';
import {
  validatePolicyDigest, validateModuleFacts, validateContractIds,
  validateCaseTotals, validateMigration, validateCapabilityInputs, validateConcurrency,
  declaredStates, stateTokens, validateAggregateStates,
  type InventoryDocument, type CasesDocument
} from './validators.js';

const root = resolve(import.meta.dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const readJson = <T>(path: string): T => JSON.parse(read(path)) as T;
const exists = (path: string) => existsSync(resolve(root, path));

type Check = { id: string; status: 'PASS' | 'FAIL'; detail: string };
const checks: Check[] = [];
const pass = (id: string, detail: string) => checks.push({ id, status: 'PASS', detail });
const fail = (id: string, detail: string) => checks.push({ id, status: 'FAIL', detail });

// --- Load artifacts -------------------------------------------------------
// The source inventory is generated live so it cannot go stale.
const source = buildSourceInventory();
const inventory = readJson<InventoryDocument>('evidence/agent-runtime/ar0/current-inventory.json');
const consistency = readJson<unknown>('evidence/agent-runtime/ar0/capability-consistency.json');
const cases = readJson<CasesDocument>('evidence/agent-runtime/ar0/evaluation-cases.json');
const policy = readJson<{ image: string }>('governance/phase-0.2/policy.json');
const stateDoc = read('evidence/agent-runtime/ar0/state-machine.md');
const jobDiagram = read('evidence/agent-runtime/ar0/diagrams/state-machine.mmd');
const releaseDiagram = read('evidence/agent-runtime/ar0/diagrams/release-state-machine.mmd');
const adoptionDiagram = read('evidence/agent-runtime/ar0/diagrams/adoption-state-machine.mmd');
const migration = read('evidence/agent-runtime/ar0/migration-proposal.md');
const financeContracts = read('apps/finance/src/contracts.ts');

// --- C01 JSON validity ----------------------------------------------------
try {
  readJson<unknown>('evidence/agent-runtime/ar0/current-inventory.json');
  readJson<unknown>('evidence/agent-runtime/ar0/capability-consistency.json');
  readJson<unknown>('evidence/agent-runtime/ar0/evaluation-cases.json');
  readJson<unknown>('evidence/agent-runtime/ar0-1/corrections.json');
  pass('C01', 'all required JSON artifacts parse');
} catch (error) {
  fail('C01', `JSON parse failed: ${(error as Error).message}`);
}

// --- C02 Policy digest ----------------------------------------------------
{
  const result = validatePolicyDigest(inventory, policy);
  (result.ok ? pass : fail)('C02', result.detail);
}

// --- C03 Module facts -----------------------------------------------------
{
  const result = validateModuleFacts(inventory.modules, source.modules);
  (result.ok ? pass : fail)('C03', result.detail);
}

// --- C04 Module count -----------------------------------------------------
{
  const ok = inventory.modules.length === source.modules.length;
  (ok ? pass : fail)('C04', ok ? `module count matches source (${source.modules.length})` : `module count differs: inventory=${inventory.modules.length} source=${source.modules.length}`);
}

// --- C05 Catalogue ids ----------------------------------------------------
{
  const sourceIds = source.catalogue.map(entry => entry.id).sort();
  const inventoryIds = inventory.capabilityCatalogue.capabilities.map(entry => entry.id).sort();
  const ok = JSON.stringify(sourceIds) === JSON.stringify(inventoryIds);
  (ok ? pass : fail)('C05', ok ? `catalogue ids match source (${sourceIds.length})` : `catalogue ids differ`);
}

// --- C06 Contract ids and counts ------------------------------------------
{
  const result = validateContractIds(inventory.contracts, source.contracts);
  (result.ok ? pass : fail)('C06', result.detail);
}

// --- C07 State agreement --------------------------------------------------
{
  const aggregates: [string, string][] = [
    ['Job', jobDiagram],
    ['Release', releaseDiagram],
    ['Adoption', adoptionDiagram]
  ];
  const results = aggregates.map(([label, diagram]) => validateAggregateStates(stateDoc, label, diagram));
  const problems = results.filter(result => !result.ok).map(result => result.detail);
  (problems.length === 0 ? pass : fail)('C07', problems.length === 0 ? 'each aggregate declares exactly the states in its own diagram' : problems.join('; '));
}

// --- C08 CANCELLED spelling -----------------------------------------------
{
  const artifacts = [stateDoc, jobDiagram, releaseDiagram, adoptionDiagram, migration];
  const bad = artifacts.filter(text => text.includes('CANCELED'));
  (bad.length === 0 ? pass : fail)('C08', bad.length === 0 ? 'CANCELLED spelling consistent across state documents' : `CANCELED spelling found in ${bad.length} document(s)`);
}

// --- C09 Case totals ------------------------------------------------------
{
  const result = validateCaseTotals(cases);
  (result.ok ? pass : fail)('C09', result.detail);
}

// --- C10 Evidence paths exist ---------------------------------------------
{
  const missing = cases.cases.flatMap(record => record.evidencePaths ?? []).filter(path => !exists(path));
  (missing.length === 0 ? pass : fail)('C10', missing.length === 0 ? 'all evidence paths exist' : `missing evidence paths: ${missing.join(', ')}`);
}

// --- C11 Migration semantics ----------------------------------------------
{
  const result = validateMigration(migration);
  (result.ok ? pass : fail)('C11', result.detail);
}

// --- C12 Finance capability input ------------------------------------------
{
  const result = validateCapabilityInputs(JSON.stringify(consistency), financeContracts);
  (result.ok ? pass : fail)('C12', result.detail);
}

// --- C13 Worker concurrency -----------------------------------------------
{
  const result = validateConcurrency(inventory.worker);
  (result.ok ? pass : fail)('C13', result.detail);
}

// --- C14 State counts -----------------------------------------------------
{
  const aggregates: [string, string, string][] = [
    ['Job', jobDiagram, '10'],
    ['Release', releaseDiagram, '4'],
    ['Adoption', adoptionDiagram, '2']
  ];
  const problems: string[] = [];
  for (const [label, diagram, expectedText] of aggregates) {
    const declared = declaredStates(stateDoc, label);
    const diagramStates = [...stateTokens(diagram)];
    const expected = Number(expectedText);
    if (declared.length !== expected) problems.push(`${label}: prose count ${declared.length} != stated ${expected}`);
    if (diagramStates.length !== expected) problems.push(`${label}: diagram count ${diagramStates.length} != stated ${expected}`);
  }
  (problems.length === 0 ? pass : fail)('C14', problems.length === 0 ? 'state counts match prose and diagrams (job=10 release=4 adoption=2)' : problems.join('; '));
}

// --- C15 Correction counts ------------------------------------------------
{
  const corrections = readJson<{ meta: { counts: Record<string, number> }; corrections: { severity: string }[] }>('evidence/agent-runtime/ar0-1/corrections.json');
  const computed: Record<string, number> = {};
  for (const correction of corrections.corrections) computed[correction.severity] = (computed[correction.severity] ?? 0) + 1;
  const declared = corrections.meta.counts;
  const keys = new Set([...Object.keys(computed), ...Object.keys(declared).filter(key => key !== 'total')]);
  const mismatches = [...keys].filter(key => computed[key] !== declared[key]);
  const totalOk = declared.total === corrections.corrections.length;
  const ok = mismatches.length === 0 && totalOk;
  (ok ? pass : fail)('C15', ok ? `correction counts match ${JSON.stringify(computed)} (total ${corrections.corrections.length})` : `correction counts differ: computed=${JSON.stringify(computed)} declared=${JSON.stringify(declared)}`);
}

// --- C16 Markdown file paths ----------------------------------------------
{
  const markdownFiles = [
    'evidence/agent-runtime/ar0/RESULTS.md',
    'evidence/agent-runtime/ar0/state-machine.md',
    'evidence/agent-runtime/ar0/migration-proposal.md',
    'evidence/agent-runtime/ar0/ar1-candidate-comparison.md',
    'evidence/agent-runtime/ar0/capacity-plan.md',
    'evidence/agent-runtime/ar0-1/RESULTS.md',
    'handoffs/AGENT_RUNTIME_AR1_IMPLEMENTATION_HANDOFF.md'
  ];
  const pathPattern = /`([a-zA-Z0-9_./-]+\.(?:md|json|mmd|ts|mjs))`/g;
  const topLevel = ['apps/', 'packages/', 'tests/', 'tooling/', 'governance/', 'evidence/', 'handoffs/', 'docs/'];
  const missing: string[] = [];
  for (const file of markdownFiles) {
    if (!exists(file)) { missing.push(`${file}: missing`); continue; }
    const text = read(file);
    let match: RegExpExecArray | null;
    while ((match = pathPattern.exec(text)) !== null) {
      const candidate = match[1]!;
      if (!topLevel.some(prefix => candidate.startsWith(prefix))) continue;
      if (!exists(candidate)) missing.push(`${file}: ${candidate}`);
    }
  }
  (missing.length === 0 ? pass : fail)('C16', missing.length === 0 ? `Markdown file paths exist across ${markdownFiles.length} documents` : `missing paths: ${missing.slice(0, 5).join('; ')}${missing.length > 5 ? ` (+${missing.length - 5})` : ''}`);
}

// --- Emit report ----------------------------------------------------------
const summary = {
  generatedAt: new Date().toISOString(),
  inventorySource: 'live buildSourceInventory()',
  checks,
  passed: checks.filter(check => check.status === 'PASS').length,
  failed: checks.filter(check => check.status === 'FAIL').length,
  ok: checks.every(check => check.status === 'PASS')
};
const target = process.argv[2];
if (target) writeFileSync(resolve(root, target), JSON.stringify(summary, null, 2) + '\n');
else process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
if (!summary.ok) process.exitCode = 1;
