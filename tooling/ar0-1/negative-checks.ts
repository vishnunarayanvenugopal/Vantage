// AR0.1 negative checks.
//
// Each check mutates a real artifact in memory and asserts that the same shared
// validator used by the consistency checker rejects the mutation. This proves the
// production rules detect the defect, not a duplicate implementation.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  validatePolicyDigest, validateModuleFacts, validateContractIds, validateAggregateStates,
  validateCaseTotals, validateMigration, validateCapabilityInputs, validateConcurrency,
  type InventoryDocument, type CasesDocument
} from './validators.js';
import { buildSourceInventory } from './inventory-source.js';

const root = resolve(import.meta.dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const readJson = <T>(path: string): T => JSON.parse(read(path)) as T;

const source = buildSourceInventory();
const inventory = readJson<InventoryDocument>('evidence/agent-runtime/ar0/current-inventory.json');
const cases = readJson<CasesDocument>('evidence/agent-runtime/ar0/evaluation-cases.json');
const policy = readJson<{ image: string }>('governance/phase-0.2/policy.json');
const stateDoc = read('evidence/agent-runtime/ar0/state-machine.md');
const jobDiagram = read('evidence/agent-runtime/ar0/diagrams/state-machine.mmd');
const releaseDiagram = read('evidence/agent-runtime/ar0/diagrams/release-state-machine.mmd');
const adoptionDiagram = read('evidence/agent-runtime/ar0/diagrams/adoption-state-machine.mmd');
const migration = read('evidence/agent-runtime/ar0/migration-proposal.md');
const consistency = read('evidence/agent-runtime/ar0/capability-consistency.json');
const financeContracts = read('apps/finance/src/contracts.ts');

const results: { id: string; mutation: string; detected: boolean; detail: string }[] = [];
const record = (id: string, mutation: string, detected: boolean, detail: string) => results.push({ id, mutation, detected, detail });

// N1 — wrong policy digest.
{
  const mutated = structuredClone(inventory);
  mutated.policy = { ...mutated.policy, image: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' };
  const result = validatePolicyDigest(mutated, policy);
  record('N1', 'wrong policy digest', !result.ok, result.detail);
}

// N2 — module dependency omitted.
{
  const mutated = structuredClone(inventory);
  const target = mutated.modules.find(module => module.id === 'health.food');
  if (target) target.dependencies = [];
  const result = validateModuleFacts(mutated.modules, source.modules);
  record('N2', 'module dependency omitted', !result.ok, result.detail);
}

// N3 — contract id removed.
{
  const mutated = structuredClone(inventory);
  const evolutionIds = mutated.contracts.ids?.evolution ?? [];
  mutated.contracts = {
    ...mutated.contracts,
    count: mutated.contracts.count - 1,
    byModule: { ...mutated.contracts.byModule, evolution: evolutionIds.length - 1 },
    ids: { ...mutated.contracts.ids, evolution: evolutionIds.slice(1) }
  };
  const result = validateContractIds(mutated.contracts, source.contracts);
  record('N3', 'contract id removed', !result.ok, result.detail);
}

// N4 — state disagreement.
{
  const mutated = stateDoc.replace(
    /^Job states \(10\):.*$/m,
    'Job states (10): `RECEIVED`, `QUEUED`, `PLANNING`, `BUILDING`, `VERIFYING`, `REVIEW_READY`, `CLARIFY`, `NEEDS_REVIEW`, `FAILED`, `CANCELLED`, `UNEXPECTED_STATE`'
  );
  const result = validateAggregateStates(mutated, 'Job', jobDiagram);
  record('N4', 'state disagreement', !result.ok, result.detail);
}

// N5 — case-total mismatch.
{
  const mutated = structuredClone(cases);
  const first = mutated.cases[0];
  if (first) first.classification = 'BROKEN';
  const result = validateCaseTotals(mutated);
  record('N5', 'case-total mismatch', !result.ok, result.detail);
}

// N6 — migration preview-to-review alias.
{
  const mutated = migration.replace('LEGACY_PREVIEW_READY', 'REVIEW_READY');
  const result = validateMigration(mutated);
  record('N6', 'migration preview-to-review alias', !result.ok, result.detail);
}

// N7 — capability input misdescribed.
{
  const doc = JSON.parse(consistency) as { capabilities: { id: string; inputContract?: { requiresRawTransactions?: boolean } }[] };
  const capability = doc.capabilities.find(entry => entry.id === 'finance.spend.by-category');
  if (capability?.inputContract) capability.inputContract.requiresRawTransactions = false;
  const result = validateCapabilityInputs(JSON.stringify(doc), financeContracts);
  record('N7', 'capability input misdescribed', !result.ok, result.detail);
}

// N8 — concurrency claim overstated.
{
  const mutated = structuredClone(inventory);
  mutated.worker = { ...mutated.worker, concurrency: 'global concurrency-one is enforced' };
  const result = validateConcurrency(mutated.worker);
  record('N8', 'concurrency claim overstated', !result.ok, result.detail);
}

// N9 — release state disagreement.
{
  const mutated = stateDoc.replace(
    /^Release states \(4\):.*$/m,
    'Release states (4): `AWAITING_REVIEW`, `APPROVED`, `DECLINED`, `PUBLISHED_DISABLED`, `REVOKED`'
  );
  const result = validateAggregateStates(mutated, 'Release', releaseDiagram);
  record('N9', 'release state disagreement', !result.ok, result.detail);
}

// N10 — adoption state disagreement.
{
  const mutated = stateDoc.replace(
    /^Adoption states \(2\):.*$/m,
    'Adoption states (2): `DISABLED`, `ENABLED`, `ARCHIVED`'
  );
  const result = validateAggregateStates(mutated, 'Adoption', adoptionDiagram);
  record('N10', 'adoption state disagreement', !result.ok, result.detail);
}

const summary = {
  generatedAt: new Date().toISOString(),
  results,
  passed: results.filter(result => result.detected).length,
  failed: results.filter(result => !result.detected).length,
  ok: results.every(result => result.detected)
};
const target = process.argv[2];
if (target) writeFileSync(resolve(root, target), JSON.stringify(summary, null, 2) + '\n');
else process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
if (!summary.ok) process.exitCode = 1;
