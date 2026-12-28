import type { Capability, CapabilityPool, Constraint, SandboxGrant, SandboxGrantEntry, SandboxMode } from '@life-os/voyage-contracts';

/**
 * Policy compiler. Pure: no I/O, no clock, no randomness. The caller passes `issuedAt`.
 *
 * Strict narrowing: a grant can only ever be as wide as the narrowest of
 * team ceiling, project ceiling and what was requested.
 *   - a capability must sit in BOTH pools,
 *   - allow-lists are intersected (exact match, so a wider request is dropped, never widened),
 *   - deny-lists are unioned (a deny at any level stays in force),
 *   - ttlSec and maxUses are clamped to the smallest defined value.
 */

export interface RequestedEntry {
  /** The full capability record. Its `risk` decides what read_only refuses. */
  capability: Capability;
  constraint?: Constraint;
}

export interface CompileInput {
  grantId: string;
  workId: string;
  teamPool: CapabilityPool;
  projectPool: CapabilityPool;
  requestedEntries: RequestedEntry[];
  sandboxMode: SandboxMode;
  issuedAt: string;
}

export type CompileResult = { ok: true; grant: SandboxGrant } | { ok: false; reason: string };

export function compileGrant(input: CompileInput): CompileResult {
  if (input.requestedEntries.length === 0) return { ok: false, reason: 'no capability was requested' };
  if (Number.isNaN(Date.parse(input.issuedAt))) return { ok: false, reason: 'issuedAt is not a valid time' };

  const seen = new Set<string>();
  const entries: SandboxGrantEntry[] = [];

  for (const requested of input.requestedEntries) {
    const id = requested.capability.id;
    if (seen.has(id)) return { ok: false, reason: `capability ${id} was requested twice` };
    seen.add(id);

    if (!requested.capability.enabled) return { ok: false, reason: `capability ${id} is disabled` };

    const inTeam = input.teamPool.entries.find(entry => entry.capabilityId === id);
    if (!inTeam) return { ok: false, reason: `capability ${id} is not in the team pool` };
    const inProject = input.projectPool.entries.find(entry => entry.capabilityId === id);
    if (!inProject) return { ok: false, reason: `capability ${id} is not in the project pool` };

    const risk = requested.capability.risk;
    if (input.sandboxMode === 'read_only' && risk !== 'read') {
      return { ok: false, reason: `capability ${id} has risk ${risk}, which a read-only sandbox refuses` };
    }

    entries.push({
      capabilityId: id,
      risk,
      constraint: clampConstraint([inTeam.ceiling, inProject.ceiling, requested.constraint ?? {}]),
      uses: 0
    });
  }

  return {
    ok: true,
    grant: {
      id: input.grantId,
      workId: input.workId,
      sandboxMode: input.sandboxMode,
      issuedAt: input.issuedAt,
      entries
    }
  };
}

/** Narrowest of several constraints. Lists are intersected or unioned; numbers take the smallest defined value. */
function clampConstraint(sources: Constraint[]): Constraint {
  const out: Constraint = {};

  const allowPaths = intersectLists(sources.map(source => source.allowPaths), value => value);
  if (allowPaths) out.allowPaths = allowPaths;

  const denyPaths = unionLists(sources.map(source => source.denyPaths));
  if (denyPaths) out.denyPaths = denyPaths;

  // Table names match case-insensitively, so the comparison key is lower-cased.
  const allowTables = intersectLists(sources.map(source => source.allowTables), value => value.toLowerCase());
  if (allowTables) out.allowTables = allowTables;

  const maxUses = minDefined(sources.map(source => source.maxUses));
  if (maxUses !== undefined) out.maxUses = maxUses;

  const ttlSec = minDefined(sources.map(source => source.ttlSec));
  if (ttlSec !== undefined) out.ttlSec = ttlSec;

  return out;
}

/** Undefined lists mean "no restriction from that source". Otherwise keep only values every defined list has. */
function intersectLists(lists: Array<string[] | undefined>, key: (value: string) => string): string[] | undefined {
  const defined = lists.filter((list): list is string[] => list !== undefined);
  if (defined.length === 0) return undefined;
  const [first, ...rest] = defined as [string[], ...string[][]];
  const keep = first.filter(value => rest.every(list => list.some(other => key(other) === key(value))));
  return [...new Set(keep)];
}

function unionLists(lists: Array<string[] | undefined>): string[] | undefined {
  const defined = lists.filter((list): list is string[] => list !== undefined);
  if (defined.length === 0) return undefined;
  return [...new Set(defined.flat())];
}

function minDefined(values: Array<number | undefined>): number | undefined {
  const defined = values.filter((value): value is number => value !== undefined);
  return defined.length === 0 ? undefined : Math.min(...defined);
}

export interface AccessRequest {
  capabilityId: string;
  access: 'read' | 'write';
  path?: string;
  table?: string;
}

export interface AccessDecision {
  allowed: boolean;
  reason: string;
}

/**
 * Pure check for one use of a capability under a compiled grant. The caller increments `entry.uses`
 * after an allowed use. This function never changes the grant.
 */
export function authorize(grant: SandboxGrant, req: AccessRequest, now: Date): AccessDecision {
  const deny = (reason: string): AccessDecision => ({ allowed: false, reason });

  const entry = grant.entries.find(candidate => candidate.capabilityId === req.capabilityId);
  if (!entry) return deny('capability is not in this grant');

  const issued = Date.parse(grant.issuedAt);
  const current = now.getTime();
  // Fail closed: a missing or invalid time can never be read as "still valid".
  if (Number.isNaN(issued) || Number.isNaN(current)) return deny('grant time is not valid');

  const { ttlSec, maxUses, allowPaths, denyPaths, allowTables } = entry.constraint;

  if (ttlSec !== undefined && current >= issued + ttlSec * 1000) return deny('grant has expired');

  if (maxUses !== undefined && entry.uses >= maxUses) return deny('use limit for this grant is reached');

  if (req.access === 'write') {
    if (grant.sandboxMode === 'read_only') return deny('write is denied on a read-only sandbox');
    if (entry.risk === 'read') return deny('capability is read-only and cannot be written');
  }

  if (req.path !== undefined) {
    const pathProblem = invalidPath(req.path);
    if (pathProblem) return deny(pathProblem);
    if (denyPaths?.some(prefix => pathWithin(req.path!, prefix))) return deny('path is on the deny list');
    if (allowPaths !== undefined && !allowPaths.some(prefix => pathWithin(req.path!, prefix))) {
      return deny('path is not on the allow list');
    }
  } else if (allowPaths !== undefined) {
    return deny('a path is required for this capability');
  }

  if (allowTables !== undefined) {
    if (req.table === undefined) return deny('a table is required for this capability');
    const wanted = req.table.toLowerCase();
    if (!allowTables.some(table => table.toLowerCase() === wanted)) return deny('table is not on the allow list');
  }

  return { allowed: true, reason: 'allowed by the grant' };
}

/** Relative, non-empty, and no `..` segment. Returns the reason to refuse, or undefined. */
function invalidPath(path: string): string | undefined {
  if (path.length === 0) return 'path is empty';
  if (path.includes('\0')) return 'path contains a null byte';
  if (path.startsWith('/') || path.startsWith('\\')) return 'absolute path is refused';
  if (path.split(/[\\/]/).includes('..')) return 'path traversal (..) is refused';
  return undefined;
}

/** True when `path` is `prefix` or sits under it, as whole path segments. */
function pathWithin(path: string, prefix: string): boolean {
  const base = prefix.replace(/\/+$/, '');
  return path === base || path.startsWith(`${base}/`);
}
