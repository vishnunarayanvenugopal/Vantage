import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type SavedBlock = {
  id?: string;
  draw?: string;
  base?: string;
  describe?: string;
  recipe?: string[];
  samples?: unknown;
  evidence?: unknown;
  status?: string;
  promotedAt?: string;
};

function blockFileName(id: string) {
  return `${id.replace(/[^a-z0-9@.-]/gi, '_')}.json`;
}

export function promoteBlock(dir: string, id: string): { file: string } {
  const parsed = JSON.parse(readFileSync(join(dir, 'blocks.json'), 'utf8')) as SavedBlock[];
  const block = (Array.isArray(parsed) ? parsed : []).find(item => item?.id === id);
  if (!block) throw new Error(`Block ${id} is not in blocks.json`);
  const promotions = join(dir, 'promotions');
  mkdirSync(promotions, { recursive: true });
  const file = join(promotions, blockFileName(id));
  writeFileSync(file, JSON.stringify({
    id: block.id,
    draw: block.draw,
    base: block.base,
    describe: block.describe,
    recipe: block.recipe,
    samples: block.samples ?? [],
    evidence: block.evidence ?? [],
    status: 'pending-review',
    promotedAt: new Date().toISOString()
  }, null, 2));
  return { file };
}

/** Accept copies the promoted block into reviewed/. Reject marks it rejected and leaves it there. */
export function promoteBlockReview(dir: string, id: string, accept: boolean): { file: string } {
  const source = join(dir, 'promotions', blockFileName(id));
  if (!existsSync(source)) throw new Error(`Block ${id} has not been promoted`);
  if (!accept) {
    const block = JSON.parse(readFileSync(source, 'utf8')) as SavedBlock;
    writeFileSync(source, JSON.stringify({ ...block, status: 'rejected' }, null, 2));
    return { file: source };
  }
  const reviewed = join(dir, 'reviewed');
  mkdirSync(reviewed, { recursive: true });
  const file = join(reviewed, blockFileName(id));
  copyFileSync(source, file);
  return { file };
}
