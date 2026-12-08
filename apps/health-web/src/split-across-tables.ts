/** One message can name values that belong on different tables. Each hit stays on the table that already has that field or that stored name. */

import type { Pool } from 'pg';
import { measureById, measureId } from './measures.js';
import { readTableSettings } from './table-settings.js';
import { detectQuantityField, detectUnitField, latestNamedRows, listTrackers, type TrackerField } from './trackers.js';

const skipToken = new Set(['name', 'notes', 'title', 'description', 'status', 'kind', 'group', 'category', 'date', 'time', 'amount', 'unit', 'value', 'text', 'note', 'day', 'type', 'with', 'from', 'this', 'that', 'today', 'count', 'number', 'total', 'percent', 'level']);

export type SplitProposal = { table: string; values: Record<string, unknown>; scale: boolean };

function words(value: string): string[] {
  return value.toLowerCase().replace(/[_-]+/g, ' ').split(/[^a-z0-9.]+/).filter(word => word.length >= 4 && !skipToken.has(word));
}

/** Words that identify a number column. Shorter words stay, so a two-word column can match the words the person used. */
export function columnTokens(label: string, name: string): string[] {
  return [...new Set(
    `${label} ${name}`.toLowerCase().replace(/[_-]+/g, ' ').split(/[^a-z0-9]+/).filter(word => word.length >= 3 && !skipToken.has(word))
  )].sort();
}

export function phraseTokens(phrase: string): string[] {
  return [...new Set(
    phrase.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length >= 3 && !skipToken.has(word))
  )].sort();
}

/** The number column whose words are exactly the words the person used. Two matches is no match. */
export function columnForPhrase(
  trackers: ReadonlyArray<{ name: string; fields: readonly TrackerField[] }>,
  phrase: string
): { table: string; field: string } | undefined {
  const spoken = phraseTokens(phrase).join('\0');
  if (!spoken) return undefined;
  const hits: Array<{ table: string; field: string }> = [];
  for (const tracker of trackers) {
    for (const field of tracker.fields) {
      if (!['number', 'count', 'duration', 'money', 'percent', 'rating'].includes(field.type)) continue;
      const tokens = columnTokens(field.label, field.name).join('\0');
      if (tokens && tokens === spoken) hits.push({ table: tracker.name, field: field.name });
    }
  }
  return hits.length === 1 ? hits[0] : undefined;
}

function atWord(text: string, phrase: string): number {
  const source = text.toLowerCase();
  const needle = phrase.toLowerCase();
  const match = new RegExp(`(?:^|[^a-z0-9])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`).exec(source);
  return match ? match.index + (match[0].startsWith(needle) ? 0 : 1) : -1;
}

function numberNear(text: string, index: number): number | undefined {
  const start = Math.max(0, index - 24);
  const slice = text.slice(start, index + 36);
  let best: { distance: number; value: number } | undefined;
  for (const match of slice.matchAll(/\d+(?:\.\d+)?/g)) {
    const distance = Math.abs(start + (match.index ?? 0) - index);
    const value = Number(match[0]);
    if (!best || distance < best.distance) best = { distance, value };
  }
  return best?.value;
}

const stopWord = new Set(['and', 'with', 'plus', 'add', 'of', 'a', 'an', 'the', 'or', 'to', 'as', 'well', 'today', 'log', 'record']);

function wordList(value: string): string[] {
  return (value.toLowerCase().match(/[a-z]+/g) ?? []).filter(word => !stopWord.has(word));
}

function lineStart(text: string, index: number): number {
  const found = text.lastIndexOf('\n', Math.max(0, index - 1));
  return found < 0 ? 0 : found + 1;
}

function lineEnd(text: string, index: number): number {
  const found = text.indexOf('\n', index);
  return found < 0 ? text.length : found;
}

function isMeasureToken(word: string): boolean {
  if (!word) return false;
  const id = measureId(word);
  return id !== null && measureById(id) !== undefined;
}

/** Leading shared measure words are the unit. Remaining words stay the label. */
function nameAndUnit(wordsList: string[]): { name: string; unit?: string } {
  const unit: string[] = [];
  let index = 0;
  while (index < wordsList.length) {
    const word = wordsList[index] ?? '';
    const next = wordsList[index + 1] ?? '';
    if (isMeasureToken(word)) { unit.push(word); index += 1; continue; }
    if ((word === 'small' || word === 'large' || word === 'big') && isMeasureToken(next)) { unit.push(word); index += 1; continue; }
    break;
  }
  const name = wordsList.slice(index);
  if (!name.length) return { name: wordsList.join(' ') };
  return { name: name.join(' '), ...(unit.length ? { unit: unit.join(' ') } : {}) };
}

/** Items on one line. A shared measure word after the number is the unit. The other words stay the label. */
function itemsOnLine(line: string, taken: (at: number, length: number) => boolean): Array<{ name: string; amount?: number; unit?: string; at: number; length: number }> {
  const matches = [...line.matchAll(/\d+(?:\.\d+)?/g)];
  if (!matches.length) {
    const tokens = wordList(line);
    return tokens.length ? [{ name: tokens.join(' '), amount: 1, at: 0, length: line.length }] : [];
  }
  const items: Array<{ name: string; amount?: number; unit?: string; at: number; length: number }> = [];
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]!;
    const index = match.index ?? 0;
    if (taken(index, match[0].length)) continue;
    const previous = i === 0 ? 0 : (matches[i - 1]!.index ?? 0) + matches[i - 1]![0].length;
    const previousTaken = i > 0 && taken(matches[i - 1]!.index ?? 0, matches[i - 1]![0].length);
    const next = i + 1 < matches.length ? (matches[i + 1]!.index ?? line.length) : line.length;
    const before = previousTaken ? [] : wordList(line.slice(previous, index));
    const after = wordList(line.slice(index + match[0].length, next));
    const amount = Number(match[0]);
    const tail = nameAndUnit(after);
    if (before.length && after.length && after.length <= 2) items.push({ name: before.join(' '), amount, unit: after.join(' '), at: index, length: match[0].length });
    else if (tail.name && after.length > 1) items.push({ name: tail.name, amount, ...(tail.unit ? { unit: tail.unit } : {}), at: index, length: match[0].length });
    else if (after.length === 1) items.push({ name: after[0]!, amount, at: index, length: match[0].length });
    else if (before.length) items.push({ name: before.join(' '), amount, at: previous, length: index + match[0].length - previous });
  }
  return items;
}

function measureBeside(text: string, index: number, length: number): { amount?: number; unit?: string; from: number; to: number } {
  const start = lineStart(text, index);
  const before = text.slice(start, index);
  const ahead = before.match(/(\d+(?:\.\d+)?)([^0-9]*)$/);
  if (ahead?.index != null && ahead[1]) {
    const tokens = wordList(ahead[2] ?? '');
    return {
      amount: Number(ahead[1]),
      from: start + ahead.index,
      to: index + length,
      ...(tokens.length ? { unit: tokens.join(' ') } : {})
    };
  }
  const after = text.slice(index, Math.min(lineEnd(text, index), index + length + 28));
  const following = after.match(/\d+(?:\.\d+)?/);
  if (!following || following.index == null) return { from: index, to: index + length };
  const rest = after.slice(following.index + following[0].length);
  const tokens = wordList(rest.split(/\d/)[0] ?? '');
  return {
    amount: Number(following[0]),
    from: index,
    to: index + following.index + following[0].length,
    ...(tokens.length ? { unit: tokens.slice(0, 3).join(' ') } : {})
  };
}

function covers(covered: Array<[number, number]>, index: number, length: number): boolean {
  return covered.some(([start, end]) => index < end && index + length > start);
}

function looksLikeLog(text: string): boolean {
  if (/\b(?:which|should|how|what|why)\b/i.test(text) && !/\b(?:log|add|record)\b/i.test(text)) return false;
  return /\b(?:log|add|record)\b/i.test(text);
}

function resolveLabelField(fields: readonly TrackerField[], timeField: string, savedLabelField?: string): string | undefined {
  if (savedLabelField && fields.some(field => field.name === savedLabelField)) return savedLabelField;
  const unitField = detectUnitField(fields, timeField);
  const byRole = fields.find(field => field.type === 'text' && field.name !== timeField && field.name !== unitField?.name && field.role === 'label');
  if (byRole) return byRole.name;
  return fields.find(field => field.type === 'text' && field.name !== timeField && field.name !== unitField?.name)?.name;
}

export async function splitAcrossTables(pool: Pool, workspace: string, owner: string, today: string, text: string): Promise<SplitProposal[] | undefined> {
  if (!looksLikeLog(text)) return undefined;
  const trackers = await listTrackers(pool, workspace, owner);
  const settingsById = new Map(await Promise.all(trackers.map(async tracker => [
    tracker.id,
    await readTableSettings(pool, workspace, owner, tracker.id).catch(() => undefined)
  ] as const)));
  const byTable = new Map<string, Record<string, unknown>>();
  const covered: Array<[number, number]> = [];
  const overlaps = (index: number, length: number) => covered.some(([start, end]) => index < end && index + length > start);

  for (const tracker of trackers) {
    for (const field of tracker.fields) {
      if (field.type !== 'number' && field.type !== 'count' && field.type !== 'duration' && field.type !== 'money' && field.type !== 'percent' && field.type !== 'rating') continue;
      const tokens = [...new Set(words(`${field.label} ${field.name}`))];
      if (!tokens.length) continue;
      const phrase = tokens.join(' ');
      const index = tokens.length === 1 ? atWord(text, tokens[0]!) : text.toLowerCase().includes(phrase) ? text.toLowerCase().indexOf(phrase) : -1;
      if (index < 0 || overlaps(index, phrase.length)) continue;
      const values = byTable.get(tracker.name) ?? { [tracker.timeField]: today };
      const measure = measureBeside(text, index, phrase.length);
      values[field.name] = measure.amount ?? numberNear(text, index) ?? 1;
      byTable.set(tracker.name, { ...values, __scale: false });
      covered.push([index, index + phrase.length]);
      if (measure.amount !== undefined) covered.push([measure.from, measure.to]);
    }
  }

  for (const tracker of trackers) {
    const keyField = resolveLabelField(tracker.fields, tracker.timeField, settingsById.get(tracker.id)?.labelField);
    if (!keyField) continue;
    const qtyField = detectQuantityField(tracker.fields, tracker.timeField, keyField);
    const unitField = detectUnitField(tracker.fields, tracker.timeField, keyField);
    const stored = await latestNamedRows(pool, workspace, owner, tracker.name, keyField).catch(() => []);
    const names = [...new Set(stored.map(row => String(row[keyField] ?? '')).filter(name => name.length >= 3))];
    names.sort((a, b) => b.length - a.length);
    for (const name of names) {
      const index = atWord(text, name);
      if (index < 0 || overlaps(index, name.length)) continue;
      const values: Record<string, unknown> = { [tracker.timeField]: today, [keyField]: name };
      const measure = measureBeside(text, index, name.length);
      if (qtyField && measure.amount !== undefined) values[qtyField.name] = measure.amount;
      if (unitField && measure.unit) values[unitField.name] = measure.unit;
      byTable.set(`${tracker.name}\u0000${name}`, { ...values, __scale: true });
      covered.push([measure.from, measure.to]);
    }
  }

  const namedTables = [...new Set([...byTable.keys()].filter(key => key.includes('\u0000')).map(key => key.split('\u0000')[0]!))];
  const onlyNamed = namedTables.length === 1 ? namedTables[0] : undefined;
  if (onlyNamed) {
    const tracker = trackers.find(item => item.name === onlyNamed);
    const keyField = tracker ? resolveLabelField(tracker.fields, tracker.timeField, settingsById.get(tracker.id)?.labelField) : undefined;
    if (tracker && keyField) {
      const qtyField = detectQuantityField(tracker.fields, tracker.timeField, keyField);
      const unitField = detectUnitField(tracker.fields, tracker.timeField, keyField);
      let cursor = 0;
      for (const line of text.split('\n')) {
        for (const item of itemsOnLine(line, (at, length) => covers(covered, cursor + at, length))) {
          if (covers(covered, cursor + item.at, item.length)) continue;
          if ([...byTable.keys()].some(key => key === `${tracker.name}\u0000${item.name}`)) continue;
          const column = columnForPhrase(trackers, [item.name, item.unit ?? ''].join(' '));
          if (column && column.table !== tracker.name) {
            const target = trackers.find(entry => entry.name === column.table);
            if (target && item.amount !== undefined) {
              byTable.set(`${column.table}\u0000${column.field}`, { [target.timeField]: today, [column.field]: item.amount, __scale: false });
              covered.push([cursor + item.at, cursor + item.at + item.length]);
              continue;
            }
          }
          const values: Record<string, unknown> = { [tracker.timeField]: today, [keyField]: item.name };
          if (item.amount !== undefined && qtyField) values[qtyField.name] = item.amount;
          if (item.unit && unitField) values[unitField.name] = item.unit;
          byTable.set(`${tracker.name}\u0000${item.name}`, { ...values, __scale: true });
          covered.push([cursor + item.at, cursor + item.at + item.length]);
        }
        cursor += line.length + 1;
      }
    }
  }

  const proposals: SplitProposal[] = [];
  for (const [key, values] of byTable) {
    const table = key.split('\u0000')[0]!;
    const scale = values.__scale === true;
    delete values.__scale;
    const filled = Object.keys(values).filter(name => name !== trackers.find(item => item.name === table)?.timeField);
    if (!filled.length) continue;
    proposals.push({ table, values, scale });
  }
  if (proposals.length < 2 && !proposals.some(item => Object.keys(item.values).length > 2)) {
    // A single named row is left to the usual path. A mix, or one table with several of its own fields, is handled here.
    if (proposals.length < 2) return undefined;
  }
  return proposals;
}

export function proposalTouches(fields: readonly TrackerField[], values: Record<string, unknown>, timeField?: string): string[] {
  const resolvedTime = timeField ?? fields.find(field => field.type === 'date' || field.type === 'date-time')?.name;
  return fields.filter(field => values[field.name] !== undefined && field.name !== resolvedTime).map(field => field.label);
}
