import { createInterface } from 'node:readline';
import { createHealthApp } from './app.js';
import type { contracts } from '@life-os/health-contracts';

const workspace = process.argv[2] ?? 'synthetic-a';
const version = process.argv[3] ?? '1.0.0';
if (!['1.0.0', '1.1.0'].includes(version)) throw new Error('unsupported Food version');
const app = createHealthApp(), context = app.session(workspace), router = app.router(version as '1.0.0' | '1.1.0');
// One process holds one synthetic session. No context or module identity comes from command JSON.
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  try {
    const command: unknown = JSON.parse(line);
    if (!command || typeof command !== 'object' || Array.isArray(command)) throw new Error('expected command object');
    const record = command as Record<string, unknown>;
    if (Object.keys(record).sort().join(',') !== 'capability,input' || typeof record.capability !== 'string') throw new Error('expected only capability and input');
    const result = await router.call(record.capability as keyof typeof contracts, record.input as never, context);
    console.log(JSON.stringify({ ok: true, result }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'command failed' }));
    process.exitCode = 1;
  }
}
