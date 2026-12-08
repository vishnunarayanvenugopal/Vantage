export interface SandboxPolicy {
  version: string; image: string; uids: { builder: number; candidate: number; verifier: number };
  memoryBytes: number; nanoCpus: number; pidsLimit: number; wallTimeoutMs: number; outputLimitBytes: number; scratchBytes: number;
  allowedChanges: string[]; approvedManifest: Record<string, unknown>; evidenceLifetimeMs: number; releasePolicy: string;
}
export interface RunResult {
  role: string; exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; outputExceeded: boolean;
  oomKilled: boolean; signal: string | null; durationMs: number; inspect: Record<string, unknown>;
}
export interface Observation { name: string; input: unknown; run: RunResult }
export interface EvidencePayload {
  candidateDigest: string; protectedSuiteDigest: string; policyDigest: string; verifierDigest: string;
  environmentDigest: string; observationsDigest: string; manifestDigest: string; changedFiles: string[];
  result: 'PASS' | 'REJECT'; checks: { name: string; passed: boolean; detail?: string }[];
  violations: string[]; createdAt: number; expiresAt: number; runnerId: string;
}
export interface Envelope { payload: EvidencePayload; signature: string }
