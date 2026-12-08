import { createHash, verify } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Envelope } from './types.js';
export function sha(data: string | Buffer): string { return `sha256:${createHash('sha256').update(data).digest('hex')}`; }
export function inventory(dir: string): {path:string;digest:string}[] {
  function walk(prefix: string): {path:string;digest:string}[] {
    return readdirSync(join(dir,prefix)).sort().flatMap(name => {
      const path = prefix ? `${prefix}/${name}` : name, full = join(dir,path), stat = lstatSync(full);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1) || !(stat.isFile() || stat.isDirectory())) throw new Error('unsafe artifact file');
      return stat.isDirectory() ? walk(path) : [{path,digest:sha(readFileSync(full))}];
    });
  }
  return walk('');
}
export function artifactDigest(dir: string): string { return sha(JSON.stringify(inventory(dir))); }
export function changedFiles(before: ReturnType<typeof inventory>, after: ReturnType<typeof inventory>): string[] {
  const a = new Map(before.map(f=>[f.path,f.digest])), b = new Map(after.map(f=>[f.path,f.digest]));
  return [...new Set([...a.keys(),...b.keys()])].filter(path=>a.get(path)!==b.get(path)).sort();
}
export function checkEligibility(value: unknown, trusted: { publicKey: string; candidateDigest: string; protectedSuiteDigest: string; policyDigest: string; verifierDigest: string; environmentDigest: string; observationsDigest: string; now?: number }): { status: string } {
  if (!value || typeof value !== 'object') throw new Error('signed evidence required');
  const envelope = value as Envelope;
  if (!envelope.payload || typeof envelope.signature !== 'string' || !verify(null, Buffer.from(JSON.stringify(envelope.payload)), trusted.publicKey, Buffer.from(envelope.signature,'base64'))) throw new Error('untrusted verification evidence');
  const p = envelope.payload, now = trusted.now ?? Date.now();
  for (const field of ['candidateDigest','protectedSuiteDigest','policyDigest','verifierDigest','environmentDigest','observationsDigest'] as const) if (p[field] !== trusted[field]) throw new Error(`evidence binding mismatch: ${field}`);
  if (p.createdAt > now || p.expiresAt <= now || p.expiresAt <= p.createdAt) throw new Error('expired/future evidence');
  if (p.result !== 'PASS' || p.violations.length || !p.checks.length || p.checks.some(c=>!c.passed)) throw new Error('verification rejected');
  return {status:'VERIFIED_AWAITING_HUMAN_REVIEW'};
}
