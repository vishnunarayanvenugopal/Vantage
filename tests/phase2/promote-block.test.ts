import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { promoteBlock, promoteBlockReview } from '../../apps/health-web/src/promote-block.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'life-os-promote-'));
  dirs.push(dir);
  return dir;
}

describe('promote a saved block', () => {
  it('writes the block fields into the promotions folder', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'blocks.json'), JSON.stringify([
      { id: 'ui.note@1', draw: 'text', base: 'ui.text@1', describe: 'Same as a short note.', recipe: ['text'] },
      { id: 'ui.kpi@1', draw: 'number', describe: 'One number.' }
    ]));
    const before = Date.now();
    const { file } = promoteBlock(dir, 'ui.note@1');
    expect(file).toBe(join(dir, 'promotions', 'ui.note@1.json'));
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { id: string; draw: string; base: string; describe: string; recipe: string[]; samples: unknown[]; evidence: unknown[]; status: string; promotedAt: string };
    expect(saved.id).toBe('ui.note@1');
    expect(saved.draw).toBe('text');
    expect(saved.base).toBe('ui.text@1');
    expect(saved.describe).toBe('Same as a short note.');
    expect(saved.recipe).toEqual(['text']);
    expect(saved.samples).toEqual([]);
    expect(saved.evidence).toEqual([]);
    expect(saved.status).toBe('pending-review');
    expect(new Date(saved.promotedAt).getTime()).toBeGreaterThanOrEqual(before);
    expect(readFileSync(join(dir, 'blocks.json'), 'utf8')).toContain('ui.note@1');
  });

  it('replaces characters that are not safe in a file name', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'blocks.json'), JSON.stringify([
      { id: 'mine/week note', draw: 'bars', base: 'ui.bar-chart@1', describe: 'A week of bars.', samples: [{ label: 'Mon' }], evidence: [{ kind: 'preview' }] }
    ]));
    const { file } = promoteBlock(dir, 'mine/week note');
    expect(file).toBe(join(dir, 'promotions', 'mine_week_note.json'));
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { samples: unknown[]; evidence: unknown[] };
    expect(saved.samples).toEqual([{ label: 'Mon' }]);
    expect(saved.evidence).toEqual([{ kind: 'preview' }]);
  });

  it('throws when the id is not in the file', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'blocks.json'), JSON.stringify([{ id: 'ui.text@1', draw: 'text', describe: 'A short note.' }]));
    expect(() => promoteBlock(dir, 'ui.missing@1')).toThrow(/ui\.missing@1/);
  });

  it('copies an accepted block into reviewed and leaves the saved list unchanged', () => {
    const dir = tempDir();
    const blocks = JSON.stringify([{ id: 'ui.note@1', draw: 'text', base: 'ui.text@1', describe: 'Same as a short note.', recipe: ['text'] }]);
    writeFileSync(join(dir, 'blocks.json'), blocks);
    promoteBlock(dir, 'ui.note@1');
    const { file } = promoteBlockReview(dir, 'ui.note@1', true);
    expect(file).toBe(join(dir, 'reviewed', 'ui.note@1.json'));
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { id: string; status: string };
    expect(saved.id).toBe('ui.note@1');
    expect(saved.status).toBe('pending-review');
    expect(readFileSync(join(dir, 'blocks.json'), 'utf8')).toBe(blocks);
  });

  it('marks a rejected block and does not copy it', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'blocks.json'), JSON.stringify([{ id: 'ui.note@1', draw: 'text', describe: 'A short note.' }]));
    promoteBlock(dir, 'ui.note@1');
    const { file } = promoteBlockReview(dir, 'ui.note@1', false);
    expect(file).toBe(join(dir, 'promotions', 'ui.note@1.json'));
    expect(JSON.parse(readFileSync(file, 'utf8')).status).toBe('rejected');
    expect(existsSync(join(dir, 'reviewed', 'ui.note@1.json'))).toBe(false);
  });
});
