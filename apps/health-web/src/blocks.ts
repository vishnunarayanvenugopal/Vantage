import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import shipped from './blocks.json' with { type: 'json' };
import pictureFile from './lego-pictures.json' with { type: 'json' };
import optionFile from './lego-options.json' with { type: 'json' };

export type LegoPicture = {
  id: string;
  group: string;
  describe: string;
  slots: Record<string, string[]>;
  optionalSlots: Record<string, string[]>;
  options: string[];
};

export type LegoOptionValue = string | number | boolean | Record<string, number>;

export type LegoOption = {
  name: string;
  type: 'choice' | 'text' | 'number' | 'flag' | 'icon' | 'template' | 'record';
  describe: string;
  values?: string[];
};

export type LegoDefaults = {
  source?: string;
  params?: Record<string, unknown>;
  fields?: Record<string, unknown>;
  title?: string;
  unit?: string;
};

export type BlockSize = 'full' | 'two-thirds' | 'half' | 'third' | 'quarter';

export type BlockConfig = {
  id: string;
  draw: string;
  describe: string;
  slots?: Record<string, string[]>;
  fits?: string;
  base?: string;
  size?: BlockSize;
  recipe?: string[];
  options?: Record<string, LegoOptionValue>;
  defaults?: LegoDefaults;
  group?: string;
  /** Drawn for saved pages and the old dashboard only. It is not offered when blocks are looked up for a new page. */
  legacy?: boolean;
};

export type LegoFound = {
  id: string;
  draw: string;
  describe: string;
  slots: Record<string, string[]>;
  size?: BlockSize;
  fits?: string;
  options?: Record<string, LegoOptionValue>;
};

export const legoPictures = pictureFile as LegoPicture[];
export const legoOptions = optionFile as LegoOption[];

const legacyDraws = new Set(['text', 'number', 'line', 'area', 'bars', 'ring', 'goal', 'calendar', 'dots', 'table', 'form', 'scatter', 'places', 'photos', 'recipe']);
const recipeShapes = new Set(['bar', 'line', 'area', 'arc', 'dot', 'text', 'cell', 'axis', 'image']);
/** Legos whose slots were copied from the picture, so the picture's optional slots still apply. */
const inheritedSlots = new WeakSet<BlockConfig>();

export function pictureByDraw(draw: string) {
  return legoPictures.find(picture => picture.id === draw);
}

function pictureSlots(draw: string) {
  return pictureByDraw(draw)?.slots ?? {};
}

function fillSlots(block: BlockConfig, lookup: (id: string) => BlockConfig | undefined): BlockConfig {
  if (block.slots && Object.keys(block.slots).length) return block;
  const base = block.base ? lookup(block.base) : undefined;
  const baseSlots = base?.slots;
  if (baseSlots && Object.keys(baseSlots).length) return { ...block, slots: baseSlots };
  if (base) {
    const filledBase = fillSlots(base, lookup);
    if (filledBase.slots && Object.keys(filledBase.slots).length) return { ...block, slots: filledBase.slots };
  }
  const filled: BlockConfig = { ...block, slots: { ...pictureSlots(block.draw) } };
  inheritedSlots.add(filled);
  return filled;
}

const shippedBlocks = shipped as BlockConfig[];
const shippedById = new Map(shippedBlocks.map(block => [block.id, block]));

export const blockConfigs: BlockConfig[] = shippedBlocks.map(block => fillSlots(block, id => shippedById.get(id)));

/** Own slots win, then the base block. A lego with neither takes the picture's slots. */
export function slotsFor(block: BlockConfig): Record<string, string[]> {
  const own = block.slots ?? {};
  const base = block.base ? blockById(block.base) : undefined;
  if (!Object.keys(own).length && base) {
    if (base.slots && Object.keys(base.slots).length) return base.slots;
    return slotsFor(base);
  }
  if (Object.keys(own).length) {
    const baseSlots = base?.slots;
    return baseSlots && Object.keys(baseSlots).length ? { ...baseSlots, ...own } : own;
  }
  return { ...pictureSlots(block.draw) };
}

/** Optional slots from the picture (formula names, comparators, reference targets, …). */
export function optionalSlotsFor(block: BlockConfig) {
  return pictureByDraw(block.draw)?.optionalSlots ?? {};
}

/** `ring` is the same picture as `arc`. Callers may still say ring. */
export function recipeShape(shape: string) {
  return shape === 'ring' ? 'arc' : shape;
}

export function knownRecipeShapes(shapes: readonly unknown[]) {
  const picked: string[] = [];
  for (const shape of shapes) {
    if (typeof shape !== 'string') continue;
    const name = recipeShape(shape);
    if (!recipeShapes.has(name) || picked.includes(name)) continue;
    picked.push(name);
    if (picked.length === 4) break;
  }
  return picked;
}

export function blockById(id: string) {
  return blockConfigs.find(block => block.id === id) ?? extraBlocks().find(block => block.id === id);
}

export function lifeOsDir() {
  return process.env.LIFE_OS_HOME ?? join(homedir(), '.life-os');
}

/** One line per picture: the drawing, one sentence, and which slots it has. */
export function legoIndex() {
  return legoPictures.map(picture => {
    const required = Object.entries(picture.slots).map(([slot, types]) => `${slot} (${types.join('|')})`).join(', ');
    const optional = Object.entries(picture.optionalSlots).map(([slot, types]) => `${slot} (${types.join('|')})`).join(', ');
    const slots = `Slots: ${required || 'none'}.`;
    return `- ${picture.id}: ${picture.describe} ${slots}${optional ? ` Optional: ${optional}.` : ''}`;
  }).join('\n');
}

export function blockGuide() {
  return `${legoIndex()}\nCall lego.find with a group, a draw, or a source to get the legos.`;
}

function usesSource(block: BlockConfig, source: string) {
  if (block.defaults?.source === source) return true;
  return Object.values(slotsFor(block)).some(types => types.includes(source));
}

/** Up to 24 legos. Filters combine: a lego must match every filter that was passed. */
const fieldAliases: Record<string, string[]> = {
  number: ['number', 'count', 'money', 'duration', 'percent', 'rating'],
  count: ['count', 'number'],
  date: ['date', 'month', 'date-time'],
  text: ['text', 'string'],
  string: ['string', 'text'],
  choice: ['text', 'string'],
  boolean: ['text', 'string']
};

function acceptsFieldTypes(block: BlockConfig, fields: string[]): boolean {
  const accepted = new Set(Object.values(slotsFor(block)).flat());
  return fields.every(raw => {
    const field = raw.trim().toLowerCase();
    return (fieldAliases[field] ?? [field]).some(type => accepted.has(type) || accepted.has(field));
  });
}

function matchesQuery(block: BlockConfig, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const group = block.group ?? pictureByDraw(block.draw)?.group ?? '';
  const haystack = [block.id, block.draw, block.describe, block.fits ?? '', group].join(' ').toLowerCase();
  return tokens.every(token => haystack.includes(token));
}

function toLegoFound(block: BlockConfig): LegoFound {
  const row: LegoFound = {
    id: block.id,
    draw: block.draw,
    describe: block.describe,
    slots: slotsFor(block)
  };
  if (block.size) row.size = block.size;
  if (block.fits) row.fits = block.fits;
  if (block.options && Object.keys(block.options).length) row.options = block.options;
  return row;
}

export function findLegos(filter: {
  group?: string;
  source?: string;
  draw?: string;
  fieldType?: string;
  fields?: string[];
  query?: string;
  leaveOut?: (block: BlockConfig) => boolean;
} = {}) {
  const wantedFields = [...(filter.fields ?? []), ...(filter.fieldType ? [filter.fieldType] : [])]
    .map(item => item.trim()).filter(Boolean);
  const matched: BlockConfig[] = [];
  for (const block of [...blockConfigs, ...extraBlocks()]) {
    if (block.legacy === true) continue;
    if (filter.leaveOut?.(block)) continue;
    if (filter.draw && block.draw !== filter.draw) continue;
    if (filter.group && (block.group ?? pictureByDraw(block.draw)?.group) !== filter.group) continue;
    if (filter.source && !usesSource(block, filter.source)) continue;
    if (wantedFields.length && !acceptsFieldTypes(block, wantedFields)) continue;
    if (filter.query && !matchesQuery(block, filter.query)) continue;
    matched.push(block);
  }
  if (matched.length <= 24 || filter.draw) {
    return matched.slice(0, 24).map(toLegoFound);
  }
  const seenDraws = new Set<string>();
  const primary: BlockConfig[] = [];
  const rest: BlockConfig[] = [];
  for (const block of matched) {
    if (!seenDraws.has(block.draw)) {
      seenDraws.add(block.draw);
      primary.push(block);
    } else {
      rest.push(block);
    }
  }
  return [...primary, ...rest].slice(0, 24).map(toLegoFound);
}

const sameType: Record<string, string[]> = {
  number: ['number', 'count', 'currency-minor', 'duration', 'money', 'percent', 'rating'],
  count: ['count', 'number'],
  text: ['text', 'string'],
  string: ['string', 'text'],
  date: ['date', 'month']
};

export function blockAccepts(block: BlockConfig, slot: string, fieldType: string) {
  const accepted = slotsFor(block)[slot] ?? optionalSlotsFor(block)[slot];
  if (!accepted || accepted.includes('any') || fieldType === 'any') return true;
  return accepted.some(type => type === fieldType || (sameType[type] ?? []).includes(fieldType));
}

export function knownBlock(id: string) {
  return blockConfigs.some(block => block.id === id) || extraBlocks().some(block => block.id === id);
}

export function allowedDraw(draw: string) {
  return legacyDraws.has(draw) || Boolean(pictureByDraw(draw));
}

/** A custom picture is a short list of shapes the page already knows. It is data, not code. */
export function recipeShapesFrom(raw: unknown): string[] | undefined {
  const shapes = raw && typeof raw === 'object' && 'shapes' in raw ? (raw as { shapes: unknown }).shapes : undefined;
  if (!Array.isArray(shapes)) return undefined;
  const picked = knownRecipeShapes(shapes);
  return picked.length ? picked : undefined;
}

function extraBlocks(): BlockConfig[] {
  try {
    const parsed = JSON.parse(readFileSync(join(lifeOsDir(), 'blocks.json'), 'utf8')) as BlockConfig[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(block => allowedDraw(block.draw) && block.base && blockConfigs.some(item => item.id === block.base)).map(block => {
      const next: BlockConfig = {
        ...block,
        ...(Array.isArray(block.recipe) ? { recipe: knownRecipeShapes(block.recipe) } : {})
      };
      if (next.slots && Object.keys(next.slots).length) return next;
      const base = next.base ? blockConfigs.find(item => item.id === next.base) : undefined;
      const baseSlots = base?.slots;
      if (baseSlots && Object.keys(baseSlots).length) return { ...next, slots: baseSlots };
      const filled: BlockConfig = { ...next, slots: { ...pictureSlots(next.draw) } };
      inheritedSlots.add(filled);
      return filled;
    });
  } catch {
    return [];
  }
}
