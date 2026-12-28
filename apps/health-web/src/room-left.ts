/** How much room a goal still has, and how many of a stored thing fit. No subject is named here. */

import type { Pool } from 'pg';
import { measureId } from './measures.js';
import { evaluateGoal, listGoals, resolveEffectiveGoals, tableGoal, type TableGoal } from './table-goals.js';
import type { TableRow } from './table-query.js';
import { readTableSettings } from './table-settings.js';
import {
  detectQuantityField,
  detectUnitField,
  latestNamedRows,
  listTrackers,
  matchStoredName,
  trackerContract,
  type TrackerContract
} from './trackers.js';

const placeholderId = '00000000-0000-4000-8000-000000000001';
const stop = new Set(['today', 'this', 'week', 'day', 'more', 'some', 'any', 'add', 'have', 'log', 'take', 'do', 'get', 'a', 'an', 'the', 'of', 'i', 'my', 'to', 'for', 'on', 'in', 'and', 'or', 'with', 'it', 'them', 'now']);

export function roomQuestion(text: string): { names: string[] } | undefined {
  const found = text.match(/\bhow\s+(?:much|many)\b([\s\S]*?)\bcan\s+i\b/i);
  if (!found) return undefined;
  const names = (found[1] ?? '').split(/\s*(?:,|&|\band\b)\s*/i).flatMap(part => {
    const name = part.trim().replace(/[?.!]+$/g, '');
    const words = name.toLowerCase().split(/\s+/).filter(word => word && !stop.has(word));
    return words.length ? [words.join(' ')] : [];
  });
  return { names: [...new Set(names)].slice(0, 4) };
}

function tidy(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function show(value: number): string {
  const rounded = tidy(value);
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

type RoomLine = { label: string; field: string; comparator: TableGoal['comparator']; actual: number; target: number; remaining: number };

function roomsFor(contract: TrackerContract, rows: TableRow[], goals: Array<Partial<TableGoal> & Pick<TableGoal, 'comparator' | 'value' | 'period'>>, day: string): RoomLine[] {
  const lines: RoomLine[] = [];
  for (const goal of goals) {
    if (!goal.field || (goal.period !== 'day' && goal.period !== 'week')) continue;
    let full: TableGoal;
    try {
      full = tableGoal.parse({
        ...goal,
        id: goal.id ?? placeholderId,
        workspace: goal.workspace ?? 'page',
        owner: goal.owner ?? 'page',
        table: goal.table ?? placeholderId,
        createdAt: goal.createdAt ?? `${day}T00:00:00.000Z`
      });
    } catch { continue; }
    let result;
    try { result = evaluateGoal(contract, rows, full, day); }
    catch { continue; }
    if (result.actual === null || result.remaining === null) continue;
    const field = contract.fields.find(item => item.name === goal.field);
    lines.push({
      label: field?.label ?? goal.field,
      field: goal.field,
      comparator: full.comparator,
      actual: tidy(result.actual),
      target: tidy(full.value),
      remaining: tidy(result.remaining)
    });
  }
  return lines;
}

function sentence(room: RoomLine): string {
  const used = `${room.label} is ${show(room.actual)} of ${show(room.target)}`;
  if (room.comparator === 'at-least') {
    return room.remaining > 0 ? `${used}. ${show(room.remaining)} still to reach it.` : `${used}. That goal is met.`;
  }
  if (room.comparator === 'between') return used;
  return room.remaining > 0 ? `${used}. ${show(room.remaining)} left.` : `${used}. No room left.`;
}

function fits(room: RoomLine, perUnit: number, unit: string): string | undefined {
  if (room.comparator === 'at-least' || room.remaining <= 0 || perUnit <= 0) return undefined;
  const count = tidy(room.remaining / perUnit);
  const discrete = unit === 'entry' || measureId(unit) === 'count';
  const whole = discrete ? Math.floor(count) : count;
  if (whole <= 0) return `${room.label} has no room for another ${unit}`;
  const unitLabel = unit === 'entry' && whole !== 1 ? 'entries' : unit;
  return `about ${show(whole)} ${unitLabel} before ${room.label} is reached`;
}

export async function roomReply(
  pool: Pool, workspace: string, owner: string, day: string, text: string, turns: Array<{ text: string }>
): Promise<{ table: string; reply: string } | undefined> {
  const asked = roomQuestion(text);
  if (!asked) return undefined;
  const trackers = await listTrackers(pool, workspace, owner);
  const mentioned = trackers.find(item => text.toLowerCase().includes(item.name.toLowerCase()) || [...turns].reverse().some(turn => turn.text.toLowerCase().includes(item.name.toLowerCase())));
  const ranked = mentioned ? [mentioned, ...trackers.filter(item => item !== mentioned)] : trackers;
  for (const tracker of ranked) {
    const contract = trackerContract.parse({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields });
    const storedGoals = await listGoals(pool, workspace, owner, tracker.id).catch(() => [] as TableGoal[]);
    const goals = resolveEffectiveGoals(storedGoals, contract);
    if (!goals.length) continue;
    const { selectTrackerEntries } = await import('./store-adapter.js');
    const stored = await selectTrackerEntries(pool, workspace, owner, tracker.name, '1970-01-01T00:00:00.000Z', 500);
    const rows: TableRow[] = stored.map(entry => ({
      id: entry.id,
      at: entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt),
      values: entry.values ?? {}
    }));
    const rooms = roomsFor(contract, rows, goals, day);
    if (!rooms.length) continue;
    const settings = await readTableSettings(pool, workspace, owner, tracker.id).catch(() => undefined);
    const unitField = detectUnitField(contract.fields, contract.timeField, settings?.labelField);
    const keyField = (settings?.labelField && contract.fields.some(f => f.name === settings.labelField) ? settings.labelField : undefined)
      ?? contract.fields.find(field => field.type === 'text' && field.name !== contract.timeField && field.name !== unitField?.name)?.name;
    const qtyField = unitField ? detectQuantityField(contract.fields, contract.timeField, keyField) : undefined;
    const named = asked.names.length && keyField ? await latestNamedRows(pool, workspace, owner, tracker.name, keyField).catch(() => []) : [];
    const namedHere = asked.names.length === 0 || asked.names.some(name => matchStoredName(name, named, keyField ?? 'name').kind !== 'none') || tracker === mentioned;
    if (!namedHere) continue;
    const lines = [`On ${tracker.name}: ${rooms.map(sentence).join(' ')}`];
    if (asked.names.length && keyField) {
      if (asked.names.length > 1) lines.push('Each amount below is if you add only that one. They share the same room.');
      for (const name of asked.names) {
        const hit = matchStoredName(name, named, keyField);
        if (hit.kind !== 'same') {
          const near = hit.kind === 'near' ? ` Similar stored names, not used: ${hit.names.join(', ')}.` : '';
          lines.push(`No stored row for ${name}, so the room cannot be turned into a count.${near}`);
          continue;
        }
        let basisAmount = 1;
        let unit = 'entry';
        if (unitField && qtyField) {
          const rawAmount = Number(hit.values[qtyField.name]);
          const rawUnit = String(hit.values[unitField.name] ?? '').trim();
          if (!Number.isFinite(rawAmount) || rawAmount <= 0 || !rawUnit) {
            lines.push(`${name} is stored without a ${qtyField.label.toLowerCase()} and a ${unitField.label.toLowerCase()}, so the room cannot be turned into a count.`);
            continue;
          }
          basisAmount = rawAmount;
          unit = rawUnit;
        }
        const counts = rooms.flatMap(room => {
          const raw = Number(hit.values[room.field]);
          if (!Number.isFinite(raw) || raw <= 0) return [];
          const text = fits(room, raw / basisAmount, unit);
          return text ? [text] : [];
        });
        lines.push(counts.length ? `${name}: ${counts.join('; ')}.` : `${name} does not add to a goal that still has room.`);
      }
    }
    return { table: tracker.name, reply: lines.join('\n') };
  }
  return undefined;
}
