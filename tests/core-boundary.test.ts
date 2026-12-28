import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Core is the engine: tables, rows, goals, calculations, blocks, routines and device ingest.
 * Layer 2 is the assistant and the adapters that talk to outside services. Core must never import Layer 2.
 */

const source = join(import.meta.dirname, '..', 'apps', 'health-web', 'src');

const coreModules = [
  'trackers.ts', 'table-goals.ts', 'table-settings.ts', 'table-query.ts', 'calculation-run.ts',
  'goal-forecast.ts', 'blocks.ts', 'routines.ts', 'core-ingest.ts', 'core-read.ts'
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

/**
 * Physical separation. Layer 1 (packages/vantage-core) and Layer 2 (apps/personal-assistant) are separate folders.
 * Core must never reach an app. The voyage line is a separate product and must never reach health-web or the assistant.
 */

const repo = join(import.meta.dirname, '..');
const corePackage = join(repo, 'packages', 'vantage-core');
const voyageApp = join(repo, 'apps', 'voyage');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(full);
    return name.endsWith('.ts') ? [full] : [];
  });
}

/** True when an import path has a segment naming one of the forbidden trees, relative or by package name. */
function reaches(spec: string, forbidden: string[]): boolean {
  return spec.split('/').some(segment => forbidden.includes(segment));
}

describe('vantage-core never imports an app', () => {
  const coreFiles = sourceFiles(join(corePackage, 'src'));
  const forbidden = ['personal-assistant', 'health-web', 'voyage'];

  it('finds the Core source files it is meant to scan', () => {
    const names = coreFiles.map(file => relative(repo, file));
    expect(names).toContain('packages/vantage-core/src/core-events.ts');
    expect(names).toContain('packages/vantage-core/src/index.ts');
  });

  it('recognises a forbidden import in each form, and passes a Core import', () => {
    expect(reaches('../../../apps/health-web/src/trackers.js', forbidden)).toBe(true);
    expect(reaches('@life-os/personal-assistant', forbidden)).toBe(true);
    expect(reaches('../../voyage/src/state-machine.js', forbidden)).toBe(true);
    expect(reaches('./core-events.js', forbidden)).toBe(false);
  });

  for (const file of coreFiles) {
    it(`${relative(repo, file)} imports no personal-assistant, health-web or voyage module`, () => {
      const offending = importedModules(readFileSync(file, 'utf8')).filter(spec => reaches(spec, forbidden));
      expect(offending).toEqual([]);
    });
  }
});

describe('voyage never imports health-web or the personal assistant', () => {
  const voyageFiles = sourceFiles(voyageApp);
  const forbidden = ['health-web', 'personal-assistant'];

  it('finds the Voyage source files it is meant to scan', () => {
    expect(voyageFiles.map(file => relative(repo, file))).toContain('apps/voyage/src/state-machine.ts');
  });

  for (const file of voyageFiles) {
    it(`${relative(repo, file)} imports neither apps/health-web nor apps/personal-assistant`, () => {
      const offending = importedModules(readFileSync(file, 'utf8')).filter(spec => reaches(spec, forbidden));
      expect(offending).toEqual([]);
    });
  }
});
