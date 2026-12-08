import { z } from 'zod';

const id = z.string().regex(/^[a-z][a-z0-9.-]*$/);
const version = z.string().regex(/^\d+\.\d+\.\d+$/);
export const manifestSchema = z.strictObject({
  id, ownerDomain: id, version, contractVersion: z.literal(1), minKernelContract: z.literal(1),
  executionKind: z.literal('trusted-bundled'),
  provides: z.array(id).min(1),
  requires: z.array(z.strictObject({ capability: id, contractVersion: z.literal(1), semantics: z.string().min(1) })),
  dependencies: z.array(z.strictObject({ module: id, range: z.string().min(1) })),
  reads: z.array(id), writes: z.array(id),
  networkEgress: z.array(z.string()), secrets: z.array(z.string()), subprocesses: z.boolean(),
  maxExecutionMs: z.number().int().positive().max(1000),
  requiredSuites: z.array(z.string().min(1)).min(1),
  schemaRange: z.tuple([z.number().int().positive(), z.number().int().positive()]),
  releasePolicy: z.literal('human-reviewed-local-only'),
  rollback: z.strictObject({ previousVersion: version.nullable(), dataStrategy: z.literal('retain-entry-snapshots') })
});
export type Manifest = z.infer<typeof manifestSchema>;
export interface Operation { input: z.ZodType; output: z.ZodType; contractVersion: 1; semantics: string }
export type Contracts = Record<string, Operation>;
export interface Context { readonly workspaceId: string }
export interface Broker { call(capability: string, input: unknown): Promise<unknown> }
export type Handler = (input: unknown, context: Context, broker: Broker) => unknown | Promise<unknown>;
export interface ModuleDefinition { manifest: Manifest; handlers: Record<string, Handler> }
export interface ModulePolicy { ownerDomain: string; provides: readonly string[]; reads: readonly string[]; writes: readonly string[]; versions: readonly string[] }
export type Policy = Readonly<Record<string, ModulePolicy>>;
export function fail(message: string): never { throw new Error(message); }
