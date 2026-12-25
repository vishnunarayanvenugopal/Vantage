import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CommandBuilder } from '../../apps/builder/src/command-provider.js';
import { replyInProgress } from '../../apps/health-web/src/conversation-runtime.js';
import { toolGuide } from '../../apps/health-web/src/tool-registry.js';

describe('live chat plan', () => {
  it('puts the drawing instruction ahead of the lookup for a table that already exists', () => {
    const guide = toolGuide();
      expect(guide).toContain('tracker.propose is always the row tool');
      expect(guide).not.toContain('web.read if the short text is not enough, then page.insight');
  });

  it('reads a reply as it is written and ignores a tool call', () => {
    expect(replyInProgress('{"action":"final","reply":"Hel')).toBe('Hel');
    expect(replyInProgress('{"reply":"First word first')).toBe('First word first');
    expect(replyInProgress('{"action":"final","reply":"A \\"quote\\""}')).toBe('A "quote"');
    expect(replyInProgress('{"action":"tool","tool":"table.query"}')).toBeUndefined();
    expect(replyInProgress('{"action":"tools","calls":[{"tool":"page.insight"}]}')).toBeUndefined();
  });

  it('forwards live partial token frames through CommandBuilder daemon mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vantage-stream-test-'));
    const script = join(dir, 'vertex-zero-training-adapter.mjs');
    writeFileSync(
      script,
      [
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin });',
        "rl.on('line', line => {",
        '  const req = JSON.parse(line);',
        '  if (req.stream) {',
        '    process.stdout.write(JSON.stringify({ id: req.id, partial: \'{"action":"final","reply":"Part 1\' }) + "\\n");',
        '    process.stdout.write(JSON.stringify({ id: req.id, partial: \'{"action":"final","reply":"Part 1 and 2"}\' }) + "\\n");',
        '  }',
        '  process.stdout.write(JSON.stringify({ id: req.id, ok: true, response: { model: "gemini-3-flash-preview", choices: [{ message: { content: \'{"action":"final","reply":"Part 1 and 2"}\' }, finish_reason: "stop" }] } }) + "\\n");',
        '});'
      ].join('\n'),
      'utf8'
    );
    try {
      const builder = new CommandBuilder([process.execPath, script], 'gemini-3-flash-preview', 5_000);
      const partials: string[] = [];
      const gen = await builder.generate([{ role: 'user', content: 'hi' }], 1, chunk => partials.push(chunk));
      expect(partials).toEqual([
        '{"action":"final","reply":"Part 1',
        '{"action":"final","reply":"Part 1 and 2"}'
      ]);
      expect(replyInProgress(partials[0]!)).toBe('Part 1');
      expect(gen.text).toBe('{"action":"final","reply":"Part 1 and 2"}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
