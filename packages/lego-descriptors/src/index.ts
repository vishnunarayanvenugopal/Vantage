import { z } from 'zod';

// Phase 2A governance normalisation.
//
// One common, read-only descriptor format for every non-kernel building block:
// data, action, ui, backend and composite. This module is application-internal.
// It does not add a kernel capability, permission or route. The public kernel
// contract delta (layout/page capability ownership) is proposed separately and
// requires human approval before implementation.

export const descriptorKinds = ['data', 'action', 'ui', 'backend', 'composite'] as const;
export type DescriptorKind = (typeof descriptorKinds)[number];

const idSchema = z
  .string()
  .min(3)
  .max(96)
  .regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/, 'expected lower-case dotted id');
const versionSchema = z.string().regex(/^\d+\.\d+\.\d+$/, 'expected semantic version');
const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/, 'expected sha256 digest');
const schemaRefSchema = z.string().min(3).max(96).regex(/^[A-Za-z][A-Za-z0-9.-]*\.v\d+$/);
const unitSchema = z.string().min(1).max(48);

export const descriptorInterfaceSchema = z.strictObject({
  inputs: z
    .array(
      z.strictObject({
        name: idSchema,
        schema: schemaRefSchema,
        unit: unitSchema.nullable(),
        semantics: z.string().min(3).max(300)
      })
    )
    .max(16),
  outputs: z
    .array(
      z.strictObject({
        name: idSchema,
        schema: schemaRefSchema,
        unit: unitSchema.nullable(),
        semantics: z.string().min(3).max(300)
      })
    )
    .max(16),
  semanticsVersion: versionSchema,
  dependencies: z
    .array(
      z.strictObject({
        id: idSchema,
        range: z.string().min(1).max(32)
      })
    )
    .max(16)
});

export const descriptorEffectsSchema = z.strictObject({
  reads: z.array(idSchema).max(32),
  writes: z.array(idSchema).max(32),
  egress: z.array(z.string().min(1).max(200)).max(0),
  secrets: z.array(z.string().min(1).max(120)).max(0),
  subprocesses: z.literal(false),
  sideEffects: z.array(z.string().min(1).max(120)).max(16)
});

export const descriptorDataSchema = z.strictObject({
  classification: z.enum(['synthetic', 'personal', 'public']),
  ownerScope: z.enum(['workspace', 'account', 'none']),
  provenance: z.string().min(1).max(120),
  retention: z.enum(['ephemeral', 'session', 'persistent']),
  freshness: z.enum(['on-request', 'cached', 'streamed'])
});

export const descriptorRuntimeSchema = z.strictObject({
  timeoutMs: z.number().int().positive().max(120_000),
  memoryMb: z.number().int().positive().max(512),
  cpuMs: z.number().int().positive().max(120_000),
  requestBudget: z.number().int().positive().max(10_000),
  idempotency: z.enum(['pure', 'idempotent', 'non-idempotent'])
});

export const descriptorUiSchema = z.strictObject({
  rendererContract: z.string().min(3).max(96),
  fieldTypes: z.array(z.enum(['date', 'number', 'string', 'boolean', 'currency', 'enum'])).max(16),
  events: z.array(z.string().min(1).max(64)).max(16),
  responsive: z.strictObject({
    mobile: z.literal(375),
    desktop: z.literal(1440)
  }),
  accessibility: z.array(z.string().min(1).max(160)).max(16),
  protectedAreaAccess: z.literal(false)
});

export const descriptorVerificationSchema = z.strictObject({
  protectedSuites: z.array(z.string().min(1).max(120)).min(1).max(16),
  negativeCases: z.array(z.string().min(1).max(120)).min(1).max(24),
  reconciliation: z.array(z.string().min(1).max(120)).min(1).max(16),
  evidenceRequirements: z.array(z.string().min(1).max(120)).min(1).max(16)
});

export const descriptorGovernanceSchema = z.strictObject({
  author: z.string().min(1).max(64),
  reviewer: z.string().min(1).max(64),
  approvalRequirements: z.array(z.string().min(1).max(120)).min(1).max(16),
  rollbackTarget: z.string().min(1).max(96).nullable(),
  publicationDefault: z.literal('off')
});

export const actionBindingSchema = z.strictObject({
  capability: z.string().min(3).max(96),
  inputSchema: schemaRefSchema,
  outputSchema: schemaRefSchema,
  effect: z.enum(['read', 'write'])
});

export const compositeNodeSchema = z.strictObject({
  id: idSchema,
  kind: z.enum(descriptorKinds),
  descriptor: idSchema,
  version: versionSchema
});

export const compositeEdgeSchema = z.strictObject({
  from: idSchema,
  to: idSchema,
  fromPort: idSchema,
  toPort: idSchema,
  unit: unitSchema,
  semantics: z.string().min(3).max(160)
});

export const compositeSchema = z.strictObject({
  nodes: z.array(compositeNodeSchema).min(2).max(32),
  edges: z.array(compositeEdgeSchema).max(64),
  snapshot: z.string().min(1).max(96),
  rollback: z.string().min(1).max(96)
});

export const descriptorSchema = z
  .strictObject({
    identity: z.strictObject({
      id: idSchema,
      kind: z.enum(descriptorKinds),
      version: versionSchema,
      owner: z.string().min(1).max(64),
      artifactDigest: digestSchema.nullable()
    }),
    interfaces: descriptorInterfaceSchema,
    effects: descriptorEffectsSchema,
    data: descriptorDataSchema,
    runtime: descriptorRuntimeSchema,
    ui: descriptorUiSchema.optional(),
    action: actionBindingSchema.optional(),
    composite: compositeSchema.optional(),
    verification: descriptorVerificationSchema,
    governance: descriptorGovernanceSchema
  })
  .superRefine((descriptor, ctx) => {
    if (descriptor.identity.kind === 'ui' && !descriptor.ui) {
      ctx.addIssue({ code: 'custom', path: ['ui'], message: 'ui descriptor requires a ui contract' });
    }
    if (descriptor.identity.kind === 'action' && !descriptor.action) {
      ctx.addIssue({ code: 'custom', path: ['action'], message: 'action descriptor requires a capability binding' });
    }
    if (descriptor.identity.kind === 'composite' && !descriptor.composite) {
      ctx.addIssue({ code: 'custom', path: ['composite'], message: 'composite descriptor requires a DAG' });
    }
    if (descriptor.identity.kind !== 'ui' && descriptor.ui) {
      ctx.addIssue({ code: 'custom', path: ['ui'], message: 'only ui descriptors may declare a ui contract' });
    }
    if (descriptor.identity.kind !== 'action' && descriptor.action) {
      ctx.addIssue({ code: 'custom', path: ['action'], message: 'only action descriptors may declare a capability binding' });
    }
    if (descriptor.identity.kind !== 'composite' && descriptor.composite) {
      ctx.addIssue({ code: 'custom', path: ['composite'], message: 'only composite descriptors may declare a DAG' });
    }
    if (descriptor.governance.publicationDefault !== 'off') {
      ctx.addIssue({ code: 'custom', path: ['governance', 'publicationDefault'], message: 'publication must default off' });
    }
    if (descriptor.ui && descriptor.ui.protectedAreaAccess !== false) {
      ctx.addIssue({ code: 'custom', path: ['ui', 'protectedAreaAccess'], message: 'protected area access must be false' });
    }
  });

export type LegoDescriptor = z.infer<typeof descriptorSchema>;
export type CompositeDescriptor = z.infer<typeof compositeSchema>;
export type ActionBinding = z.infer<typeof actionBindingSchema>;

export function descriptorRef(descriptor: Pick<LegoDescriptor, 'identity'>): string {
  return `${descriptor.identity.id}@${descriptor.identity.version}`;
}

export function descriptorKindOf(descriptor: Pick<LegoDescriptor, 'identity'>): DescriptorKind {
  return descriptor.identity.kind;
}

// Validate a whole catalogue. Rejects duplicate refs, unsafe defaults and
// action bindings that do not point at a declared capability contract.
export function validateDescriptorSet(
  descriptors: readonly LegoDescriptor[],
  capabilities: readonly string[]
): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const descriptor of descriptors) {
    const parsed = descriptorSchema.safeParse(descriptor);
    if (!parsed.success) {
      errors.push(`${descriptor.identity?.id ?? 'unknown'}: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`);
      continue;
    }
    const ref = descriptorRef(descriptor);
    if (seen.has(ref)) errors.push(`duplicate descriptor ref: ${ref}`);
    seen.add(ref);
    if (descriptor.effects.egress.length) errors.push(`${ref}: network egress is not allowed`);
    if (descriptor.effects.secrets.length) errors.push(`${ref}: secret access is not allowed`);
    if (descriptor.effects.subprocesses) errors.push(`${ref}: subprocesses are not allowed`);
    if (descriptor.action && !capabilities.includes(descriptor.action.capability)) {
      errors.push(`${ref}: action binding points at unknown capability ${descriptor.action.capability}`);
    }
    if (descriptor.composite) {
      const nodeIds = new Set(descriptor.composite.nodes.map((node) => node.id));
      if (nodeIds.size !== descriptor.composite.nodes.length) errors.push(`${ref}: duplicate composite node id`);
      for (const edge of descriptor.composite.edges) {
        if (!nodeIds.has(edge.from)) errors.push(`${ref}: edge source ${edge.from} is not a node`);
        if (!nodeIds.has(edge.to)) errors.push(`${ref}: edge target ${edge.to} is not a node`);
        if (edge.from === edge.to) errors.push(`${ref}: edge ${edge.from} -> ${edge.to} is a self-loop`);
      }
      if (hasCycle(descriptor.composite)) errors.push(`${ref}: composite contains a cycle`);
    }
  }
  return errors;
}

export function hasCycle(composite: CompositeDescriptor): boolean {
  const adjacency = new Map<string, string[]>();
  for (const node of composite.nodes) adjacency.set(node.id, []);
  for (const edge of composite.edges) adjacency.get(edge.from)?.push(edge.to);
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (node: string): boolean => {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    for (const next of adjacency.get(node) ?? []) if (visit(next)) return true;
    visiting.delete(node);
    visited.add(node);
    return false;
  };
  return composite.nodes.some((node) => visit(node.id));
}

// Convert AR1A-style tool metadata into the same descriptor format without
// importing the AR1A execution runtime. This is the shared format bridge; the
// execution runtimes remain separate.
export interface ToolMetadataLike {
  id: string;
  version: string;
  owner: string;
  allowedCapabilities: readonly string[];
  networkEgress: readonly string[];
  secrets: readonly string[];
  subprocesses: boolean;
  maxExecutionMs: number;
}

export function toolMetadataToDescriptor(metadata: ToolMetadataLike): LegoDescriptor {
  return descriptorSchema.parse({
    identity: {
      id: metadata.id,
      kind: 'backend',
      version: metadata.version,
      owner: metadata.owner,
      artifactDigest: null
    },
    interfaces: {
      inputs: [],
      outputs: [],
      semanticsVersion: '1.0.0',
      dependencies: []
    },
    effects: {
      reads: [],
      writes: [],
      egress: [...metadata.networkEgress],
      secrets: [...metadata.secrets],
      subprocesses: false,
      sideEffects: []
    },
    data: {
      classification: 'synthetic',
      ownerScope: 'workspace',
      provenance: 'ar1a-tool-registration',
      retention: 'ephemeral',
      freshness: 'on-request'
    },
    runtime: {
      timeoutMs: metadata.maxExecutionMs,
      memoryMb: 64,
      cpuMs: metadata.maxExecutionMs,
      requestBudget: 1,
      idempotency: 'pure'
    },
    verification: {
      protectedSuites: ['ar1a-tool-registration'],
      negativeCases: ['unregistered-tool'],
      reconciliation: ['registration-digest'],
      evidenceRequirements: ['signed-manifest']
    },
    governance: {
      author: 'ar1a',
      reviewer: 'human',
      approvalRequirements: ['human-review'],
      rollbackTarget: null,
      publicationDefault: 'off'
    }
  });
}
