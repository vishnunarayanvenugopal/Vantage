// Shared types for the AR0.1 inventory and consistency tooling.
export interface ModuleManifest {
  id: string;
  version: string;
  provides: string[];
  requires: { capability: string; contractVersion: number; semantics: string }[];
  dependencies: { module: string; range: string }[];
  reads: string[];
  writes: string[];
  networkEgress: string[];
  secrets: string[];
  subprocesses: boolean;
}

export interface SourceInventory {
  generatedFrom: string;
  policy: { image: string; uids: Record<string, number>; version: string };
  protectedSuite: { requests: number; kilograms: number; version: string };
  modules: ModuleManifest[];
  contracts: { count: number; byModule: Record<string, number>; ids: Record<string, string[]> };
  catalogue: {
    id: string;
    layer: string;
    effect: string;
    inputTypes: Record<string, string>;
    inputUnits: Record<string, string>;
    outputType: string;
    unit?: string;
    bounds?: string;
  }[];
  worker: { claimStatuses: string[]; lock: string; concurrency: string };
}

export interface InventoryModule {
  id: string;
  version: string;
  provides: string[];
  requires: string[];
  dependencies: { module: string; range: string }[];
  reads: string[];
}

export interface CorrectedInventory {
  meta: { phase: string; moduleCount: number; catalogueCount: number; registeredContractCount: number };
  policy: { image: string; uids: Record<string, number> };
  modules: InventoryModule[];
  worker: { concurrency: string; lock: string; claimStatuses: string[] };
  contracts: { count: number };
}

export interface CapabilityRecord {
  id: string;
  mechanism: string;
  inputContract?: { kind: string; requiresRawTransactions?: boolean; shape?: string };
  notes?: string;
}

export interface CapabilityConsistency {
  capabilities: CapabilityRecord[];
}

export interface CaseRecord {
  id: string;
  classification: string;
  evidencePaths: string[];
}

export interface CaseFile {
  meta: { totals: Record<string, number>; totalComputation: string };
  cases: CaseRecord[];
}
