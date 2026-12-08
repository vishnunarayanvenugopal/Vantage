import { createHash, randomUUID } from 'node:crypto';
import {
  envelopeSchema,
  type Envelope,
  type ClientRequest,
  clientRequestSchema,
  ACTORS,
  type Actor
} from './contracts.js';

// Stable JSON: object keys are sorted recursively, arrays keep their order.
// This makes digests reproducible across Node versions and object insertion
// order. Dates are normalized to ISO strings. Undefined object properties are
// omitted, matching JSON.stringify behaviour.
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sortValue);
  const object = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(object).sort()) {
    const entry = object[key];
    if (entry !== undefined) sorted[key] = sortValue(entry);
  }
  return sorted;
}

export function sha256(value: string | Buffer): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

export function requestDigest(request: string): string {
  return sha256(canonicalJson({ request }));
}

export function envelopeDigest(envelope: Envelope): string {
  return sha256(canonicalJson(envelope));
}

export function buildEnvelope(input: {
  workspace: string;
  owner: string;
  request: string;
  idempotencyKey: string;
  sourceDigest: string;
  now?: Date;
  jobId?: string;
}): Envelope {
  const createdAt = (input.now ?? new Date()).toISOString();
  return envelopeSchema.parse({
    envelopeVersion: 1,
    jobId: input.jobId ?? randomUUID(),
    workspace: input.workspace,
    owner: input.owner,
    request: input.request,
    idempotencyKey: input.idempotencyKey,
    requestDigest: requestDigest(input.request),
    sourceDigest: input.sourceDigest,
    createdAt
  });
}

export function parseEnvelope(value: unknown): Envelope {
  return envelopeSchema.parse(value);
}

// Explicit rejection of caller-supplied identity/authority fields. The strict
// schema already rejects unknown keys; this helper gives a clearer error and
// covers callers that bypass the schema.
export const FORBIDDEN_CLIENT_FIELDS = [
  'status',
  'actor',
  'workspace',
  'owner',
  'allowedCapabilities',
  'budget',
  'approval',
  'evidenceResult',
  'jobId',
  'requestDigest',
  'sourceDigest',
  'createdAt'
] as const;

export function rejectForbiddenClientFields(input: unknown): void {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return;
  const record = input as Record<string, unknown>;
  for (const field of FORBIDDEN_CLIENT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(record, field)) {
      throw new Error(`forbidden client field: ${field}`);
    }
  }
}

export function parseClientRequest(input: unknown): ClientRequest {
  rejectForbiddenClientFields(input);
  return clientRequestSchema.parse(input);
}

export function isActor(value: string): value is Actor {
  return (ACTORS as readonly string[]).includes(value);
}
