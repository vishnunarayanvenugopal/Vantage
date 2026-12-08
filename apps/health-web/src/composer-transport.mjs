// OpenCode 2.3.2 `opencode run --help` does not document reading the message
// from stdin, and it has no flag that turns tools off. The prompt is written
// to a temp file and passed with --file, which takes a path. The text is never
// a command-line argument. --archived still stores a session; help has no flag
// that skips that. This process prints one JSON object after opencode exits.
// When the payload has stream true, it also prints {"partial":"..."} lines
// for the reply text as opencode's text events arrive.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const raw = Buffer.concat(chunks).toString('utf8');

let input;
try {
  input = JSON.parse(raw);
} catch {
  console.error('model transport failed: invalid payload');
  process.exit(1);
}

const messages = Array.isArray(input.messages) ? input.messages : [];
const lines = [];
const hidden = [];
for (const message of messages) {
  if (!message || typeof message.content !== 'string' || typeof message.role !== 'string') continue;
  lines.push(`${message.role}: ${message.content}`);
  if (message.content.length >= 8) hidden.push(message.content);
}
const prompt = `You are answering a Life OS conversation. Do not use OpenCode tools, do not read files, and do not browse. Return only the JSON object requested in the system instruction.\n${lines.join('\n')}`;

const simpleEscapes = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

function decodePartialJsonString(body) {
  let out = '';
  let index = 0;
  while (index < body.length) {
    const ch = body[index];
    if (ch === '"') break;
    if (ch === '\\') {
      if (index + 1 >= body.length) break;
      const esc = body[index + 1];
      if (esc === 'u') {
        if (index + 6 > body.length) break;
        const hex = body.slice(index + 2, index + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
        const code = Number.parseInt(hex, 16);
        if (code >= 0xd800 && code <= 0xdbff) {
          if (index + 12 > body.length) {
            const tail = body.slice(index + 6);
            if ('\\u'.startsWith(tail) || (tail.startsWith('\\u') && /^[0-9a-fA-F]{0,3}$/.test(tail.slice(2)))) break;
          } else if (body[index + 6] === '\\' && body[index + 7] === 'u') {
            const lowHex = body.slice(index + 8, index + 12);
            if (/^[0-9a-fA-F]{4}$/.test(lowHex)) {
              const low = Number.parseInt(lowHex, 16);
              if (low >= 0xdc00 && low <= 0xdfff) {
                out += String.fromCharCode(code, low);
                index += 12;
                continue;
              }
            }
          }
        }
        out += String.fromCharCode(code);
        index += 6;
        continue;
      }
      const mapped = simpleEscapes[esc];
      if (mapped === undefined) return undefined;
      out += mapped;
      index += 2;
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

function decodeReplyInProgress(raw) {
  if (!/"action"\s*:\s*"final"/.test(raw)) return undefined;
  const match = /"reply"\s*:\s*"/.exec(raw);
  if (!match) return undefined;
  const decoded = decodePartialJsonString(raw.slice(match.index + match[0].length));
  return decoded ? decoded : undefined;
}

function lastDetail(stderr) {
  const line = stderr.split(/\r?\n/).map(part => part.trim()).filter(Boolean).at(-1) ?? '';
  let safe = line.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  for (const secret of hidden) {
    if (!safe.includes(secret)) continue;
    safe = safe.split(secret).join('[redacted]');
  }
  if (prompt.length >= 8 && safe.includes(prompt)) safe = safe.split(prompt).join('[redacted]');
  return safe.replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
}

const model = typeof input.model === 'string' ? input.model.trim() : '';
if (model && !/^[\w./:@+-]{1,120}$/.test(model)) {
  console.error('model transport failed: model name rejected');
  process.exit(1);
}

const dir = await mkdtemp(join(tmpdir(), 'life-os-model-'));
const promptPath = join(dir, 'prompt.txt');
let exitCode = 0;
let errorLine = '';
try {
  await writeFile(promptPath, prompt, { encoding: 'utf8', mode: 0o600 });
  const args = ['run', '--format', 'json', '--archived', '--file', promptPath];
  if (model) args.splice(1, 0, '--model', model);
  const output = await new Promise((resolve, reject) => {
    const child = spawn('opencode', args, { cwd: tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (kind, value) => {
      if (settled) return;
      settled = true;
      if (kind === 'ok') resolve(value);
      else reject(value);
    };
    let pending = '';
    let lastPartial = '';
    const streamed = [];
    child.stdout.on('data', chunk => {
      const piece = String(chunk);
      stdout += piece;
      if (input.stream === true) {
        pending += piece;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          try {
            const event = JSON.parse(line);
            if (event.type === 'text' && typeof event.part?.text === 'string') {
              streamed.push(event.part.text);
              const joined = streamed.join('');
              const decoded = decodeReplyInProgress(joined);
              if (decoded !== undefined && decoded !== lastPartial) {
                lastPartial = decoded;
                process.stdout.write(`${JSON.stringify({ partial: decoded, raw: joined })}\n`);
              }
            }
          } catch { /* a partial line is completed by the next chunk */ }
        }
      }
      if (stdout.length > 1_000_000) {
        child.kill('SIGTERM');
        finish('err', new Error('model transport failed: model response exceeds budget'));
      }
    });
    child.stderr.on('data', chunk => {
      stderr += String(chunk);
      if (stderr.length > 16_000) stderr = stderr.slice(-8_000);
    });
    child.once('error', () => finish('err', new Error('model transport failed: opencode could not start')));
    child.once('close', code => {
      if (code !== 0) {
        const detail = lastDetail(stderr);
        finish('err', new Error(detail ? `model transport failed: ${detail}` : `model transport failed: opencode exited ${code ?? 'unknown'}`));
        return;
      }
      finish('ok', stdout);
    });
  });
  const texts = String(output).split('\n').filter(Boolean).flatMap(line => {
    try {
      const event = JSON.parse(line);
      return event.type === 'text' && typeof event.part?.text === 'string' ? [event.part.text] : [];
    } catch {
      return [];
    }
  });
  if (!texts.length) throw new Error('model transport failed: opencode returned no text');
  process.stdout.write(JSON.stringify({
    model: model || 'unspecified',
    choices: [{ message: { content: texts.join('') }, finish_reason: 'stop' }]
  }));
} catch (error) {
  exitCode = 1;
  const message = error instanceof Error ? error.message : 'model transport failed';
  errorLine = message.startsWith('model transport failed') ? message : `model transport failed: ${message}`;
} finally {
  await rm(dir, { recursive: true, force: true });
}
if (exitCode !== 0) {
  console.error(errorLine);
  process.exit(exitCode);
}
