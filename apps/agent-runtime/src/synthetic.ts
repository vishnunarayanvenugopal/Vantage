import { z } from 'zod';
import { digestSchema } from './contracts.js';
import { canonicalJson, sha256 } from './envelope.js';
import type { Envelope } from './contracts.js';
import { ToolRegistry, runTool, type ToolRunResult } from './tools.js';

// The synthetic reference scenario. This module is safe for the planner/builder
// worker: it does not create keys, sign manifests or expose a signer. Signing
// belongs to the separate verifier process.

export const SYNTHETIC_REQUEST = 'Create a synthetic greeting artifact for the AR1A runtime.';

export const AR1A_POLICY = {
  version: 'ar1a-1',
  activeJobs: 1,
  allowedTools: ['synthetic.greeting@1.0.0'],
  networkEgress: [],
  secrets: [],
  subprocess: false,
  publication: 'absent',
  releasePolicy: 'human-reviewed-local-only'
} as const;

export const AR1A_VERIFIER_SUITE = {
  version: 'ar1a-1',
  checks: [
    'recompute envelope, plan, artifact, tool, policy, suite, environment and observation digests',
    'validate the artifact against the registered tool output schema',
    'bind the manifest to the job, envelope, source, plan, artifact, tool registration, policy, verifier suite, environment and observation',
    'require synthetic/local scope and absent publication',
    'bound evidence lifetime and refuse an expired request'
  ]
} as const;

export const MAX_EVIDENCE_LIFETIME_MS = 60_000;

export const syntheticPlanSchema = z.strictObject({
  toolId: z.literal('synthetic.greeting'),
  toolVersion: z.literal('1.0.0'),
  input: z.strictObject({ name: z.string().min(1).max(64) }),
  rationale: z.string().min(1).max(200)
});

export type SyntheticPlan = z.infer<typeof syntheticPlanSchema>;

export const syntheticObservationSchema = z.strictObject({
  plan: syntheticPlanSchema,
  run: z.strictObject({
    inputDigest: digestSchema,
    outputDigest: digestSchema,
    registrationDigest: digestSchema,
    durationMs: z.number().int().nonnegative()
  })
});

export type SyntheticObservation = z.infer<typeof syntheticObservationSchema>;

export function syntheticToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register({
    metadata: {
      id: 'synthetic.greeting',
      version: '1.0.0',
      owner: 'ar1a-synthetic',
      allowedCapabilities: ['planner', 'builder'],
      policyGrants: [],
      networkEgress: [],
      secrets: [],
      subprocess: false,
      maxExecutionMs: 1000,
      idempotency: 'pure',
      budget: 1,
      evidenceObligations: ['output', 'registration']
    },
    inputSchema: z.strictObject({ name: z.string().min(1).max(64) }),
    outputSchema: z.strictObject({
      greeting: z.string().min(1),
      tool: z.literal('synthetic.greeting@1.0.0')
    }),
    run: async (input) => {
      const { name } = input as { name: string };
      return { greeting: `Hello, ${name}.`, tool: 'synthetic.greeting@1.0.0' };
    }
  });
  return registry;
}

export function ar1aSourceDigest(): string {
  const registry = syntheticToolRegistry();
  return sha256(
    canonicalJson({
      request: SYNTHETIC_REQUEST,
      tools: registry.list().map((tool) => tool.metadata),
      policy: AR1A_POLICY,
      suite: AR1A_VERIFIER_SUITE
    })
  );
}

export function planSyntheticJob(envelope: Envelope): SyntheticPlan {
  if (envelope.request.trim() !== SYNTHETIC_REQUEST) {
    throw new Error('request is not the bounded synthetic AR1A request');
  }
  return syntheticPlanSchema.parse({
    toolId: 'synthetic.greeting',
    toolVersion: '1.0.0',
    input: { name: 'AR1A' },
    rationale: 'bounded synthetic greeting for the AR1A railway'
  });
}

export interface SyntheticBuild {
  output: unknown;
  run: ToolRunResult;
}

export async function buildSyntheticArtifact(
  plan: SyntheticPlan,
  registry: ToolRegistry
): Promise<SyntheticBuild> {
  const run = await runTool(registry, {
    id: plan.toolId,
    version: plan.toolVersion,
    input: plan.input,
    actor: 'builder'
  });
  return { output: run.output, run };
}

export function ar1aPolicyDigest(): string {
  return sha256(canonicalJson(AR1A_POLICY));
}

export function ar1aVerifierSuiteDigest(): string {
  return sha256(canonicalJson(AR1A_VERIFIER_SUITE));
}

export function ar1aEnvironmentDigest(workerId: string): string {
  return sha256(
    canonicalJson({
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      workerId,
      policy: AR1A_POLICY.version
    })
  );
}
