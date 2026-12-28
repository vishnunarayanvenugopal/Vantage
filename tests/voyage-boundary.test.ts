import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Voyage is a separate product line. It must not reach into the health web app, and its code must carry
 * no subject word and no agent name. Subjects live in stored data; agent names are never product words.
 */

const root = join(import.meta.dirname, '..');
const voyageRoots = [join(root, 'apps', 'voyage'), join(root, 'packages', 'voyage-contracts')];

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'node_modules' ? [] : tsFiles(full);
    return name.endsWith('.ts') ? [full] : [];
  });
}

/** Every module path a file imports: static imports, re-exports, dynamic import() and side-effect imports. */
function importedModules(text: string): string[] {
  const found: string[] = [];
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bexport\s+\*\s+from\s*)['"]([^'"]+)['"]/g;
  for (const match of text.matchAll(pattern)) found.push(match[1]!);
  return found;
}

const allVoyageFiles = voyageRoots.flatMap(tsFiles);

describe('Voyage boundary', () => {
  it('finds the Voyage files it is meant to scan', () => {
    const names = allVoyageFiles.map(file => relative(root, file));
    for (const expected of [
      'apps/voyage/src/policy-compiler.ts',
      'apps/voyage/src/state-machine.ts',
      'apps/voyage/src/audit-chain.ts',
      'packages/voyage-contracts/src/index.ts'
    ]) {
      expect(names).toContain(expected);
    }
  });

  it('recognises a health-web import in each of the forms code uses', () => {
    expect(importedModules(`import { x } from '../../health-web/src/trackers.js';`)).toContain('../../health-web/src/trackers.js');
    expect(importedModules(`export * from "../apps/health-web/src/blocks.ts";`)).toContain('../apps/health-web/src/blocks.ts');
    expect(importedModules(`const m = await import('../../../apps/health-web/src/x.js');`)).toContain('../../../apps/health-web/src/x.js');
    expect(importedModules(`import '../../health-web/src/side.js';`)).toContain('../../health-web/src/side.js');
  });

  for (const file of allVoyageFiles) {
    it(`${relative(root, file)} does not import apps/health-web`, () => {
      const offending = importedModules(readFileSync(file, 'utf8')).filter(spec => spec.includes('health-web'));
      expect(offending).toEqual([]);
    });
  }
});

/** Whole words, any case, with an optional plural s. The same starter list the generic-code guard uses. */
const subjectWords = ['kcal', 'protein', 'nutrient', 'meal', 'food', 'weight', 'spend', 'budget', 'calorie', 'Meals', 'Weight', 'Spending', 'Budgets', 'Investments', 'Career'];
const subjectPatterns = subjectWords.map(word => new RegExp(`(?<![a-zA-Z])${word}s?(?![a-zA-Z])`, 'i'));

/**
 * Agent names, as whole capitalised words only. The lower-case actor role `reviewer` is a shape, not a name,
 * and a field such as `requireReviewerApproval` is a camelCase part, not the name on its own.
 */
const agentNames = ['Vantage', 'Worker', 'Reviewer', 'Atom', 'Fable'].map(name => new RegExp(`(?<![a-zA-Z])${name}(?![a-z])`));

describe('Voyage code knows shapes, not subjects or agent names', () => {
  for (const file of allVoyageFiles) {
    it(`${relative(root, file)} has no subject word or agent name`, () => {
      const lines = readFileSync(file, 'utf8').split('\n');
      const found: string[] = [];
      lines.forEach((line, index) => {
        const hit = [...subjectPatterns, ...agentNames].find(pattern => pattern.test(line));
        if (hit) found.push(`${relative(root, file)}:${index + 1} ${line.trim().slice(0, 120)}`);
      });
      expect(found).toEqual([]);
    });
  }
});
