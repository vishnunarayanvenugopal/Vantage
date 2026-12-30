import type { Pool } from 'pg';
import type { Message } from '../../builder/src/contracts.js';
import { readTableSettings, saveTableSettings } from './table-settings.js';
import { listTrackers } from './trackers.js';

/**
 * Filling a missing value in a new row from a named source.
 * This file knows tables, fields, rules and sources. It names no subject.
 * What a source looks up, and what its values are called, is data on the source entry.
 */

export type FillValue = number | string;

export type FillGenerate = (messages: readonly Message[], seed: number) => Promise<{ text: string; model: string }>;

export type FillContext = {
  pool: Pool;
  workspace: string;
  owner: string;
  /** The row as it stands before filling. A source may read other values in it. */
  row: Record<string, unknown>;
  /** The person's own words for this row, when the caller has them. */
  text?: string;
  generate?: FillGenerate;
};

export type FillAnswer =
  /**
   * `values` are named with the source's own output names. `key` is the key as the source understood it, used when
   * the row had none. `row` holds other row values the source understood.
   */
  | { values: Record<string, FillValue>; key?: string; row?: Record<string, FillValue>; note?: string }
  /** The source needs something from the person before it can answer. Nothing is filled. */
  | { ask: string };

export type FillSource = (key: string, context: FillContext) => Promise<FillAnswer | null>;

export type FillSourceEntry = {
  name: string;
  /** The value names this source returns. */
  outputs: readonly string[];
  /** Field names this source is usually looked up by, most usual first. */
  usualKeys: readonly string[];
  lookup: FillSource;
};

/** A rule as stored on a table. `map` is optional: table field name -> the source's value name. */
export type FillRule = {
  fields: readonly string[];
  source: string;
  keyField: string;
  map?: Readonly<Record<string, string>> | undefined;
  approvedAt?: string | undefined;
};

export type FillOutcome =
  | {
      values: Record<string, unknown>;
      filled: Array<{ field: string; source: string }>;
      unresolved: Array<{ field: string; source: string }>;
      notes: string[];
    }
  | { ask: string; source: string };

const sources = new Map<string, FillSourceEntry>();

export function registerFillSource(entry: FillSourceEntry): void {
  sources.set(entry.name, entry);
}

export function unregisterFillSource(name: string): void {
  sources.delete(name);
}

export function fillSource(name: string): FillSourceEntry | undefined {
  return sources.get(name);
}

export function fillSourceNames(): string[] {
  return [...sources.keys()];
}

function absent(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/**
 * For each rule: when a field in the rule is absent in the row, and the row has the key (or the caller has the
 * person's words), ask the rule's source and fill only what is absent. No rule means no lookup.
 * `tableFields` limits the extra row values a source understood to fields the table has.
 */
export async function fillFromRules(
  rules: readonly FillRule[] | undefined,
  rowValues: Record<string, unknown>,
  context: Omit<FillContext, 'row'>,
  tableFields?: readonly string[]
): Promise<FillOutcome> {
  let values = rowValues;
  const filled: Array<{ field: string; source: string }> = [];
  const unresolved: Array<{ field: string; source: string }> = [];
  const notes: string[] = [];
  for (const rule of rules ?? []) {
    const wanted = rule.fields.filter(field => absent(values[field]));
    if (!wanted.length) continue;
    const entry = sources.get(rule.source);
    if (!entry) continue;
    const keyValue = values[rule.keyField];
    const key = absent(keyValue) ? '' : String(keyValue).trim();
    if (!key && !context.text?.trim()) continue;
    let answer: FillAnswer | null = null;
    try {
      answer = await entry.lookup(key, { ...context, row: values });
    } catch {
      answer = null;
    }
    if (!answer) {
      for (const field of wanted) unresolved.push({ field, source: entry.name });
      continue;
    }
    if ('ask' in answer) {
      if (!/^no figure was found/i.test(answer.ask.trim())) {
        notes.push(answer.ask);
      }
      for (const field of wanted) {
        if (absent(values[field])) unresolved.push({ field, source: entry.name });
      }
      continue;
    }
    const next = { ...values };
    if (!key && answer.key) next[rule.keyField] = answer.key;
    for (const [field, value] of Object.entries(answer.row ?? {})) {
      if (rule.fields.includes(field) || !absent(next[field])) continue;
      if (tableFields && !tableFields.includes(field)) continue;
      next[field] = value;
    }
    for (const field of wanted) {
      const value = answer.values[rule.map?.[field] ?? field];
      if (typeof value === 'string' ? value === '' : typeof value !== 'number' || !Number.isFinite(value)) {
        unresolved.push({ field, source: entry.name });
        continue;
      }
      next[field] = value;
      filled.push({ field, source: entry.name });
    }
    values = next;
    if (answer.note) notes.push(answer.note);
  }
  return { values, filled, unresolved, notes };
}

/** Warning sentence when configured online fill fields could not be resolved automatically. */
export function unresolvedFillWarning(
  unresolved: ReadonlyArray<{ field: string; source: string }>,
  fields?: ReadonlyArray<{ name: string; label?: string | undefined }>
): string {
  if (!unresolved.length) return '';
  const labelMap = new Map((fields ?? []).map(f => [f.name, f.label || f.name]));
  const labels = [...new Set(unresolved.map(item => labelMap.get(item.field) ?? item.field))];
  const pronoun = labels.length === 1 ? 'it' : 'them';
  return `Warning: Entry added, but ${labels.join(', ')} could not be fetched from the online source — please open your Vantage workspace to review and resolve ${pronoun}.`;
}

/** One sentence per source: which fields it filled. Empty when nothing was filled. */
export function filledSentence(
  filled: ReadonlyArray<{ field: string; source: string }>,
  fields?: ReadonlyArray<{ name: string; label?: string | undefined }>
): string {
  const labelMap = new Map((fields ?? []).map(f => [f.name, f.label || f.name]));
  const bySource = new Map<string, string[]>();
  for (const item of filled) bySource.set(item.source, [...(bySource.get(item.source) ?? []), labelMap.get(item.field) ?? item.field]);
  return [...bySource].map(([source, labels]) => `${labels.join(', ')} filled from ${source}.`).join(' ');
}

export type AdoptedFill = { table: string; source: string; keyField: string; fields: string[] };

/**
 * One-time step for tables that existed before rules were stored. A table with no rule, whose fields include every
 * output of a registered source and a text field that source is usually keyed by, gets that rule saved.
 * A table that already has any rule is left alone, so a second run changes nothing.
 */
export async function adoptExistingFills(pool: Pool, workspace: string, owner: string): Promise<AdoptedFill[]> {
  const adopted: AdoptedFill[] = [];
  if (!sources.size) return adopted;
  for (const table of await listTrackers(pool, workspace, owner)) {
    try {
      const record = await readTableSettings(pool, workspace, owner, table.id);
      if (record.fills?.length) continue;
      const names = new Set(table.fields.map(field => field.name));
      const textNames = new Set(table.fields.filter(field => field.type === 'text').map(field => field.name));
      for (const entry of sources.values()) {
        if (!entry.outputs.length || !entry.outputs.every(name => names.has(name))) continue;
        const keyField = entry.usualKeys.find(name => textNames.has(name) && !entry.outputs.includes(name));
        if (!keyField) continue;
        const rule = { fields: [...entry.outputs], source: entry.name, keyField };
        await saveTableSettings(pool, workspace, owner, table.id, { ...record, fills: [rule] });
        adopted.push({ table: table.name, ...rule });
        break;
      }
    } catch (error) {
      console.error('fill-adopt-failed', table.name, error instanceof Error ? error.message : 'unknown error');
    }
  }
  return adopted;
}
