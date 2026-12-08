import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { keyId } from './manifest.js';
import {
  VERIFIER_PROTOCOL_VERSION,
  parseVerifierRequest,
  verifierResponseSchema,
  type VerifierManifestResponse,
  type VerifierReady,
  type VerifierRequest,
  type VerifierResponse
} from './verifier-protocol.js';

// Worker-side client for the separate verifier process. The client holds only
// the verifier public key and the child-process handle. It never receives the
// private key or a signer object.

export interface VerifierClient {
  readonly publicKey: string;
  readonly keyId: string;
  readonly pid: number;
  requestSignedManifest(request: VerifierRequest): Promise<VerifierManifestResponse>;
  close(): Promise<void>;
}

export interface VerifierClientOptions {
  command?: string;
  args?: string[];
  timeoutMs?: number;
  cwd?: string;
}

export class VerifierError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'VerifierError';
    this.code = code;
  }
}

export async function spawnVerifier(options: VerifierClientOptions = {}): Promise<VerifierClient> {
  const command = options.command ?? process.execPath;
  const args = options.args ?? ['--import', 'tsx', 'apps/agent-runtime/src/verifier-process.ts'];
  const timeoutMs = options.timeoutMs ?? 10_000;
  const child: ChildProcess = spawn(command, args, {
    cwd: options.cwd ?? process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env }
  });

  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const pending = new Map<
    string,
    { resolve: (value: VerifierManifestResponse) => void; reject: (reason: Error) => void; timer: NodeJS.Timeout }
  >();
  let readyResolve: ((value: VerifierReady) => void) | null = null;
  let readyReject: ((reason: Error) => void) | null = null;
  let closed = false;
  let exitError: Error | null = null;

  const readyPromise = new Promise<VerifierReady>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const failAll = (reason: Error): void => {
    if (readyReject) readyReject(reason);
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      pending.delete(id);
    }
  };

  const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  rl.on('line', (line) => {
    let response: VerifierResponse;
    try {
      response = verifierResponseSchema.parse(JSON.parse(line));
    } catch (cause) {
      failAll(new VerifierError('invalid-response', cause instanceof Error ? cause.message : 'invalid verifier response'));
      return;
    }
    if (response.type === 'ready') {
      if (response.protocolVersion !== VERIFIER_PROTOCOL_VERSION) {
        failAll(new VerifierError('protocol-mismatch', 'verifier protocol version mismatch'));
        return;
      }
      if (response.keyId !== keyId(response.publicKey)) {
        failAll(new VerifierError('key-id-mismatch', 'verifier key id does not match its public key'));
        return;
      }
      readyResolve?.(response);
      return;
    }
    if (response.type === 'error') {
      const entry = response.requestId ? pending.get(response.requestId) : undefined;
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(response.requestId!);
        entry.reject(new VerifierError(response.code, response.message));
      }
      return;
    }
    const entry = pending.get(response.requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(response.requestId);
    entry.resolve(response);
  });

  child.on('exit', (code, signal) => {
    closed = true;
    exitError = new VerifierError(
      'verifier-exited',
      `verifier exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${stderr ? `: ${stderr.trim()}` : ''}`
    );
    failAll(exitError);
  });
  child.on('error', (error) => {
    closed = true;
    exitError = new VerifierError('verifier-spawn-failed', error.message);
    failAll(exitError);
  });

  const timer = setTimeout(() => {
    failAll(new VerifierError('verifier-timeout', 'verifier did not become ready in time'));
  }, timeoutMs);
  timer.unref?.();

  try {
    const readyValue = await readyPromise;
    clearTimeout(timer);
    const client: VerifierClient = {
      publicKey: readyValue.publicKey,
      keyId: readyValue.keyId,
      pid: readyValue.pid,
      async requestSignedManifest(request: VerifierRequest): Promise<VerifierManifestResponse> {
        if (closed) throw exitError ?? new VerifierError('verifier-closed', 'verifier is closed');
        const parsed = parseVerifierRequest(request);
        if (parsed.protocolVersion !== VERIFIER_PROTOCOL_VERSION) {
          throw new VerifierError('protocol-mismatch', 'request protocol version mismatch');
        }
        return new Promise<VerifierManifestResponse>((resolve, reject) => {
          const requestId = parsed.requestId;
          const requestTimer = setTimeout(() => {
            pending.delete(requestId);
            reject(new VerifierError('verifier-timeout', 'verifier request timed out'));
          }, timeoutMs);
          requestTimer.unref?.();
          pending.set(requestId, { resolve, reject, timer: requestTimer });
          child.stdin?.write(JSON.stringify(parsed) + '\n');
        });
      },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        child.stdin?.end();
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const done = (): void => resolve();
          child.once('exit', done);
          setTimeout(done, 1000).unref?.();
        });
      }
    };
    return client;
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}
