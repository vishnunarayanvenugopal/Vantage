import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Core is the engine: tables, rows, goals, calculations, blocks, routines and device ingest.
 * Layer 2 is the assistant and the adapters that talk to outside services. Core must never import Layer 2.
 */

const source = join(import.meta.dirname, '..', 'apps', 'health-web', 'src');

const coreModules = [
  'trackers.ts', 'table-goals.ts', 'table-settings.ts', 'table-query.ts', 'calculation-run.ts',
  'goal-forecast.ts', 'blocks.ts', 'routines.ts', 'core-ingest.ts'
];

const layerTwoModules = [
  'alexa-bridge', 'siri-voice', 'gmail-sync', 'calendar-sync', 'device-adapter-api', 'connector-sync'
];

/** Every module path a file imports, from static imports, re-exports and dynamic import() calls. */
function importedModules(text: string): string[] {
  const found: string[] = [];
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g;
  for (const match of text.matchAll(pattern)) found.push(match[1]!);
  return found;
}

function layerTwoImports(file: string): string[] {
  const text = readFileSync(join(source, file), 'utf8');
  return importedModules(text).filter(spec => {
    const base = spec.split('/').pop()!.replace(/\.(js|ts|mjs)$/, '');
    return layerTwoModules.includes(base);
  });
}

describe('Core does not import Layer 2', () => {
  it('scans every pure Core engine module that exists', () => {
    for (const file of coreModules) {
      expect(() => readFileSync(join(source, file), 'utf8')).not.toThrow();
    }
  });

  for (const file of coreModules) {
    it(`${file} imports no assistant or adapter module`, () => {
      expect(layerTwoImports(file)).toEqual([]);
    });
  }

  it('recognises a Layer 2 import when it is written in any of the three forms', () => {
    expect(importedModules(`import { x } from './alexa-bridge.js';`)).toContain('./alexa-bridge.js');
    expect(importedModules(`export * from "./gmail-sync.js";`)).toContain('./gmail-sync.js');
    expect(importedModules(`const m = await import('./connector-sync.js');`)).toContain('./connector-sync.js');
    expect(importedModules(`import './siri-voice.js';`)).toContain('./siri-voice.js');
  });
});
