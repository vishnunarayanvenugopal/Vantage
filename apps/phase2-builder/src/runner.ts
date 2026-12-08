import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Constrained backend candidate execution. The candidate source is materialised
// into a fresh disposable directory and executed by a child Node process with
// the permission model enabled (filesystem and child_process disabled except for
// reads inside the disposable directory), a minimal environment and a hard
// timeout and output budget. Static scanning is a preflight check only; the
// observed output, not the candidate's own expectations, decides correctness.

export type RunnerReason =
  | 'OK'
  | 'TIMEOUT'
  | 'NONZERO_EXIT'
  | 'OUTPUT_BUDGET'
  | 'FORBIDDEN_TOKEN'
  | 'MALFORMED_OUTPUT'
  | 'MISSING_EXPORT'
  | 'SANDBOX_UNAVAILABLE'
  | 'SANDBOX_CONFIG';

export interface RunnerSandbox {
  engine: 'docker';
  image: string;
  networkMode: 'none';
  readonlyRootfs: true;
  privileged: false;
  capDropAll: true;
  noNewPrivileges: true;
}

export interface RunnerResult {
  ok: boolean;
  reason: RunnerReason;
  observed: unknown;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  sandbox?: RunnerSandbox;
}

export interface RunnerOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  exportName?: string;
}

// Static preflight. These tokens are forbidden in candidate source. This is not
// proof of behaviour; the constrained child process and the protected oracle are
// the behavioural proof.
const FORBIDDEN_TOKENS = [
  'child_process',
  'execSync',
  'spawnSync',
  'process.env',
  'process.binding',
  'fetch(',
  'XMLHttpRequest',
  'WebSocket',
  'http.request',
  'https.request',
  'net.connect',
  'dgram',
  'node:fs',
  'node:net',
  'node:http',
  'node:https',
  'node:child_process'
];

export function scanCandidateSource(source: string): string[] {
  return FORBIDDEN_TOKENS.filter((token) => source.includes(token));
}

const HARNESS = `import { pathToFileURL } from 'node:url';
const [candidatePath, fixturesJson, exportName] = process.argv.slice(2);
const fixtures = JSON.parse(fixturesJson);
const module = await import(pathToFileURL(candidatePath).href);
const fn = module[exportName] ?? module.computeVolatility ?? module.run ?? module.default;
if (typeof fn !== 'function') {
  process.stderr.write('MISSING_EXPORT');
  process.exit(4);
}
const observed = await Promise.all(fixtures.map((fixture) => fn(fixture)));
process.stdout.write(JSON.stringify(observed));
`;

const SANDBOX_IMAGE = 'node:22-alpine';
const MEMORY_BYTES = 64 * 1024 * 1024;

function docker(args: string[], timeout = 30_000): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 1024 * 1024
  });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr || result.error?.message || ''
  };
}

export async function runBackendCandidate(
  source: string,
  fixtures: readonly unknown[],
  options: RunnerOptions = {}
): Promise<RunnerResult> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maxOutputBytes = options.maxOutputBytes ?? 64_000;
  const exportName = options.exportName ?? 'computeVolatility';

  const forbidden = scanCandidateSource(source);
  if (forbidden.length > 0) {
    return {
      ok: false,
      reason: 'FORBIDDEN_TOKEN',
      observed: null,
      stdout: '',
      stderr: `forbidden tokens: ${forbidden.join(', ')}`,
      exitCode: null
    };
  }

  const runRoot = resolve('.phase-2-runs');
  mkdirSync(runRoot, { recursive: true });
  const dir = mkdtempSync(join(runRoot, 'runner-'));
  const candidatePath = join(dir, 'candidate.mjs');
  const harnessPath = join(dir, 'harness.mjs');
  writeFileSync(candidatePath, source, 'utf8');
  writeFileSync(harnessPath, HARNESS, 'utf8');

  const containerName = `lifeos-phase2-${randomUUID().slice(0, 12)}`;
  const sandbox: RunnerSandbox = {
    engine: 'docker',
    image: SANDBOX_IMAGE,
    networkMode: 'none',
    readonlyRootfs: true,
    privileged: false,
    capDropAll: true,
    noNewPrivileges: true
  };

  try {
    const created = docker([
      'create',
      '--pull=never',
      '--name', containerName,
      '--label', 'life-os.phase=2-revision',
      '--user', '65534:65534',
      '--network', 'none',
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--memory', String(MEMORY_BYTES),
      '--memory-swap', String(MEMORY_BYTES),
      '--cpus', '0.5',
      '--pids-limit', '32',
      '--ulimit', 'nofile=64:64',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=8m,uid=65534,gid=65534,mode=0700',
      '--env', 'HOME=/tmp',
      '--env', 'HTTP_PROXY=',
      '--env', 'HTTPS_PROXY=',
      '--env', 'ALL_PROXY=',
      '--workdir', '/workspace',
      '--entrypoint', 'node',
      '--mount', `type=bind,source=${dir},target=/workspace,readonly`,
      SANDBOX_IMAGE,
      '--permission',
      '--allow-fs-read=/workspace',
      '/workspace/harness.mjs',
      '/workspace/candidate.mjs',
      JSON.stringify(fixtures),
      exportName
    ]);
    if (!created.ok) {
      return {
        ok: false,
        reason: 'SANDBOX_UNAVAILABLE',
        observed: null,
        stdout: created.stdout,
        stderr: created.stderr,
        exitCode: null
      };
    }

    const inspected = docker(['inspect', containerName]);
    if (!inspected.ok) {
      return { ok: false, reason: 'SANDBOX_CONFIG', observed: null, stdout: '', stderr: inspected.stderr, exitCode: null };
    }
    const configuration = JSON.parse(inspected.stdout)[0] as {
      Config: { User: string };
      HostConfig: {
        NetworkMode: string;
        ReadonlyRootfs: boolean;
        Privileged: boolean;
        CapDrop: string[];
        SecurityOpt: string[];
        Memory: number;
        PidsLimit: number;
      };
    };
    const host = configuration.HostConfig;
    if (
      configuration.Config.User !== '65534:65534' ||
      host.NetworkMode !== 'none' ||
      !host.ReadonlyRootfs ||
      host.Privileged ||
      !host.CapDrop.includes('ALL') ||
      !host.SecurityOpt.includes('no-new-privileges') ||
      host.Memory !== MEMORY_BYTES ||
      host.PidsLimit !== 32
    ) {
      return {
        ok: false,
        reason: 'SANDBOX_CONFIG',
        observed: null,
        stdout: '',
        stderr: 'container configuration does not match the required Phase 2 sandbox',
        exitCode: null
      };
    }

    const child = spawn('docker', ['start', '--attach', containerName], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let outputExceeded = false;

    const timer = setTimeout(() => {
      timedOut = true;
      docker(['kill', containerName], 5_000);
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.length > maxOutputBytes) {
        outputExceeded = true;
        docker(['kill', containerName], 5_000);
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > maxOutputBytes) {
        outputExceeded = true;
        docker(['kill', containerName], 5_000);
        child.kill('SIGKILL');
      }
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      child.on('close', (code) => resolve(code));
      child.on('error', () => resolve(null));
    });
    clearTimeout(timer);

    const finalInspection = docker(['inspect', containerName]);
    const containerExitCode = finalInspection.ok
      ? Number((JSON.parse(finalInspection.stdout)[0] as { State: { ExitCode: number } }).State.ExitCode)
      : exitCode;
    if (timedOut) {
      return { ok: false, reason: 'TIMEOUT', observed: null, stdout, stderr, exitCode: containerExitCode, sandbox };
    }
    if (outputExceeded) {
      return { ok: false, reason: 'OUTPUT_BUDGET', observed: null, stdout, stderr, exitCode: containerExitCode, sandbox };
    }
    if (stderr.includes('MISSING_EXPORT')) {
      return { ok: false, reason: 'MISSING_EXPORT', observed: null, stdout, stderr, exitCode: containerExitCode, sandbox };
    }
    if (containerExitCode !== 0) {
      return { ok: false, reason: 'NONZERO_EXIT', observed: null, stdout, stderr, exitCode: containerExitCode, sandbox };
    }
    let observed: unknown;
    try {
      observed = JSON.parse(stdout);
    } catch {
      return { ok: false, reason: 'MALFORMED_OUTPUT', observed: null, stdout, stderr, exitCode: containerExitCode, sandbox };
    }
    return { ok: true, reason: 'OK', observed, stdout, stderr, exitCode: containerExitCode, sandbox };
  } finally {
    docker(['rm', '--force', containerName], 5_000);
    rmSync(dir, { recursive: true, force: true });
  }
}
