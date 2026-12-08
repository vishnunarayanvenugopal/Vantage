import { z } from 'zod';
import { canonicalJson, sha256 } from './envelope.js';

// Strict internal tool registration. A tool must declare its schemas, owner,
// allowed callers, policy grants, network/secret/subprocess posture, time limit,
// idempotency semantics, budget and evidence obligations. The runner fails
// closed on any undeclared or invalid request.

export const toolMetadataSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9.-]*$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  owner: z.string().min(1),
  allowedCapabilities: z.array(z.string().min(1)),
  policyGrants: z.array(z.string().min(1)),
  networkEgress: z.array(z.string().min(1)),
  secrets: z.array(z.string().min(1)),
  subprocess: z.boolean(),
  maxExecutionMs: z.number().int().positive().max(60_000),
  idempotency: z.enum(['pure', 'idempotent', 'at-most-once']),
  budget: z.number().int().positive(),
  evidenceObligations: z.array(z.string().min(1))
});

export type ToolMetadata = z.infer<typeof toolMetadataSchema>;

export interface ToolRegistration {
  metadata: ToolMetadata;
  inputSchema: z.ZodType<unknown>;
  outputSchema: z.ZodType<unknown>;
  run: (input: unknown) => Promise<unknown>;
}

export function toolRegistrationDigest(tool: ToolRegistration): string {
  return sha256(canonicalJson(toolMetadataSchema.parse(tool.metadata)));
}

export class ToolRegistry {
  readonly #tools = new Map<string, ToolRegistration>();

  register(tool: ToolRegistration): void {
    const metadata = toolMetadataSchema.parse(tool.metadata);
    const key = `${metadata.id}@${metadata.version}`;
    if (this.#tools.has(key)) throw new Error(`tool already registered: ${key}`);
    this.#tools.set(key, { ...tool, metadata });
  }

  get(id: string, version: string): ToolRegistration | undefined {
    return this.#tools.get(`${id}@${version}`);
  }

  list(): ToolRegistration[] {
    return [...this.#tools.values()];
  }

  digest(): string {
    const metadata = this.list()
      .map((tool) => toolMetadataSchema.parse(tool.metadata))
      .sort((left, right) => `${left.id}@${left.version}`.localeCompare(`${right.id}@${right.version}`));
    return sha256(canonicalJson(metadata));
  }
}

export interface ToolRunRequest {
  id: string;
  version: string;
  input: unknown;
  actor: string;
  budget?: number;
}

export interface ToolRunResult {
  output: unknown;
  registrationDigest: string;
  inputDigest: string;
  outputDigest: string;
  durationMs: number;
}

export async function runTool(
  registry: ToolRegistry,
  request: ToolRunRequest
): Promise<ToolRunResult> {
  const tool = registry.get(request.id, request.version);
  if (!tool) throw new Error(`unregistered tool: ${request.id}@${request.version}`);
  if (!tool.metadata.allowedCapabilities.includes(request.actor)) {
    throw new Error(`actor ${request.actor} not allowed to call ${request.id}@${request.version}`);
  }
  if (tool.metadata.networkEgress.length > 0) {
    throw new Error('network egress not permitted in AR1A');
  }
  if (tool.metadata.secrets.length > 0) throw new Error('secrets not permitted in AR1A');
  if (tool.metadata.subprocess) throw new Error('subprocess not permitted in AR1A');
  const budget = request.budget ?? tool.metadata.budget;
  if (budget <= 0) throw new Error('tool budget exhausted');
  const input = tool.inputSchema.parse(request.input);
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`tool timeout after ${tool.metadata.maxExecutionMs}ms`)),
      tool.metadata.maxExecutionMs
    );
  });
  try {
    const output = await Promise.race([tool.run(input), timeout]);
    const parsed = tool.outputSchema.parse(output);
    return {
      output: parsed,
      registrationDigest: toolRegistrationDigest(tool),
      inputDigest: sha256(canonicalJson(input)),
      outputDigest: sha256(canonicalJson(parsed)),
      durationMs: Date.now() - started
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
