import { spawn } from 'node:child_process';
import { z } from 'zod';
import type { BuilderAdapter, Generation, Message } from './contracts.js';

const commandSchema = z.array(z.string().min(1)).min(1).max(8);

/** Last stderr line, with prompt text and token-shaped values removed. */
export function modelTransportFailure(stderr: string, code: number | null, hidden: readonly string[] = []): string {
  const line = stderr.split(/\r?\n/).map(part => part.trim()).filter(Boolean).at(-1) ?? '';
  let safe = line.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  for (const secret of hidden) {
    if (secret.length < 8 || !safe.includes(secret)) continue;
    safe = safe.split(secret).join('[redacted]');
  }
  safe = safe.replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
  return safe ? `model transport failed: ${safe}` : `model transport failed (${code ?? 'unknown'})`;
}

const providerResultSchema = z.union([
  z.strictObject({ ok: z.literal(true), response: z.unknown() }),
  z.strictObject({ ok: z.literal(false), stage: z.string().optional(), httpStatus: z.number().optional(), errorType: z.string().optional() }),
  z.record(z.string(), z.unknown())
]);

/**
 * The model transport runs as a child process. In personal mode the parent
 * process holds the personal database URL, the backup key and the setup
 * password. A model subprocess must never inherit those. Pass only the
 * environment a CLI/transport genuinely needs (PATH, HOME, locale, proxy and
 * TLS settings) and drop everything else by default.
 */
export const modelChildEnvAllowlist = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP',
  'SHELL', 'USER', 'LOGNAME', 'TERM',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'VERTEX_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'VERTEX_LOCATION', 'VERTEX_MODEL', 'VERTEX_FORCE_MODEL', 'VANTAGE_VERTEX_DAILY_CAP',
  'LIFE_OS_COMPOSER_MODEL', 'LIFE_OS_COMPOSER_TIMEOUT_MS',
  'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'ComSpec', 'PATHEXT'
] as const;

/** Build the minimal environment handed to a model transport subprocess. */
export function modelChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of modelChildEnvAllowlist) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Provider-neutral development adapter. The executable and model are supplied
 * outside the repository; credentials never enter arguments, output or source. */
export class CommandBuilder implements BuilderAdapter {
  readonly id: string;
  constructor(private readonly command: string[], private readonly model: string, private readonly timeoutMs = 8_000) {
    commandSchema.parse(command);
    if (!model.trim()) throw new Error('Composer model is required');
    this.id = `command/${model}`;
  }

  static fromEnvironment(): CommandBuilder | null {
    const raw = process.env.LIFE_OS_COMPOSER_COMMAND_JSON;
    const model = process.env.LIFE_OS_COMPOSER_MODEL;
    if (!raw || !model) return null;
    return new CommandBuilder(commandSchema.parse(JSON.parse(raw)), model,
      Number(process.env.LIFE_OS_COMPOSER_TIMEOUT_MS ?? 35_000));
  }

  static fromEnvironmentAudit(): CommandBuilder | null {
    const raw = process.env.LIFE_OS_COMPOSER_COMMAND_JSON;
    if (!raw) return null;
    const model = process.env.LIFE_OS_AUDIT_MODEL?.trim() || 'gemini-3.1-pro-preview';
    return new CommandBuilder(commandSchema.parse(JSON.parse(raw)), model,
      Number(process.env.LIFE_OS_AUDIT_TIMEOUT_MS ?? 45_000));
  }

  async generate(messages: readonly Message[], seed: number, onPartial?: (text: string) => void): Promise<Generation> {
    const started = performance.now();
    const payload = { model: this.model, messages, max_tokens: 4096, temperature: 0.1,
      seed, response_format: { type: 'json_object' }, stream: Boolean(onPartial) };
    const hidden = messages.map(message => message.content).filter(content => content.length >= 8);
    const raw = await new Promise<string>((resolve, reject) => {
      const child = spawn(this.command[0]!, this.command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], env: modelChildEnv() });
      let stdout = '';
      let stderr = '';
      let carried = '';
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('model transport deadline exceeded')); }, this.timeoutMs);
      child.stdout.on('data', chunk => {
        const text = String(chunk);
        stdout += text;
        if (stdout.length > 1_000_000) { child.kill('SIGTERM'); reject(new Error('model response exceeds budget')); }
        if (!onPartial) return;
        carried += text;
        const lines = carried.split('\n');
        carried = lines.pop() ?? '';
        for (const line of lines) {
          try {
            const event = JSON.parse(line) as { partial?: unknown; raw?: unknown };
            if (typeof event.raw === 'string') onPartial(event.raw);
            else if (typeof event.partial === 'string') onPartial(event.partial);
          } catch { /* the final object is parsed after the process exits */ }
        }
      });
      child.stderr.on('data', chunk => {
        stderr += String(chunk);
        if (stderr.length > 16_000) stderr = stderr.slice(-8_000);
      });
      child.once('error', () => { clearTimeout(timer); reject(new Error('model transport could not start')); });
      child.once('close', code => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error(modelTransportFailure(stderr, code, hidden)));
        resolve(stdout);
      });
      child.stdin.end(JSON.stringify(payload));
    });
    const lines = raw.split('\n').map(line => line.trim()).filter(Boolean);
    const document = onPartial ? [...lines].reverse().find(line => line.includes('"choices"')) ?? raw : raw;
    const parsed = providerResultSchema.parse(JSON.parse(document));
    if ('ok' in parsed && parsed.ok === false) throw new Error(`model transport failed at ${parsed.stage ?? 'provider'} (${parsed.httpStatus ?? parsed.errorType ?? 'unavailable'})`);
    const response = 'ok' in parsed && parsed.ok === true ? parsed.response : parsed;
    const result = response as { model?: unknown; usage?: unknown; choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }> };
    const choice = result.choices?.[0];
    if (typeof choice?.message?.content !== 'string') throw new Error('model returned no JSON content');
    return { text: choice.message.content, model: typeof result.model === 'string' ? result.model : this.model,
      usage: result.usage && typeof result.usage === 'object' ? result.usage as Record<string, unknown> : null,
      finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
      wallMs: Math.round(performance.now() - started) };
  }
}
