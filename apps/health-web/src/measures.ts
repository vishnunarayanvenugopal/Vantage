import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import shipped from './measures.json' with { type: 'json' };
import { listItemMeasureLinks, saveItemMeasureLink } from './store-adapter.js';

export type Measure = { id: string; family: string; toBase: number; names: string[]; household?: boolean };
export type MeasureLink = { measure: string; toAmount: number; toMeasure: string };
export type MeasureLinkProposal = { item: string; measure: string; perAmount: number; unit: string };
export type BaseUnit = 'g' | 'ml' | 'count';

const measures = shipped as Measure[];

export function measureList() {
  return measures.map(item => ({ ...item, names: [...item.names] }));
}

export function measureById(id: string) {
  return measures.find(item => item.id === id);
}

/** The word the person said, mapped to a shared measure id. Unknown words stay as their own id. */
export function measureId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.toLowerCase().replace(/\./g, '').trim();
  if (!value || value.length > 24) return null;
  const known = measures.find(item => item.id === value || item.names.includes(value));
  return known?.id ?? value.replace(/\s+/g, ' ');
}

export function isBaseUnit(id: string): id is BaseUnit {
  return id === 'g' || id === 'ml' || id === 'count';
}

/**
 * Turn a spoken amount into the item's base unit.
 * Shared measures convert inside one family (kg to g). A teaspoon of one item
 * becomes grams only when that item has its own link, because the mass differs per item.
 */
function familyBase(family: string): BaseUnit | undefined {
  if (family === 'mass') return 'g';
  if (family === 'volume') return 'ml';
  if (family === 'count') return 'count';
  return undefined;
}

export function applyMeasureChain(amount: number, spoken: string, links: readonly MeasureLink[], prefer?: BaseUnit): { amount: number; unit: BaseUnit } | undefined {
  let current = spoken;
  let total = amount;
  const seen = new Set<string>();
  for (let hop = 0; hop < 4; hop += 1) {
    if (isBaseUnit(current)) return !prefer || current === prefer ? { amount: total, unit: current } : undefined;
    const link = links.find(item => item.measure === current);
    if (link) {
      if (seen.has(current)) return undefined;
      seen.add(current);
      total *= link.toAmount;
      current = link.toMeasure;
      continue;
    }
    const shared = measureById(current);
    const base = shared ? familyBase(shared.family) : undefined;
    if (shared?.household === true && prefer !== base) return undefined;
    if (shared && base && (!prefer || base === prefer)) return { amount: total * shared.toBase, unit: base };
    return undefined;
  }
  return undefined;
}

export async function linksFor(pool: Pool, workspace: string, item: string, owner?: string | null): Promise<MeasureLink[]> {
  return listItemMeasureLinks(pool, workspace, owner, item);
}

export async function toBaseAmount(pool: Pool, workspace: string, item: string, amount: number, spoken: string, prefer?: BaseUnit, owner?: string | null) {
  return applyMeasureChain(amount, spoken, await linksFor(pool, workspace, item, owner), prefer);
}

export async function saveMeasureLink(pool: Pool, workspace: string, link: { item: string; measure: string; toAmount: number; toMeasure: string }, owner?: string | null) {
  await saveItemMeasureLink(pool, workspace, owner, { id: randomUUID(), ...link });
}
