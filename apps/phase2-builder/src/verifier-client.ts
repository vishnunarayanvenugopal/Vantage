import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { signedEvidenceSchema, type SignedEvidence, type TaskEnvelope } from './contracts.js';
import {
  VERIFIER_PROTOCOL_VERSION,
  parseVerifierResponse,
  type VerifierEvidenceResponse,
  type VerifierReady
} from './verifier-protocol.js';

export interface VerifierClient {
  readonly publicKey: string;
  readonly keyId: string;
  readonly pid: number;
  requestEvidence(envelope: TaskEnvelope, candidate: unknown, requestedExpiry: number): Promise<SignedEvidence>;
  close(): Promise<void>;
}

interface Pending {
  resolve: (value: VerifierEvidenceResponse) => void;
  reject: (reason: Error) => void;
}

function spawnVerifierProcess(bundlePath?: string): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, bundlePath ? [bundlePath] : ['--import', 'tsx', 'apps/phase2-builder/src/verifier-process.ts'], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '/tmp' }
  });
}

export async function spawnVerifier(timeoutMs = 20_000, bundlePath?: string): Promise<VerifierClient> {
  const child = spawnVerifierProcess(bundlePath);
  const pending = new Map<string, Pending>();
  let ready: VerifierReady | undefined;
  let stderr = '';
  let closed = false;

  const readyPromise = new Promise<VerifierReady>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`verifier did not become ready: ${stderr}`)), timeoutMs);
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      let response;
      try {
        response = parseVerifierResponse(parsed);
      } catch {
        return;
      }
      if (response.type === 'ready') {
        ready = response;
        clearTimeout(timer);
        resolve(response);
        return;
      }
      if (response.type === 'evidence') {
        const waiter = pending.get(response.requestId);
        if (waiter) {
          pending.delete(response.requestId);
          waiter.resolve(response);
        }
        return;
      }
      if (response.type === 'error') {
        const waiter = response.requestId ? pending.get(response.requestId) : undefined;
        if (waiter && response.requestId) {
          pending.delete(response.requestId);
          waiter.reject(new Error(`${response.code}: ${response.message}`));
        }
      }
    });
    child.on('error', (cause) => {
      clearTimeout(timer);
      reject(cause);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (!ready) reject(new Error(`verifier exited before ready with code ${code}: ${stderr}`));
    });
  });

  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });

  const readyInfo = await readyPromise;

  return {
    publicKey: readyInfo.publicKey,
    keyId: readyInfo.keyId,
    pid: readyInfo.pid,
    async requestEvidence(envelope: TaskEnvelope, candidate: unknown, requestedExpiry: number): Promise<SignedEvidence> {
      if (closed) throw new Error('verifier client is closed');
      const requestId = `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const response = await new Promise<VerifierEvidenceResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error('verifier request timed out'));
        }, timeoutMs);
        pending.set(requestId, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (reason) => {
            clearTimeout(timer);
            reject(reason);
          }
        });
        child.stdin.write(
          `${JSON.stringify({
            protocolVersion: VERIFIER_PROTOCOL_VERSION,
            requestId,
            requestedExpiry,
            envelope,
            candidate
          })}\n`
        );
      });
      return signedEvidenceSchema.parse(response.signedEvidence);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const waiter of pending.values()) waiter.reject(new Error('verifier client closed'));
      pending.clear();
      child.stdin.end();
      child.kill('SIGTERM');
      await delay(50);
      if (!child.killed) child.kill('SIGKILL');
    }
  };
}
