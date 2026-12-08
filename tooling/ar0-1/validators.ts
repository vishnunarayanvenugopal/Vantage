// Shared validators for AR0.1 consistency and negative checks.
// Both the positive consistency checker and the negative checker call these
// functions, so the rules cannot drift between the two implementations.
import type { ModuleManifest } from './types.js';

export interface ValidationResult {
  ok: boolean;
  detail: string;
}

export interface InventoryModule {
  id: string;
  provides: string[];
  requires: string[];
  dependencies: { module: string; range: string }[];
  reads: string[];
}

export interface ContractInventory {
  count: number;
  byModule: Record<string, number>;
  ids?: Record<string, string[]>;
}

export interface InventoryDocument {
  policy: { image?: string };
  modules: InventoryModule[];
  contracts: ContractInventory;
  worker: { concurrency: string };
  capabilityCatalogue: { capabilities: { id: string }[] };
}

export interface CasesDocument {
  meta: { totals: Record<string, number> };
  cases: { classification: string; evidencePaths?: string[] }[];
}

const sorted = (values: string[]): string => JSON.stringify([...values].sort());

export function validatePolicyDigest(inventory: { policy?: { image?: string } }, policy: { image: string }): ValidationResult {
  const actual = inventory.policy?.image;
  return {
    ok: actual === policy.image,
    detail: actual === policy.image ? `policy image matches ${policy.image}` : `policy image differs: inventory=${actual} policy=${policy.image}`
  };
}

export function validateModuleFacts(inventory: InventoryModule[], source: ModuleManifest[]): ValidationResult {
  const sourceById = new Map(source.map(m => [m.id, m]));
  const inventoryById = new Map(inventory.map(m => [m.id, m]));
  const mismatches: string[] = [];
  for (const [id, sourceModule] of sourceById) {
    const inventoryModule = inventoryById.get(id);
    if (!inventoryModule) { mismatches.push(`${id}: missing from inventory`); continue; }
    if (sorted(inventoryModule.provides) !== sorted(sourceModule.provides)) mismatches.push(`${id}: provides`);
    if (sorted(inventoryModule.requires) !== sorted(sourceModule.requires.map(r => r.capability))) mismatches.push(`${id}: requires`);
    if (sorted(inventoryModule.dependencies.map(d => d.module)) !== sorted(sourceModule.dependencies.map(d => d.module))) mismatches.push(`${id}: dependencies`);
    if (sorted(inventoryModule.reads) !== sorted(sourceModule.reads)) mismatches.push(`${id}: reads`);
  }
  if (inventoryById.size !== sourceById.size) mismatches.push(`module count differs: inventory=${inventoryById.size} source=${sourceById.size}`);
  return {
    ok: mismatches.length === 0,
    detail: mismatches.length === 0 ? `all ${sourceById.size} module manifests match source` : mismatches.join('; ')
  };
}

export function validateContractIds(inventory: ContractInventory, source: ContractInventory): ValidationResult {
  const problems: string[] = [];
  if (inventory.count !== source.count) problems.push(`total count: inventory=${inventory.count} source=${source.count}`);
  const inventoryModules = Object.keys(inventory.byModule).sort();
  const sourceModules = Object.keys(source.byModule).sort();
  if (JSON.stringify(inventoryModules) !== JSON.stringify(sourceModules)) {
    problems.push(`module keys differ: inventory=${inventoryModules.join(',')} source=${sourceModules.join(',')}`);
  }
  for (const module of sourceModules) {
    if (inventory.byModule[module] !== source.byModule[module]) {
      problems.push(`${module} count: inventory=${inventory.byModule[module]} source=${source.byModule[module]}`);
    }
  }
  if (inventory.ids && source.ids) {
    for (const module of sourceModules) {
      const inventoryIds = inventory.ids[module] ?? [];
      const sourceIds = source.ids[module] ?? [];
      if (sorted(inventoryIds) !== sorted(sourceIds)) {
        problems.push(`${module} ids differ: inventory=${inventoryIds.length} source=${sourceIds.length}`);
      }
    }
  } else {
    problems.push('inventory does not declare contract ids');
  }
  return {
    ok: problems.length === 0,
    detail: problems.length === 0
      ? `contract ids and counts match source: ${source.count} contracts across ${sourceModules.length} modules`
      : problems.join('; ')
  };
}

const STATE_NAMES = new Set(['RECEIVED','QUEUED','PLANNING','BUILDING','VERIFYING','REVIEW_READY','NEEDS_REVIEW','CLARIFY','FAILED','CANCELLED','AWAITING_REVIEW','APPROVED','DECLINED','PUBLISHED_DISABLED','DISABLED','ENABLED','LEGACY_PREVIEW_READY','PREVIEW_READY']);

export function stateTokens(text: string): Set<string> {
  return new Set((text.match(/[A-Z][A-Z_]{2,}/g) ?? []).filter(token => STATE_NAMES.has(token)));
}

export function validateStateTokens(doc: string, diagrams: string[]): ValidationResult {
  const docStates = stateTokens(doc);
  const diagramStates = new Set(diagrams.flatMap(diagram => [...stateTokens(diagram)]));
  const missing = [...diagramStates].filter(state => !docStates.has(state));
  const extra = [...docStates].filter(state => !diagramStates.has(state));
  return {
    ok: missing.length === 0 && extra.length === 0,
    detail: missing.length === 0 && extra.length === 0 ? `state tokens match across ${diagrams.length + 1} documents` : `missing=${missing.join(',') || 'none'} extra=${extra.join(',') || 'none'}`
  };
}

export function validateCaseTotals(cases: CasesDocument): ValidationResult {
  const computed: Record<string, number> = {};
  for (const record of cases.cases) computed[record.classification] = (computed[record.classification] ?? 0) + 1;
  const declared = cases.meta.totals;
  const keys = new Set([...Object.keys(computed), ...Object.keys(declared)]);
  const mismatches = [...keys].filter(key => computed[key] !== declared[key]);
  return {
    ok: mismatches.length === 0,
    detail: mismatches.length === 0 ? `case totals match ${JSON.stringify(computed)}` : `case totals differ: computed=${JSON.stringify(computed)} declared=${JSON.stringify(declared)}`
  };
}

export function validateMigration(markdown: string): ValidationResult {
  const rows = markdown.split('\n').filter(line => line.startsWith('|'));
  const cells = rows.map(row => row.split('|').map(cell => cell.trim().replace(/`/g, '')));
  const previewBad = cells.some(cell => cell[1] === 'PREVIEW_READY' && cell[2] === 'REVIEW_READY');
  const buildingBad = cells.some(cell => cell[1] === 'BUILDING' && cell[2] === 'PLANNING');
  const alias = /workspace[^\n]*maps to owner/i.test(markdown) ||
    cells.some(cell => cell[1] === 'evolution_acks.workspace' && cell[2] === 'agent_legacy_acks.owner');
  const ok = !previewBad && !buildingBad && !alias;
  return {
    ok,
    detail: ok ? 'migration preserves PREVIEW_READY and BUILDING and does not alias workspace to owner' : `previewBad=${previewBad} buildingBad=${buildingBad} alias=${alias}`
  };
}

export function validateCapabilityInputs(consistency: string, financeContracts: string): ValidationResult {
  let doc: { capabilities?: { id: string; inputContract?: { requiresRawTransactions?: boolean; shape?: string } }[] };
  try {
    doc = JSON.parse(consistency) as typeof doc;
  } catch {
    return { ok: false, detail: 'capability-consistency.json is not valid JSON' };
  }
  const capability = doc.capabilities?.find(entry => entry.id === 'finance.spend.by-category');
  const sourceRequiresTransactions = /seriesInput\s*=\s*z\.strictObject\(\{\s*transactions:/.test(financeContracts);
  const declaresRaw = capability?.inputContract?.requiresRawTransactions === true;
  const shapeHasTransactions = typeof capability?.inputContract?.shape === 'string' && capability.inputContract.shape.includes('transactions');
  const problems: string[] = [];
  if (!sourceRequiresTransactions) problems.push('source seriesInput does not require transactions');
  if (!capability) problems.push('finance.spend.by-category missing from capability-consistency.json');
  if (!declaresRaw) problems.push('by-category does not declare requiresRawTransactions');
  if (!shapeHasTransactions) problems.push('by-category input shape does not mention transactions');
  return {
    ok: problems.length === 0,
    detail: problems.length === 0 ? 'by-category declares the raw-transaction input and the source confirms it' : problems.join('; ')
  };
}

// Extract the backticked state names from a prose declaration such as
// "Job states (10): `RECEIVED`, ...". Used to compare each aggregate against its
// own diagram, so legacy compatibility notes cannot leak into the comparison.
export function declaredStates(markdown: string, label: string): string[] {
  const line = markdown.split('\n').find(candidate => candidate.startsWith(`${label} states (`));
  if (!line) return [];
  return [...line.matchAll(/`([A-Z][A-Z_]{2,})`/g)].map(match => match[1]!);
}

// Compare one aggregate's declared states against its own diagram only.
export function validateAggregateStates(markdown: string, label: string, diagram: string): ValidationResult {
  const declared = declaredStates(markdown, label);
  const diagramStates = [...stateTokens(diagram)];
  const missing = declared.filter(state => !diagramStates.includes(state));
  const extra = diagramStates.filter(state => !declared.includes(state));
  const ok = declared.length > 0 && missing.length === 0 && extra.length === 0;
  return {
    ok,
    detail: ok
      ? `${label}: ${declared.length} states match the diagram`
      : `${label}: declared=${declared.length} diagram=${diagramStates.length} missing=${missing.join(',') || 'none'} extra=${extra.join(',') || 'none'}`
  };
}

export function validateConcurrency(worker: { concurrency: string }): ValidationResult {
  const text = worker.concurrency;
  const claimsPerJob = text.includes('per-job') || text.includes('per job');
  const claimsNoGlobal = text.includes('no global') || text.includes('does not enforce');
  const ok = claimsPerJob && claimsNoGlobal;
  return {
    ok,
    detail: ok ? 'worker concurrency describes per-job locking and no global enforcement' : `perJob=${claimsPerJob} noGlobal=${claimsNoGlobal}`
  };
}
